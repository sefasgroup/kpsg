/**
 * Uji pemulihan bencana (Disaster Recovery) — asesmen keamanan SATUSEHAT
 * kontrol 23.
 *
 * Backup yang belum pernah dicoba dipulihkan hanyalah harapan. Skrip ini
 * membuktikan backup terbaru BENAR-BENAR bisa menghidupkan kembali basis
 * data, dan mengukur berapa lama (RTO) serta berapa data yang hilang (RPO):
 *
 *   1. Verifikasi checksum + kunci backup      (scripts/backup.mjs --verifikasi)
 *   2. Buat basis data sementara  <db>_ujipulih_<stempel>
 *   3. Dekripsi dump langsung ke klien `mysql` — tidak pernah polos di disk
 *   4. Bandingkan jumlah baris tiap tabel dengan basis data produksi
 *   5. Hapus basis data sementara (selalu, termasuk saat gagal)
 *   6. Tulis laporan ke <folder induk backup>/laporan-uji-pulih/
 *
 * Basis data produksi hanya DIBACA (SELECT COUNT). Tidak ada yang ditulis ke
 * sana.
 *
 * Akun DB_USER butuh hak CREATE & DROP untuk basis data sementara. Bila akun
 * aplikasi tidak punya, jalankan dengan akun lain lewat variabel lingkungan
 * (mendahului .env):
 *
 *   DB_USER=root DB_PASSWORD=... node scripts/uji-pulih.mjs
 *
 * Pemakaian:
 *   node scripts/uji-pulih.mjs                       # backup terbaru
 *   node scripts/uji-pulih.mjs /var/www/backup-kpsg/2026-12-10_1747
 */
