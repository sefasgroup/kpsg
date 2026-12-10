import "server-only";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { execute, queryOne, transaction } from "./db";
import {
  buatKodeCadangan, buatRahasia, cocokkanTotp, dekripsiRahasia, enkripsiRahasia,
  otpauthUri, pakaiKodeCadangan,
} from "./mfa";

/**
 * Operasi basis data untuk verifikasi dua langkah. Logika kriptografinya ada
 * di lib/mfa.ts; berkas ini hanya mengurus baris `users` mana yang berubah.
 */

type BarisMfa = RowDataPacket & {
  mfa_secret: string | null;
  mfa_tertunda: string | null;
  mfa_kode_cadangan: string[] | string | null;
  mfa_langkah_terakhir: number | null;
  mfa_aktif_at: Date | null;
};

function daftarHash(v: BarisMfa["mfa_kode_cadangan"]): string[] {
  if (!v) return [];
  // mysql2 sudah mengurai JSON; jaga-jaga bila driver mengembalikan teks.
  const arr = typeof v === "string" ? (JSON.parse(v) as unknown) : v;
  return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
}

export type StatusMfa = {
  aktif: boolean;
  aktifSejak: Date | null;
  sisaKodeCadangan: number;
};

export async function statusMfa(userId: number): Promise<StatusMfa> {
  const row = await queryOne<BarisMfa>(
    `SELECT mfa_secret, mfa_kode_cadangan, mfa_aktif_at FROM users WHERE id = ?`,
    [userId],
  );
  return {
    aktif: Boolean(row?.mfa_secret),
    aktifSejak: row?.mfa_aktif_at ?? null,
    sisaKodeCadangan: daftarHash(row?.mfa_kode_cadangan ?? null).length,
  };
}

export type CaraMfa = "totp" | "kode_cadangan";

/**
 * Memeriksa kode dari pengguna terhadap MFA AKTIFNYA, di dalam transaksi
 * pemanggil dengan baris pengguna terkunci — dua permintaan serentak dengan
 * kode yang sama tidak boleh sama-sama lolos.
 *
 * Kode TOTP yang diterima mencatat langkah waktunya (tidak bisa dipakai
 * ulang); kode cadangan yang diterima dicoret dari daftar.
 */
export async function periksaKodeMfa(
  conn: PoolConnection,
  userId: number,
  kode: string,
): Promise<CaraMfa | null> {
  const [rows] = await conn.query<BarisMfa[]>(
    `SELECT mfa_secret, mfa_kode_cadangan, mfa_langkah_terakhir
       FROM users WHERE id = ? FOR UPDATE`,
    [userId],
  );
  const row = rows[0];
  if (!row?.mfa_secret) return null;

  const terakhir = row.mfa_langkah_terakhir === null ? null : Number(row.mfa_langkah_terakhir);
  const langkah = cocokkanTotp(dekripsiRahasia(row.mfa_secret), kode, terakhir);
  if (langkah !== null) {
    await conn.execute(`UPDATE users SET mfa_langkah_terakhir = ? WHERE id = ?`, [langkah, userId]);
    return "totp";
  }

  const sisa = pakaiKodeCadangan(kode, daftarHash(row.mfa_kode_cadangan));
  if (sisa) {
    await conn.execute(`UPDATE users SET mfa_kode_cadangan = ? WHERE id = ?`, [
      JSON.stringify(sisa),
      userId,
    ]);
    return "kode_cadangan";
  }
  return null;
}

/**
 * Langkah 1 pendaftaran: buat rahasia baru dan simpan sebagai TERTUNDA.
 * MFA belum aktif sampai pengguna membuktikan aplikasinya menghasilkan kode
 * yang benar — tanpa langkah itu, salah pindai berarti terkunci di luar.
 */
export async function mulaiPendaftaranMfa(
  userId: number,
  username: string,
): Promise<{ rahasia: string; uri: string }> {
  const rahasia = buatRahasia();
  await execute(`UPDATE users SET mfa_tertunda = ? WHERE id = ?`, [
    enkripsiRahasia(rahasia),
    userId,
  ]);
  return { rahasia, uri: otpauthUri(username, rahasia) };
}

/**
 * Langkah 2: kode pertama cocok → rahasia tertunda menjadi aktif, kode
 * cadangan dibuat. Kode cadangan dikembalikan SEKALI untuk ditampilkan.
 */
export async function konfirmasiPendaftaranMfa(
  userId: number,
  kode: string,
): Promise<{ ok: true; kodeCadangan: string[] } | { ok: false; error: string }> {
  return transaction(async (conn) => {
    const [rows] = await conn.query<BarisMfa[]>(
      `SELECT mfa_secret, mfa_tertunda FROM users WHERE id = ? FOR UPDATE`,
      [userId],
    );
    const row = rows[0];
    if (!row?.mfa_tertunda) {
      return { ok: false as const, error: "Pendaftaran belum dimulai atau sudah kedaluwarsa. Ulangi dari awal." };
    }
    if (row.mfa_secret) {
      return { ok: false as const, error: "Verifikasi dua langkah sudah aktif." };
    }
    const langkah = cocokkanTotp(dekripsiRahasia(row.mfa_tertunda), kode, null);
    if (langkah === null) {
      return {
        ok: false as const,
        error: "Kode tidak cocok. Pastikan jam ponsel otomatis, lalu masukkan kode yang sedang tampil.",
      };
    }
    const cadangan = buatKodeCadangan();
    await conn.execute(
      `UPDATE users
          SET mfa_secret = mfa_tertunda, mfa_tertunda = NULL,
              mfa_kode_cadangan = ?, mfa_langkah_terakhir = ?, mfa_aktif_at = NOW()
        WHERE id = ?`,
      [JSON.stringify(cadangan.hash), langkah, userId],
    );
    return { ok: true as const, kodeCadangan: cadangan.kode };
  });
}

/** Ganti seluruh kode cadangan. Wajib dibuktikan dengan kode yang sah. */
export async function buatUlangKodeCadangan(
  userId: number,
  kode: string,
): Promise<string[] | null> {
  return transaction(async (conn) => {
    if (!(await periksaKodeMfa(conn, userId, kode))) return null;
    const cadangan = buatKodeCadangan();
    await conn.execute(`UPDATE users SET mfa_kode_cadangan = ? WHERE id = ?`, [
      JSON.stringify(cadangan.hash),
      userId,
    ]);
    return cadangan.kode;
  });
}

const SQL_HAPUS_MFA = `UPDATE users
    SET mfa_secret = NULL, mfa_tertunda = NULL, mfa_kode_cadangan = NULL,
        mfa_langkah_terakhir = NULL, mfa_aktif_at = NULL
  WHERE id = ?`;

/** Pengguna mematikan MFA-nya sendiri (hanya peran yang tidak wajib). */
export async function nonaktifkanMfaSendiri(userId: number, kode: string): Promise<boolean> {
  return transaction(async (conn) => {
    if (!(await periksaKodeMfa(conn, userId, kode))) return false;
    await conn.execute(SQL_HAPUS_MFA, [userId]);
    return true;
  });
}

/**
 * Super Admin mengosongkan MFA pengguna lain (ponsel hilang, kode cadangan
 * habis). Sidik akun ikut berubah, jadi seluruh sesi orang itu berakhir; bila
 * perannya wajib MFA, ia diminta mendaftar ulang saat masuk berikutnya.
 */
export async function resetMfaPengguna(userId: number): Promise<boolean> {
  const r = await execute(SQL_HAPUS_MFA, [userId]);
  return r.affectedRows > 0;
}
