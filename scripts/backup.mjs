/**
 * Backup basis data + berkas unggahan.
 *
 * Menghasilkan satu folder bertanggal berisi:
 *   - `simklinik_kpsg-<stempel>.sql[.enc]`  — seluruh basis data (mysqldump)
 *   - `storage/`                             — salinan berkas unggahan
 *   - `MANIFEST.txt`                         — versi, ukuran, SHA-256, cara pulihkan
 *
 * SHA-256 bukan hiasan: backup yang rusak diam-diam sama saja dengan tidak
 * punya backup, dan baru ketahuan justru saat dibutuhkan. Verifikasilah
 * dengan `node scripts/backup.mjs --verifikasi <folder>`.
 *
 * ENKRIPSI (asesmen keamanan SATUSEHAT kontrol 8 & 16)
 * Bila `BACKUP_KEY` diset di .env, dump dan setiap berkas unggahan
 * dienkripsi AES-256-GCM SEBELUM menyentuh disk — tidak pernah ada salinan
 * polos sementara. Berkas terenkripsi berakhiran `.enc`:
 *
 *     "KPSGENC1" (8 byte) | IV (12 byte) | ciphertext | tag GCM (16 byte)
 *
 * Tag GCM membuat perubahan satu bit pun ketahuan saat didekripsi. Tanpa
 * BACKUP_KEY, backup tetap dibuat polos seperti sebelumnya dengan peringatan
 * — migrasi saat deploy bergantung pada skrip ini, dan deploy yang gagal
 * karena kunci belum dipasang lebih merugikan daripada backup polos sekali.
 *
 * KUNCI YANG HILANG = BACKUP YANG HILANG. Simpan BACKUP_KEY juga di luar
 * server (brankas password klinik). Sidik kuncinya tertulis di MANIFEST
 * supaya jelas kunci mana yang membuka backup mana.
 *
 * Pemakaian:
 *   node scripts/backup.mjs [--tujuan=D:\backup-kpsg]
 *   node scripts/backup.mjs --verifikasi D:\backup-kpsg\2026-08-02_0930
 *   node scripts/backup.mjs --dekripsi   D:\backup-kpsg\2026-08-02_0930 [--ke=D:\pulih]
 */
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, open, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createReadStream, createWriteStream, readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { argAutentikasiCli } from "../src/lib/db-koneksi.mjs";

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

async function sha256(berkas) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(berkas)
      .on("data", (c) => h.update(c))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}

// --- Enkripsi -------------------------------------------------------------

const MAGIC = Buffer.from("KPSGENC1");
const PANJANG_KEPALA = MAGIC.length + 12;
const PANJANG_TAG = 16;
const AKHIRAN = ".enc";

function kunciBackup(env) {
  const s = env.BACKUP_KEY?.trim();
  if (!s) return null;
  const k = Buffer.from(s, "base64url");
  if (k.length !== 32) {
    console.error(
      "BACKUP_KEY tidak sah — harus 32 byte base64url. Buat dengan:\n" +
        `  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`,
    );
    process.exit(2);
  }
  return k;
}

/** 16 karakter heksa pertama SHA-256 kunci — penanda, bukan kuncinya. */
const sidikKunci = (k) => createHash("sha256").update(k).digest("hex").slice(0, 16);

/** Alirkan `sumber` (stream) ke `tujuan` terenkripsi. */
async function tulisTerenkripsi(sumber, tujuan, kunci) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", kunci, iv);
  const keluar = createWriteStream(tujuan, { mode: 0o600 });
  keluar.write(Buffer.concat([MAGIC, iv]));
  await pipeline(sumber, c, keluar);
  await appendFile(tujuan, c.getAuthTag());
}

/**
 * Dekripsi `berkas` ke `tujuan` (stream). Melempar galat bila kunci salah
 * atau isi berubah — tag GCM diperiksa di `final()`, setelah seluruh isi
 * terbaca, jadi tujuan yang sudah terlanjur tertulis harus dianggap rusak.
 */
async function bacaTerenkripsi(berkas, tujuan, kunci) {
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
  const isi = createReadStream(berkas, { start: PANJANG_KEPALA, end: size - PANJANG_TAG - 1 });
  await pipeline(isi, d, tujuan);
}

const pembuang = () => new Writable({ write: (_c, _e, cb) => cb() });