import { spawn, spawnSync } from "node:child_process";
import { createDecipheriv, createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { mkdir, open, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import mysql from "mysql2/promise";
import { argAutentikasiCli, opsiAutentikasi } from "../src/lib/db-koneksi.mjs";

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

// Format berkas terenkripsi — harus sama dengan scripts/backup.mjs.
const MAGIC = Buffer.from("KPSGENC1");
const PANJANG_KEPALA = MAGIC.length + 12;
const PANJANG_TAG = 16;

function kunciBackup(env) {
  const s = env.BACKUP_KEY?.trim();
  if (!s) return null;
  const k = Buffer.from(s, "base64url");
  if (k.length !== 32) throw new Error("BACKUP_KEY tidak sah — harus 32 byte base64url.");
  return k;
}
const sidikKunci = (k) => createHash("sha256").update(k).digest("hex").slice(0, 16);

async function aliranTerdekripsi(berkas, kunci) {
  const { size } = await stat(berkas);
  if (size < PANJANG_KEPALA + PANJANG_TAG) throw new Error("berkas terlalu pendek");
  const fd = await open(berkas, "r");
  const kepala = Buffer.alloc(PANJANG_KEPALA);
  const tag = Buffer.alloc(PANJANG_TAG);
  try {
    await fd.read(kepala, 0, PANJANG_KEPALA, 0);
    await fd.read(tag, 0, PANJANG_TAG, size - PANJANG_TAG);
  } finally {
    await fd.close();
  }
  if (!kepala.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("bukan berkas backup terenkripsi");
  const d = createDecipheriv("aes-256-gcm", kunci, kepala.subarray(MAGIC.length));
  d.setAuthTag(tag);
  return [createReadStream(berkas, { start: PANJANG_KEPALA, end: size - PANJANG_TAG - 1 }), d];
}

const FOLDER_BACKUP = /^\d{4}-\d{2}-\d{2}_\d{4}$/;
const detik = (ms) => `${(ms / 1000).toFixed(1)} detik`;
function durasi(ms) {
  const m = Math.floor(ms / 60000);
  const j = Math.floor(m / 60);
  if (j >= 24) return `${Math.floor(j / 24)} hari ${j % 24} jam`;
  if (j >= 1) return `${j} jam ${m % 60} menit`;
  return `${m} menit`;
}

const env = bacaEnv();
const db = env.DB_NAME ?? "simklinik_kpsg";
const akarBackup = path.join(process.cwd(), "..", "backup-kpsg");
const koneksi = {
  host: env.DB_HOST ?? "127.0.0.1",
  port: Number(env.DB_PORT ?? 3306),
  user: env.DB_USER ?? "root",
  password: env.DB_PASSWORD ?? "",
  ...opsiAutentikasi(env),
};

// --- Pilih backup ----------------------------------------------------------
let folder = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (!folder) {
  const calon = (await readdir(akarBackup, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && FOLDER_BACKUP.test(e.name))
    .map((e) => e.name)
    .sort();
  if (calon.length === 0) {
    console.error(`Tidak ada backup di ${akarBackup}. Jalankan dulu: node scripts/backup.mjs`);
    process.exit(2);
  }
  folder = path.join(akarBackup, calon.at(-1));
}

const manifest = await readFile(path.join(folder, "MANIFEST.txt"), "utf8");
const dibuat = new Date(/^Dibuat\s*:\s*(\S+)/m.exec(manifest)?.[1] ?? NaN);
const namaDump = /^SHA256\s+[a-f0-9]{64}\s+(.+\.sql(?:\.enc)?)$/m.exec(manifest)?.[1];
if (!namaDump || Number.isNaN(dibuat.getTime())) {
  console.error(`MANIFEST.txt di ${folder} tidak terbaca.`);
  process.exit(2);
}
const terenkripsi = namaDump.endsWith(".enc");

const mulai = new Date();
const stempel = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Jakarta",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
})
  .format(mulai)
  .replace(" ", "_")
  .replace(":", "");
const dbUji = `${db}_ujipulih_${stempel.replace(/-/g, "")}`;
// Pengaman: apa pun yang terjadi, yang dibuat dan dihapus BUKAN basis data produksi.
if (dbUji === db || !/_ujipulih_\d{8}_\d{4}$/.test(dbUji)) throw new Error("nama basis data uji tidak aman");

const langkah = [];
const catat = (s) => {
  langkah.push(s);
  console.log(`  ${s}`);
};

console.log(`\nUji pemulihan dari ${folder}\n`);

let hasil = { lulus: false, tabel: [], galat: null };
let conn;
let dbUjiDibuat = false;
const t0 = Date.now();
try {
  // 1. Verifikasi
  const v = spawnSync(process.execPath, ["scripts/backup.mjs", "--verifikasi", folder], {
    env: process.env,
    encoding: "utf8",
  });
  if (v.status !== 0) throw new Error(`verifikasi backup gagal:\n${v.stdout}${v.stderr}`);
  catat(`1. Checksum & kunci backup terverifikasi (${detik(Date.now() - t0)})`);

  // 2. Basis data sementara
  conn = await mysql.createConnection(koneksi);
  await conn.query(`CREATE DATABASE \`${dbUji}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  dbUjiDibuat = true;
  catat(`2. Basis data sementara dibuat: ${dbUji}`);

  // 3. Muat dump
  const t3 = Date.now();
  const kunci = terenkripsi ? kunciBackup(env) : null;
  if (terenkripsi && !kunci) throw new Error("backup terenkripsi tetapi BACKUP_KEY tidak diset");
  const klien = spawn(
    "mysql",
    [
      "--host", koneksi.host,
      "--port", String(koneksi.port),
      ...argAutentikasiCli(env),
      "--user", koneksi.user,
      "--default-character-set=utf8mb4",
      dbUji,
    ],
    { env: { ...process.env, MYSQL_PWD: koneksi.password }, stdio: ["pipe", "inherit", "pipe"] },
  );
  let stderr = "";
  klien.stderr.on("data", (c) => (stderr += c));
  const selesai = new Promise((resolve, reject) => {
    klien.on("error", (e) => reject(new Error(`klien mysql tidak bisa dijalankan (${e.message})`)));
    klien.on("close", (kode) =>
      kode === 0 ? resolve() : reject(new Error(`mysql keluar dengan kode ${kode}: ${stderr.trim()}`)),
    );
  });
  const berkasDump = path.join(folder, namaDump);
  const tahap = terenkripsi ? await aliranTerdekripsi(berkasDump, kunci) : [createReadStream(berkasDump)];
  await Promise.all([pipeline(...tahap, klien.stdin), selesai]);
  catat(
    `3. Dump dimuat${terenkripsi ? ` (didekripsi dengan kunci ${sidikKunci(kunci)}, tanpa salinan polos)` : ""} — ${detik(Date.now() - t3)}`,
  );

  // 4. Bandingkan
  const [daftar] = await conn.query(
    "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
    [db],
  );
  const [daftarUji] = await conn.query(
    "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'",
    [dbUji],
  );
  const adaDiUji = new Set(daftarUji.map((r) => r.t));
  for (const { t } of daftar) {
    const [[{ n: prod }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${db}\`.\`${t}\``);
    const pulih = adaDiUji.has(t)
      ? (await conn.query(`SELECT COUNT(*) AS n FROM \`${dbUji}\`.\`${t}\``))[0][0].n
      : null;
    hasil.tabel.push({ t, prod: Number(prod), pulih: pulih === null ? null : Number(pulih) });
  }
  const hilang = hasil.tabel.filter((r) => r.pulih === null);
  // Baris di produksi boleh lebih banyak (data masuk setelah backup dibuat);
  // hasil pulih yang LEBIH banyak dari produksi berarti ada yang janggal.
  const janggal = hasil.tabel.filter((r) => r.pulih !== null && r.pulih > r.prod);
  const totalProd = hasil.tabel.reduce((a, r) => a + r.prod, 0);
  const totalPulih = hasil.tabel.reduce((a, r) => a + (r.pulih ?? 0), 0);
  catat(
    `4. ${hasil.tabel.length} tabel dibandingkan — ${totalPulih.toLocaleString("id-ID")} baris pulih, ` +
      `${totalProd.toLocaleString("id-ID")} baris di produksi saat ini`,
  );
  if (hilang.length) throw new Error(`tabel tidak ada di hasil pulih: ${hilang.map((r) => r.t).join(", ")}`);
  if (janggal.length) throw new Error(`hasil pulih lebih banyak dari produksi: ${janggal.map((r) => r.t).join(", ")}`);
  hasil.lulus = true;
} catch (e) {
  hasil.galat = e instanceof Error ? e.message : String(e);
} finally {
  if (conn && dbUjiDibuat) {
    try {
      await conn.query(`DROP DATABASE IF EXISTS \`${dbUji}\``);
      catat(`5. Basis data sementara dihapus`);
    } catch (e) {
      catat(`5. GAGAL menghapus ${dbUji} — hapus manual: DROP DATABASE \`${dbUji}\`; (${e.message})`);
    }
  }
  await conn?.end();
}

const rto = Date.now() - t0;
const rpo = mulai.getTime() - dibuat.getTime();
const beda = hasil.tabel.filter((r) => r.pulih !== null && r.pulih !== r.prod);

const petunjukHak = /access denied/i.test(hasil.galat ?? "")
  ? `\nAkun ${koneksi.user} tidak berhak membuat basis data uji. Berikan hak khusus\nuntuk basis data uji saja (bukan produksi), lalu ulangi:\n  mysql -e "GRANT ALL ON \\\`${db.replace(/_/g, "\\\\_")}\\\\_ujipulih\\\\_%\\\`.* TO '${koneksi.user}'@'localhost';"\n`
  : "";

const laporan = `LAPORAN UJI PEMULIHAN (DISASTER RECOVERY)
SIM Klinik KPSG
==========================================
Tanggal uji     : ${stempel} WIB
Server          : ${(await import("node:os")).hostname()}
Backup diuji    : ${folder}
Backup dibuat   : ${dibuat.toISOString()}
Enkripsi        : ${terenkripsi ? "AES-256-GCM" : "TIDAK ADA"}
Hasil           : ${hasil.lulus ? "LULUS — basis data berhasil dipulihkan dari backup" : "GAGAL"}
${hasil.galat ? `Galat           : ${hasil.galat}\n${petunjukHak}` : ""}
UKURAN
  RTO terukur   : ${detik(rto)}  (verifikasi + pemulihan basis data penuh)
  RPO saat uji  : ${durasi(rpo)}  (umur backup terbaru = data yang hilang bila server musnah saat ini)

LANGKAH
${langkah.map((s) => `  ${s}`).join("\n")}

PERBANDINGAN TABEL (pulih / produksi saat ini)
${
  hasil.tabel.length
    ? hasil.tabel
        .map((r) => `  ${r.t.padEnd(38)} ${String(r.pulih ?? "-").padStart(8)} / ${String(r.prod).padEnd(8)}${r.pulih !== null && r.pulih !== r.prod ? " *" : ""}`)
        .join("\n")
    : "  (tidak sampai tahap perbandingan)"
}
${beda.length ? "\n  * selisih wajar bila data masuk setelah backup dibuat\n" : ""}
Basis data produksi hanya dibaca selama uji.${dbUjiDibuat ? " Basis data sementara dihapus\nsetelah uji selesai." : ""}
`;

const folderLaporan = path.join(path.dirname(path.resolve(folder)), "laporan-uji-pulih");
await mkdir(folderLaporan, { recursive: true, mode: 0o700 });
const berkasLaporan = path.join(folderLaporan, `${stempel}.txt`);
await writeFile(berkasLaporan, laporan, { encoding: "utf8", mode: 0o600 });

console.log(`\n${laporan}\nLaporan disimpan: ${berkasLaporan}\n`);
process.exit(hasil.lulus ? 0 : 1);
