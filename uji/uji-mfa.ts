/**
 * Uji MFA & JEJAK AKSES — asesmen keamanan SATUSEHAT kontrol 17 & 18.
 *
 *   node uji/jalankan.mjs uji-mfa.ts
 *
 * Butuh basis data berisi db/seed.sql (akun `admin`, `dokter`, password
 * kpsg12345). MFA akun yang dipakai dikosongkan lagi di akhir.
 *
 *   1. TOTP cocok dengan vektor uji RFC 6238 (SHA-1).
 *   2. Kode yang sudah dipakai ditolak (replay), jam meleset ±30 dtk diterima.
 *   3. Rahasia terenkripsi; isi yang diubah ditolak; tanpa MFA_KEY MFA tidak
 *      dipaksakan.
 *   4. Kode cadangan hanya berlaku sekali.
 *   5. Alur akun: Admin Cabang tanpa MFA → `mfaBelum`; setelah daftar,
 *      password saja tidak menerbitkan sesi; sidik lama tidak lagi sah.
 *   6. Tantangan yang terbit sebelum akun berubah (MFA direset) ditolak.
 *   7. Jejak akses `view` tidak berlipat dalam jeda; `print` selalu dicatat.
 */
import { randomBytes } from "node:crypto";
import type { RowDataPacket } from "mysql2";

process.env.MFA_KEY = randomBytes(32).toString("base64url");

const { execute, pool, queryOne, transaction } = await import("../src/lib/db");
const mfa = await import("../src/lib/mfa");
const akun = await import("../src/lib/mfa-akun");
const auth = await import("../src/lib/auth");
const { catatAkses } = await import("../src/lib/audit-akses");

let gagal = 0;
const ok = (nama: string, lulus: boolean, detail = "") => {
  console.log(`  ${lulus ? "PASS" : "GAGAL"}  ${nama}${detail ? " — " + detail : ""}`);
  if (!lulus) gagal++;
};

// --- 1. RFC 6238 ------------------------------------------------------------
console.log("\n1. TOTP sesuai RFC 6238");
const rahasiaRfc = mfa.base32Encode(Buffer.from("12345678901234567890"));
ok("base32 vektor RFC", rahasiaRfc === "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", rahasiaRfc);
for (const [detik, kode] of [
  [59, "287082"], [1111111109, "081804"], [1234567890, "005924"], [2000000000, "279037"],
] as const) {
  const k = mfa.kodePada(rahasiaRfc, Math.floor(detik / 30));
  ok(`T=${detik}`, k === kode, k);
}
const acak = randomBytes(20);
ok("base32 bolak-balik", mfa.base32Decode(mfa.base32Encode(acak)).equals(acak));

// --- 2. Jendela & replay -------------------------------------------------------
console.log("\n2. Jendela waktu & kode bekas");
const r = mfa.buatRahasia();
const t = Date.UTC(2026, 11, 10, 3, 0, 15);
const L = mfa.langkahSaatIni(t);
ok("kode saat ini", mfa.cocokkanTotp(r, mfa.kodePada(r, L), null, t) === L);
ok("kode 30 dtk lalu", mfa.cocokkanTotp(r, mfa.kodePada(r, L - 1), null, t) === L - 1);
ok("kode 60 dtk lalu ditolak", mfa.cocokkanTotp(r, mfa.kodePada(r, L - 2), null, t) === null);
ok("langkah yang sudah dipakai ditolak", mfa.cocokkanTotp(r, mfa.kodePada(r, L), L, t) === null);
ok("bukan 6 digit ditolak", mfa.cocokkanTotp(r, "12345", null, t) === null);

// --- 3. Enkripsi -------------------------------------------------------------
console.log("\n3. Enkripsi rahasia");
const sandi = mfa.enkripsiRahasia(r);
ok("tidak tersimpan polos", !sandi.includes(r));
ok("bolak-balik", mfa.dekripsiRahasia(sandi) === r);
const rusak = sandi.slice(0, -2) + (sandi.endsWith("A") ? "BB" : "AA");
let ditolak = false;
try { mfa.dekripsiRahasia(rusak); } catch { ditolak = true; }
ok("isi diubah ditolak (tag GCM)", ditolak);
const simpanKunci = process.env.MFA_KEY;
delete process.env.MFA_KEY;
mfa._setelUlangKunci();
ok("tanpa MFA_KEY: tidak dipaksakan", mfa.wajibMfa("admin_cabang") === false);
process.env.MFA_KEY = "terlalu-pendek";
mfa._setelUlangKunci();
ok("MFA_KEY rusak: tidak melempar, tidak dipaksakan", mfa.wajibMfa("admin_cabang") === false);
process.env.MFA_KEY = simpanKunci;
mfa._setelUlangKunci();
ok("dengan MFA_KEY: Admin Cabang wajib", mfa.wajibMfa("admin_cabang") === true);
ok("dengan MFA_KEY: dokter tidak wajib", mfa.wajibMfa("dokter") === false);

// --- 4. Kode cadangan ---------------------------------------------------------
console.log("\n4. Kode cadangan");
const cad = mfa.buatKodeCadangan();
ok("8 kode unik", new Set(cad.kode).size === 8);
const sisa = mfa.pakaiKodeCadangan(cad.kode[3].toLowerCase().replace("-", " "), cad.hash);
ok("diterima (huruf kecil, spasi)", sisa?.length === 7);
ok("kedua kalinya ditolak", sisa !== null && mfa.pakaiKodeCadangan(cad.kode[3], sisa) === null);