async function daftarBerkas(d, dasar = d) {
  const out = [];
  for (const e of await readdir(d, { withFileTypes: true })) {
    if (e.name === ".gitignore") continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) out.push(...(await daftarBerkas(p, dasar)));
    else out.push(path.relative(dasar, p));
  }
  return out;
}

const arg = process.argv.slice(2);
const env = bacaEnv();

// --- Mode verifikasi -----------------------------------------------------
const iVerif = arg.indexOf("--verifikasi");
if (iVerif !== -1) {
  const folder = arg[iVerif + 1];
  if (!folder) {
    console.error("Sebutkan folder backup yang mau diverifikasi.");
    process.exit(2);
  }
  const manifest = await readFile(path.join(folder, "MANIFEST.txt"), "utf8");
  const baris = manifest
    .split(/\r?\n/)
    .map((b) => /^SHA256\s+([a-f0-9]{64})\s+(.+)$/.exec(b))
    .filter(Boolean);

  let rusak = 0;
  for (const [, hash, nama] of baris) {
    const nyata = await sha256(path.join(folder, nama));
    const cocok = nyata === hash;
    console.log(`  ${cocok ? "OK    " : "RUSAK "} ${nama}`);
    if (!cocok) rusak++;
  }

  /*
   * Checksum hanya membuktikan berkasnya tidak berubah sejak ditulis.
   * Backup terenkripsi baru terbukti BISA DIPULIHKAN bila kuncinya yang
   * sekarang ada memang membukanya — jadi bila kunci tersedia, seluruh
   * berkas .enc didekripsi percobaan (ke mana-mana, tidak ditulis).
   */
  const kunci = kunciBackup(env);
  const terenkripsi = (await daftarBerkas(folder)).filter((f) => f.endsWith(AKHIRAN));
  if (terenkripsi.length > 0) {
    if (!kunci) {
      console.log(`\n  (${terenkripsi.length} berkas terenkripsi tidak diuji buka — BACKUP_KEY tidak diset)`);
    } else {
      let gagal = 0;
      for (const f of terenkripsi) {
        try {
          await bacaTerenkripsi(path.join(folder, f), pembuang(), kunci);
        } catch {
          gagal++;
          console.log(`  TAK TERBUKA ${f}`);
        }
      }
      console.log(
        gagal === 0
          ? `\n  ${terenkripsi.length} berkas terenkripsi terbuka dengan kunci ${sidikKunci(kunci)}.`
          : `\n  ${gagal} berkas terenkripsi TIDAK bisa dibuka dengan kunci ${sidikKunci(kunci)}.`,
      );
      rusak += gagal;
    }
  }

  console.log(
    rusak === 0
      ? `\n${baris.length} berkas cocok — backup utuh.\n`
      : `\n${rusak} berkas bermasalah — backup ini tidak bisa diandalkan.\n`,
  );
  process.exit(rusak === 0 ? 0 : 1);
}

// --- Mode dekripsi -------------------------------------------------------
const iDek = arg.indexOf("--dekripsi");
if (iDek !== -1) {
  const folder = arg[iDek + 1];
  if (!folder) {
    console.error("Sebutkan folder backup yang mau didekripsi.");
    process.exit(2);
  }
  const kunci = kunciBackup(env);
  if (!kunci) {
    console.error("BACKUP_KEY tidak diset — backup terenkripsi tidak bisa dibuka tanpa kuncinya.");
    process.exit(2);
  }
  const ke = arg.find((a) => a.startsWith("--ke="))?.slice(5) ?? `${folder.replace(/[\\/]+$/, "")}-terbuka`;
  await mkdir(ke, { recursive: true, mode: 0o700 });

  let n = 0;
  for (const f of await daftarBerkas(folder)) {
    const asal = path.join(folder, f);
    if (f.endsWith(AKHIRAN)) {
      const tujuan = path.join(ke, f.slice(0, -AKHIRAN.length));
      await mkdir(path.dirname(tujuan), { recursive: true, mode: 0o700 });
      try {
        await bacaTerenkripsi(asal, createWriteStream(tujuan, { mode: 0o600 }), kunci);
      } catch (e) {
        console.error(`\nGagal membuka ${f}: ${e.message}\nKunci salah, atau berkas rusak. Hasil di ${ke} TIDAK boleh dipakai.`);
        process.exit(1);
      }
      n++;
    } else if (f === "MANIFEST.txt") {
      await writeFile(path.join(ke, f), await readFile(asal));
    }
  }
  console.log(`\n${n} berkas didekripsi ke ${ke}\nIkuti CARA MEMULIHKAN di MANIFEST.txt, lalu HAPUS folder itu setelah selesai.\n`);
  process.exit(0);
}

