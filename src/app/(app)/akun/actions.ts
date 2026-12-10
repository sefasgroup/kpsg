"use server";

import bcrypt from "bcryptjs";
import { z } from "zod";
import { auditLog, hashPassword, requireSession, sesiBaruUntuk } from "@/lib/auth";
import { execute, queryOne } from "@/lib/db";
import { setSessionCookie, signSession } from "@/lib/session";
import { renderSVG } from "uqr";
import { mfaSiap, rahasiaTerbaca, ROLE_WAJIB_MFA } from "@/lib/mfa";
import {
  buatUlangKodeCadangan, konfirmasiPendaftaranMfa, mulaiPendaftaranMfa,
  nonaktifkanMfaSendiri, statusMfa,
} from "@/lib/mfa-akun";

export type ActionResult = { ok: true } | { ok: false; error: string; field?: string };

const gantiSchema = z
  .object({
    lama: z.string().min(1, "Password saat ini wajib diisi"),
    baru: z.string().min(8, "Password baru minimal 8 karakter").max(72, "Password maksimal 72 karakter"),
    ulang: z.string(),
  })
  .refine((v) => v.baru === v.ulang, { message: "Ulangi password baru dengan sama persis", path: ["ulang"] })
  .refine((v) => v.baru !== v.lama, { message: "Password baru harus berbeda dari yang lama", path: ["baru"] });

/**
 * Pengguna mengganti password SENDIRI — satu-satunya cara password menjadi
 * rahasia pemiliknya. Password dari Super Admin (akun baru atau reset)
 * pernah terlihat orang lain, sehingga wajib diganti (`must_change_pw`).
 *
 * Sidik akun ikut berubah karena hash-nya berubah; token baru diterbitkan
 * di sini supaya pengguna tidak ikut terlempar keluar, sementara sesi lain
 * miliknya (mis. di komputer bersama) otomatis berakhir.
 */
export async function gantiPasswordAction(raw: unknown): Promise<ActionResult> {
  const session = await requireSession();

  const parsed = gantiSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { ok: false, error: first.message, field: String(first.path[0] ?? "") };
  }

  const row = await queryOne<import("mysql2").RowDataPacket & { password_hash: string }>(
    `SELECT password_hash FROM users WHERE id = ? AND is_active = 1 AND deleted_at IS NULL`,
    [session.id],
  );
  if (!row || !(await bcrypt.compare(parsed.data.lama, row.password_hash))) {
    return { ok: false, error: "Password saat ini salah.", field: "lama" };
  }

  await execute(
    `UPDATE users SET password_hash = ?, must_change_pw = 0 WHERE id = ?`,
    [await hashPassword(parsed.data.baru), session.id],
  );
  await auditLog({ session, aksi: "change_password", entity: "users", entityId: session.id });

  const baru = await sesiBaruUntuk(session.id);
  if (baru) await setSessionCookie(await signSession(baru));
  return { ok: true };
}

// ---------------------------------------------------------------------
// Verifikasi dua langkah (MFA)
// ---------------------------------------------------------------------

type Hasil<T> = { ok: true; data: T } | { ok: false; error: string };

const kodeSchema = z.string().trim().min(6, "Masukkan kode 6 digit").max(20);

/** Sidik akun berubah saat MFA berubah — terbitkan token baru untuk sesi ini. */
async function perbaruiSesi(userId: number) {
  const baru = await sesiBaruUntuk(userId);
  if (baru) await setSessionCookie(await signSession(baru));
}

export async function mulaiMfaAction(): Promise<Hasil<{ rahasia: string; svg: string }>> {
  const session = await requireSession();
  if (!mfaSiap()) {
    return { ok: false, error: "Server belum dikonfigurasi untuk MFA (MFA_KEY). Hubungi tim IT." };
  }
  if ((await statusMfa(session.id)).aktif) {
    return { ok: false, error: "Verifikasi dua langkah sudah aktif." };
  }
  const { rahasia, uri } = await mulaiPendaftaranMfa(session.id, session.username);
  return {
    ok: true,
    data: { rahasia: rahasiaTerbaca(rahasia), svg: renderSVG(uri, { border: 2 }) },
  };
}

export async function aktifkanMfaAction(raw: unknown): Promise<Hasil<{ kodeCadangan: string[] }>> {
  const session = await requireSession();
  const kode = kodeSchema.safeParse(raw);
  if (!kode.success) return { ok: false, error: kode.error.issues[0].message };

  const hasil = await konfirmasiPendaftaranMfa(session.id, kode.data);
  if (!hasil.ok) return hasil;

  await auditLog({ session, aksi: "mfa_aktif", entity: "users", entityId: session.id });
  await perbaruiSesi(session.id);
  return { ok: true, data: { kodeCadangan: hasil.kodeCadangan } };
}

export async function buatUlangKodeCadanganAction(
  raw: unknown,
): Promise<Hasil<{ kodeCadangan: string[] }>> {
  const session = await requireSession();
  const kode = kodeSchema.safeParse(raw);
  if (!kode.success) return { ok: false, error: kode.error.issues[0].message };

  const baru = await buatUlangKodeCadangan(session.id, kode.data);
  if (!baru) return { ok: false, error: "Kode verifikasi salah." };

  await auditLog({ session, aksi: "mfa_kode_cadangan", entity: "users", entityId: session.id });
  return { ok: true, data: { kodeCadangan: baru } };
}

export async function nonaktifkanMfaAction(raw: unknown): Promise<Hasil<true>> {
  const session = await requireSession();
  if (ROLE_WAJIB_MFA.includes(session.role)) {
    return { ok: false, error: "Peran Anda wajib memakai verifikasi dua langkah." };
  }
  const kode = kodeSchema.safeParse(raw);
  if (!kode.success) return { ok: false, error: kode.error.issues[0].message };

  if (!(await nonaktifkanMfaSendiri(session.id, kode.data))) {
    return { ok: false, error: "Kode verifikasi salah." };
  }
  await auditLog({ session, aksi: "mfa_nonaktif", entity: "users", entityId: session.id });
  await perbaruiSesi(session.id);
  return { ok: true, data: true };
}