// --- 5. Alur akun ------------------------------------------------------------
console.log("\n5. Alur akun");
const admin = await queryOne<RowDataPacket & { id: number }>(
  `SELECT id FROM users WHERE username = 'admin'`,
);
if (!admin) throw new Error("Akun 'admin' tidak ada — muat db/seed.sql lebih dulu.");
const uid = Number(admin.id);
await akun.resetMfaPengguna(uid);
await execute(`UPDATE users SET is_active = 1 WHERE id = ?`, [uid]);

const awal = await auth.verifyCredentials("admin", "kpsg12345");
ok("tanpa MFA: sesi langsung terbit", awal?.perluKodeMfa === false);
ok("tanpa MFA: Admin Cabang ditandai mfaBelum", awal?.sesi.mfaBelum === true);

const { rahasia } = await akun.mulaiPendaftaranMfa(uid, "admin");
const salah = await akun.konfirmasiPendaftaranMfa(uid, "000000");
ok("konfirmasi kode salah ditolak", !salah.ok);
const daftar = await akun.konfirmasiPendaftaranMfa(uid, mfa.kodePada(rahasia, mfa.langkahSaatIni()));
ok("konfirmasi kode benar → aktif", daftar.ok);
const kodeCad = daftar.ok ? daftar.kodeCadangan : [];

ok("sesi lama tidak sah lagi (sidik berubah)",
  awal ? !(await auth.sesiMasihSah(uid, awal.sesi.sv)) : false);

const kedua = await auth.verifyCredentials("admin", "kpsg12345");
ok("dengan MFA: password saja tidak menerbitkan sesi", kedua?.perluKodeMfa === true);
ok("dengan MFA: mfaBelum hilang", kedua?.sesi.mfaBelum === false);

const tant = { uid, username: "admin", sv: kedua?.sesi.sv ?? "" };
// Kode pendaftaran memakai langkah saat ini; kode berikutnya yang sah adalah
// langkah sesudahnya — dibangkitkan di sini supaya uji tidak menunggu 30 dtk.
ok("kode yang sama dengan saat daftar ditolak (replay)",
  (await auth.verifikasiKodeLogin(tant, mfa.kodePada(rahasia, mfa.langkahSaatIni()))) === null);
const masuk = await auth.verifikasiKodeLogin(tant, mfa.kodePada(rahasia, mfa.langkahSaatIni() + 1));
ok("kode langkah berikut diterima", masuk?.cara === "totp");
ok("sesi hasil MFA sah", masuk ? await auth.sesiMasihSah(uid, masuk.sesi.sv) : false);

const pakaiCad = await auth.verifikasiKodeLogin(tant, kodeCad[0]);
ok("kode cadangan diterima", pakaiCad?.cara === "kode_cadangan");
ok("kode cadangan yang sama ditolak", (await auth.verifikasiKodeLogin(tant, kodeCad[0])) === null);
ok("sisa kode cadangan 7", (await akun.statusMfa(uid)).sisaKodeCadangan === 7);

// Dua permintaan serentak dengan kode cadangan yang sama: tepat satu lolos.
const serentak = await Promise.all([
  transaction((c) => akun.periksaKodeMfa(c, uid, kodeCad[1])),
  transaction((c) => akun.periksaKodeMfa(c, uid, kodeCad[1])),
]);
ok("serentak: tepat satu lolos", serentak.filter(Boolean).length === 1, JSON.stringify(serentak));

// --- 6. Tantangan basi ---------------------------------------------------------
console.log("\n6. Tantangan setelah MFA direset Super Admin");
await akun.resetMfaPengguna(uid);
ok("tantangan dengan sidik lama ditolak",
  (await auth.verifikasiKodeLogin(tant, kodeCad[2])) === null);

// --- 7. Jejak akses ------------------------------------------------------------
console.log("\n7. Jejak akses");
const dokter = await auth.verifyCredentials("dokter", "kpsg12345");
if (!dokter) throw new Error("Akun 'dokter' tidak bisa masuk.");
const s = dokter.sesi;
const ENT = "uji_akses";
await execute(`DELETE FROM audit_logs WHERE entity = ?`, [ENT]);
await catatAkses({ session: s, aksi: "view", entity: ENT, entityId: 1, info: { patient_id: 9 } });
await catatAkses({ session: s, aksi: "view", entity: ENT, entityId: 1 });
await catatAkses({ session: s, aksi: "view", entity: ENT, entityId: 2 });
await catatAkses({ session: s, aksi: "print", entity: ENT, entityId: 1 });
await catatAkses({ session: s, aksi: "print", entity: ENT, entityId: 1 });
const n = async (aksi: string, id: number) =>
  Number((await queryOne<RowDataPacket & { n: number }>(
    `SELECT COUNT(*) AS n FROM audit_logs WHERE entity = ? AND aksi = ? AND entity_id = ? AND user_id = ?`,
    [ENT, aksi, id, s.id],
  ))?.n);
ok("view berulang dalam jeda dicatat sekali", (await n("view", 1)) === 1);
ok("view catatan lain dicatat", (await n("view", 2)) === 1);
ok("print selalu dicatat", (await n("print", 1)) === 2);
await execute(`DELETE FROM audit_logs WHERE entity = ?`, [ENT]);

await akun.resetMfaPengguna(uid);
await pool.end();
console.log(gagal === 0 ? "\nSEMUA LULUS\n" : `\n${gagal} GAGAL\n`);
process.exit(gagal === 0 ? 0 : 1);