// --- Mode backup ---------------------------------------------------------
const db = env.DB_NAME ?? "simklinik_kpsg";
const kunci = kunciBackup(env);
const tujuanAkar =
  arg.find((a) => a.startsWith("--tujuan="))?.slice(9) ??
  path.join(process.cwd(), "..", "backup-kpsg");

const sekarang = new Date();
const stempel = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Jakarta",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit",
})
  .format(sekarang)
  .replace(" ", "_")
  .replace(":", "");

const folder = path.join(tujuanAkar, stempel);
// 0700: hanya pemilik proses yang bisa membuka folder backup (berlaku di
// Linux; di Windows diatur lewat ACL folder tujuan).
await mkdir(folder, { recursive: true, mode: 0o700 });
await chmod(folder, 0o700).catch(() => undefined);

const namaSql = `${db}-${stempel}.sql${kunci ? AKHIRAN : ""}`;
const berkasSql = path.join(folder, namaSql);

console.log(`\nBackup ke ${folder}`);
if (kunci) {
  console.log(`Enkripsi AES-256-GCM, kunci ${sidikKunci(kunci)}\n`);
} else {
  console.log(
    "\n  PERINGATAN: BACKUP_KEY tidak diset — backup ini TIDAK terenkripsi.\n" +
      "  Seluruh rekam medis pasien tersimpan polos. Lihat .env.example.\n",
  );
}
console.log("  1/3  mysqldump…");

/*
 * `--single-transaction` membuat dump konsisten TANPA mengunci tabel —
 * penting karena klinik bisa saja sedang melayani pasien saat backup jalan.
 * Berlaku untuk InnoDB, dan seluruh tabel sistem ini InnoDB.
 *
 * Password diberikan lewat variabel lingkungan `MYSQL_PWD`, bukan argumen
 * `-p`: argumen proses terlihat oleh pengguna lain di mesin yang sama.
 */
const argDump = [
  "--host", env.DB_HOST ?? "127.0.0.1",
  "--port", String(env.DB_PORT ?? 3306),
  ...argAutentikasiCli(env),
  "--user", env.DB_USER ?? "root",
  "--single-transaction",
  // MySQL 8.0.21+ meminta hak PROCESS untuk dump tablespace; akun aplikasi
  // biasanya tidak punya, dan sistem ini tidak memakai tablespace.
  "--no-tablespaces",
  "--routines",
  "--triggers",
  "--events",
  "--default-character-set=utf8mb4",
  // Tanpa kunci: tulis langsung ke berkas seperti sebelumnya. Dengan kunci:
  // keluaran dialirkan lewat stdout ke enkripsi, tidak pernah polos di disk.
  ...(kunci ? [] : ["--result-file", berkasSql]),
  db,
];

await new Promise((resolve, reject) => {
  const p = spawn("mysqldump", argDump, {
    env: { ...process.env, MYSQL_PWD: env.DB_PASSWORD ?? "" },
    stdio: ["ignore", kunci ? "pipe" : "inherit", "inherit"],
  });
  let selesaiTulis = Promise.resolve();
  if (kunci) {
    selesaiTulis = tulisTerenkripsi(p.stdout, berkasSql, kunci);
    selesaiTulis.catch(reject);
  }
  p.on("error", (e) =>
    reject(
      new Error(
        `mysqldump tidak bisa dijalankan (${e.message}). ` +
          `Pastikan folder bin MySQL/MariaDB ada di PATH.`,
      ),
    ),
  );
  p.on("close", (kode) =>
    kode === 0
      ? selesaiTulis.then(resolve, reject)
      : reject(new Error(`mysqldump keluar dengan kode ${kode}`)),
  );
});
await chmod(berkasSql, 0o600).catch(() => undefined);

console.log("  2/3  menyalin storage/…");
const asalStorage = path.join(process.cwd(), "storage");
let jumlahBerkas = 0;
/*
 * Hanya "folder belum ada" yang boleh dilewati. Dulu SETIAP galat (izin
 * ditolak, disk penuh, berhenti di tengah) ditelan dan dilaporkan sebagai
 * "storage/ kosong" — backup tampak utuh padahal lampiran rekam medis
 * pasien tidak ikut. Galat lain kini menghentikan backup, dan jumlah berkas
 * salinan dicocokkan dengan sumbernya.
 */
