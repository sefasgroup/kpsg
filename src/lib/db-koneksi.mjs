/**
 * Opsi autentikasi MySQL, dipakai bersama oleh aplikasi (src/lib/db.ts) dan
 * skrip operasional (migrasi, pantau-akses, uji-pulih, backup, …).
 *
 * Latar belakang: akun MySQL 8 memakai `caching_sha2_password`. Saat cache
 * autentikasi server kosong — misalnya tepat setelah server di-reboot —
 * kata sandi harus dikirim terenkripsi dengan kunci RSA server. Di mysql2
 * 3.27 (naik dari 3.23), kunci itu TIDAK lagi diambil otomatis lewat koneksi tanpa
 * TLS (penyerang di jalur jaringan bisa menukar kuncinya), sehingga koneksi
 * pertama setelah reboot gagal dengan PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED.
 *
 * Urutan pilihan, dari yang paling aman:
 *   1. `DB_SOCKET` diset  → Unix socket. Tidak lewat jaringan sama sekali,
 *      jadi kunci RSA tidak dibutuhkan. Disarankan untuk produksi.
 *   2. Host loopback      → pengambilan kunci diizinkan. Tidak ada "jalur
 *      jaringan" di 127.0.0.1 yang bisa disadap selain dari dalam server
 *      itu sendiri.
 *   3. Host lain          → tidak diizinkan; pakai TLS.
 */

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

/** @param {Record<string, string | undefined>} env */
function diLoopback(env) {
  return LOOPBACK.has((env.DB_HOST ?? "127.0.0.1").trim().toLowerCase());
}

/**
 * Tambahan opsi untuk `mysql.createPool` / `createConnection`.
 * @param {Record<string, string | undefined>} env
 * @returns {{ socketPath?: string, allowPublicKeyRetrieval?: boolean }}
 */
export function opsiAutentikasi(env) {
  if (env.DB_SOCKET) return { socketPath: env.DB_SOCKET };
  return diLoopback(env) ? { allowPublicKeyRetrieval: true } : {};
}

/**
 * Argumen setara untuk klien CLI `mysql` / `mysqldump`. Diletakkan SETELAH
 * `--host`/`--port`: `--protocol=SOCKET` menimpa keduanya.
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function argAutentikasiCli(env) {
  if (env.DB_SOCKET) return ["--protocol=SOCKET", "--socket", env.DB_SOCKET];
  return diLoopback(env) ? ["--get-server-public-key"] : [];
}
