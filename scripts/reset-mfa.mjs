/**
 * Mengosongkan verifikasi dua langkah satu akun — JALAN DARURAT.
 *
 * Untuk keadaan yang tidak bisa diselesaikan dari aplikasi: Super Admin
 * (satu-satunya yang bisa mereset MFA orang lain) kehilangan ponsel DAN
 * kode cadangannya. Untuk akun lain, pakai tombol di layar Pengguna & Role.
 *
 * Hanya bisa dijalankan oleh orang yang punya akses shell ke server — akses
 * itu sendiri sudah faktor yang lebih kuat daripada yang sedang direset.
 * Tetap dicatat di audit_logs.
 *
 * Pemakaian:
 *   node scripts/reset-mfa.mjs --user=superadmin
 */
import mysql from "mysql2/promise";
import { opsiAutentikasi } from "../src/lib/db-koneksi.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";

function bacaEnv() {
  const env = { ...process.env };
  for (const berkas of [".env.local", ".env"]) {
    try {
      for (const baris of readFileSync(path.join(process.cwd(), berkas), "utf8").split(/\r?\n/)) {
        const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(baris);
        if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
      }
    } catch { /* tidak ada */ }
  }
  return env;
}

const username = process.argv.find((a) => a.startsWith("--user="))?.slice(7)?.trim();
if (!username) {
  console.error("Pemakaian: node scripts/reset-mfa.mjs --user=<username>");
  process.exit(2);
}

const env = bacaEnv();
const conn = await mysql.createConnection({
  host: env.DB_HOST ?? "127.0.0.1",
  port: Number(env.DB_PORT ?? 3306),
  user: env.DB_USER ?? "root",
  password: env.DB_PASSWORD ?? "",
  database: env.DB_NAME ?? "simklinik_kpsg",
  ...opsiAutentikasi(env),
});

try {
  const [rows] = await conn.query(
    `SELECT id, site_id, (mfa_secret IS NOT NULL) AS aktif
       FROM users WHERE username = ? AND deleted_at IS NULL`,
    [username],
  );
  if (rows.length === 0) {
    console.error(`Akun "${username}" tidak ditemukan.`);
    process.exit(1);
  }
  const u = rows[0];
  if (!u.aktif) {
    console.log(`Akun "${username}" memang belum memakai verifikasi dua langkah. Tidak ada yang diubah.`);
    process.exit(0);
  }
  await conn.query(
    `UPDATE users
        SET mfa_secret = NULL, mfa_tertunda = NULL, mfa_kode_cadangan = NULL,
            mfa_langkah_terakhir = NULL, mfa_aktif_at = NULL
      WHERE id = ?`,
    [u.id],
  );
  await conn.query(
    `INSERT INTO audit_logs (site_id, user_id, aksi, entity, entity_id, data_after)
     VALUES (?, NULL, 'reset_mfa', 'users', ?, ?)`,
    [u.site_id, u.id, JSON.stringify({ via: "scripts/reset-mfa.mjs" })],
  );
  console.log(
    `Verifikasi dua langkah "${username}" dikosongkan. Seluruh sesinya berakhir; ` +
      "ia akan diminta mendaftar ulang saat masuk berikutnya.",
  );
} finally {
  await conn.end();
}