let adaStorage = true;
try {
  await stat(asalStorage);
} catch (e) {
  if (e?.code !== "ENOENT") throw e;
  adaStorage = false;
  console.log("       (storage/ belum ada — tidak ada lampiran untuk disalin)");
}
if (adaStorage) {
  const sumber = await daftarBerkas(asalStorage);
  jumlahBerkas = sumber.length;
  // Dibuat lebih dulu: storage/ yang kosong (hanya .gitignore) tidak menyalin
  // apa pun, dan pencocokan jumlah di bawah akan gagal membaca folder yang
  // tidak pernah ada.
  await mkdir(path.join(folder, "storage"), { recursive: true, mode: 0o700 });
  for (const rel of sumber) {
    const tujuan = path.join(folder, "storage", rel + (kunci ? AKHIRAN : ""));
    await mkdir(path.dirname(tujuan), { recursive: true, mode: 0o700 });
    const asal = createReadStream(path.join(asalStorage, rel));
    if (kunci) await tulisTerenkripsi(asal, tujuan, kunci);
    else await pipeline(asal, createWriteStream(tujuan, { mode: 0o600 }));
  }
  const tersalin = (await daftarBerkas(path.join(folder, "storage"))).length;
  if (tersalin !== jumlahBerkas) {
    throw new Error(
      `Penyalinan storage/ tidak lengkap: ${tersalin} dari ${jumlahBerkas} berkas. Backup DIBATALKAN.`,
    );
  }
}

console.log("  3/3  menulis manifest…");
const ukuran = (await stat(berkasSql)).size;
const hash = await sha256(berkasSql);
const namaSqlPolos = kunci ? namaSql.slice(0, -AKHIRAN.length) : namaSql;

const langkahDekripsi = kunci
  ? `0. Buka enkripsinya lebih dulu (butuh BACKUP_KEY dengan sidik ${sidikKunci(kunci)}):
       node scripts/backup.mjs --dekripsi "${folder}" --ke=<folder-sementara>
   Langkah berikut dijalankan di <folder-sementara>.

`
  : "";

await writeFile(
  path.join(folder, "MANIFEST.txt"),
  `BACKUP SIM KLINIK KPSG
======================
Dibuat        : ${sekarang.toISOString()}
Zona klinik   : ${stempel} WIB
Basis data    : ${db}
Ukuran dump   : ${(ukuran / 1024 / 1024).toFixed(2)} MB
Berkas unggahan: ${jumlahBerkas}
Enkripsi      : ${kunci ? `AES-256-GCM, sidik kunci ${sidikKunci(kunci)}` : "TIDAK ADA"}

SHA256  ${hash}  ${namaSql}

CARA MEMULIHKAN
---------------
${langkahDekripsi}1. Siapkan basis data kosong:
       mysql -u root -e "DROP DATABASE IF EXISTS ${db}; CREATE DATABASE ${db} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"

2. Muat dump:
       mysql -u root ${db} < ${namaSqlPolos}

3. Kembalikan berkas unggahan:
       salin isi folder storage/ di backup ini ke storage/ pada aplikasi.

4. Verifikasi sebelum dipakai:
       node uji/jalankan.mjs uji-rekonsiliasi.ts

PERIKSA KEUTUHAN BACKUP INI
---------------------------
       node scripts/backup.mjs --verifikasi "${folder}"

CATATAN
-------
Dump ini memuat SELURUH rekam medis pasien. Perlakukan seperti berkas rekam
medis fisik: batasi yang bisa mengaksesnya, dan jangan menaruhnya di
penyimpanan awan umum tanpa persetujuan tertulis klinik.${
    kunci
      ? `
Backup ini terenkripsi; tanpa BACKUP_KEY isinya TIDAK BISA dipulihkan oleh
siapa pun, termasuk tim IT. Simpan kuncinya terpisah dari backup.`
      : `
Backup ini TIDAK terenkripsi. Pasang BACKUP_KEY (lihat .env.example).`
  }
`,
  { encoding: "utf8", mode: 0o600 },
);

console.log(`
Selesai.
  Dump    : ${(ukuran / 1024 / 1024).toFixed(2)} MB${kunci ? " (terenkripsi)" : ""}
  Berkas  : ${jumlahBerkas}
  SHA-256 : ${hash.slice(0, 16)}…

Verifikasi: node scripts/backup.mjs --verifikasi "${folder}"
`);
