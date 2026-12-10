import { NextResponse } from "next/server";
import { z } from "zod";
import { auditLog, verifikasiKodeLogin } from "@/lib/auth";
import { catatBerhasil, catatGagal, ipKlien, menitTerkunci } from "@/lib/batas-login";
import { execute } from "@/lib/db";
import {
  bacaTantanganMfa, hapusTantanganMfa, setSessionCookie, signSession,
} from "@/lib/session";
import { tujuanSetelahMasuk } from "@/lib/rbac";

export const runtime = "nodejs";

const schema = z.object({ kode: z.string().trim().min(6).max(20) });

/**
 * Langkah kedua login: kode dari aplikasi authenticator atau kode cadangan.
 *
 * Hanya bisa dicapai dengan cookie tantangan dari /api/auth/login (password
 * sudah benar, berlaku 5 menit). Percobaan gagal dihitung dengan pembatas
 * yang SAMA dengan password — kunci per akun+IP dan per IP.
 */
export async function POST(request: Request) {
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return NextResponse.json({ message: "Permintaan tidak valid." }, { status: 415 });
  }

  const tantangan = await bacaTantanganMfa();
  if (!tantangan) {
    return NextResponse.json(
      { message: "Waktu verifikasi habis. Masukkan username dan password lagi.", ulang: true },
      { status: 401 },
    );
  }

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ message: "Masukkan kode 6 digit." }, { status: 400 });
  }

  const ip = ipKlien(request.headers);
  const ua = (request.headers.get("user-agent") ?? "").slice(0, 255) || null;

  const terkunci = menitTerkunci(ip, tantangan.username);
  if (terkunci > 0) {
    await hapusTantanganMfa();
    return NextResponse.json(
      { message: `Terlalu banyak percobaan gagal. Coba lagi dalam ${terkunci} menit.`, ulang: true },
      { status: 429 },
    );
  }

  const hasil = await verifikasiKodeLogin(tantangan, parsed.data.kode);
  if (!hasil) {
    catatGagal(ip, tantangan.username);
    await execute(
      `INSERT INTO audit_logs (site_id, user_id, aksi, entity, entity_id, ip_address, user_agent)
       VALUES (NULL, ?, 'login_mfa_gagal', 'users', ?, ?, ?)`,
      [tantangan.uid, tantangan.uid, ip.slice(0, 45), ua],
    ).catch(() => undefined);
    return NextResponse.json({ message: "Kode verifikasi salah." }, { status: 401 });
  }

  catatBerhasil(ip, tantangan.username);
  await hapusTantanganMfa();
  await setSessionCookie(await signSession(hasil.sesi));

  await auditLog({
    session: hasil.sesi,
    aksi: "login",
    entity: "users",
    entityId: hasil.sesi.id,
    after: { mfa: hasil.cara },
    ip,
    userAgent: ua,
  });

  return NextResponse.json({
    redirectTo: tujuanSetelahMasuk(hasil.sesi),
    // Kode cadangan yang terpakai tidak bisa dipakai lagi — ingatkan.
    kodeCadangan: hasil.cara === "kode_cadangan",
  });
}
