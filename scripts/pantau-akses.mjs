/**
 * Pemantauan akses data sensitif — asesmen keamanan SATUSEHAT kontrol 22.
 *
 * Audit Log sudah MENCATAT setiap kali rekam medis dibuka (`view`) atau
 * dicetak (`print`), setiap login gagal, dan setiap kode MFA yang salah.
 * Catatan saja belum cukup: tidak ada yang membaca ribuan baris tiap hari.
 * Skrip ini membacanya, mencari pola yang tidak wajar, lalu memberi tahu
 * orang yang berwenang.
 *
 * ATURAN (ambang bisa diubah lewat argumen):
 *
 *   akses_massal     Satu akun membuka ≥ 25 rekam medis BERBEDA dalam 60 menit.
 *                    Dokter umum jarang melebihi 10 pasien per jam; pola
 *                    seperti ini adalah ciri penyedotan data (scraping) atau
 *                    akun yang dipakai orang lain.
 *   cetak_massal     ≥ 10 cetakan rekam medis dalam 60 menit.
 *   akses_malam      Rekam medis dibuka/dicetak pukul 22.00–05.59 WIB.
 *   login_beruntun   ≥ 5 login gagal untuk satu username, atau ≥ 20 dari satu
 *                    IP, dalam 15 menit — tebak-tebakan password.
 *   mfa_gagal        ≥ 3 kode MFA salah untuk satu akun dalam 15 menit.
 *                    Paling serius: kode MFA baru diminta SETELAH password
 *                    benar, jadi password akun itu kemungkinan sudah bocor.
 *
 * SETIAP TEMUAN:
 *   1. dicatat di Audit Log (aksi `anomali_akses`, entitas `keamanan`) —
 *      jejaknya permanen, sama seperti aksi lain;
 *   2. dikirim sebagai notifikasi ke seluruh Super Admin aktif, dan ke
 *      Admin Cabang tempat akun itu bertugas.
 *
 * Temuan yang sama (aturan + akun/IP yang sama) tidak dikirim ulang selama
 * jendelanya masih berlaku, jadi skrip aman dijalankan tiap 15 menit.
 * Notifikasi tidak pernah memuat data pasien — hanya akun staf, jumlah, dan
 * rentang waktu.
 *
 * Pemakaian:
 *   node scripts/pantau-akses.mjs            # periksa & kirim peringatan
 *   node scripts/pantau-akses.mjs --lihat    # periksa saja, tidak menulis apa pun
 *   node scripts/pantau-akses.mjs --ambang-lihat=40 --jam-malam=23-5
 *   node scripts/pantau-akses.mjs --jam-malam=   # matikan aturan akses_malam
 *
 * Jadwal (cron, tiap 15 menit):
 *   *\/15 * * * *  cd /var/www/kpsg && /usr/bin/node scripts/pantau-akses.mjs >> /var/log/kpsg-pantau-akses.log 2>&1
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import mysql from "mysql2/promise";
import { opsiAutentikasi } from "../src/lib/db-koneksi.mjs";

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

const arg = process.argv.slice(2);
const opsi = (nama, bawaan) => {
  const a = arg.find((x) => x.startsWith(`--${nama}=`));
  return a === undefined ? bawaan : a.slice(nama.length + 3);
};
const angka = (nama, bawaan) => {
  const n = Number(opsi(nama, String(bawaan)));
  if (!Number.isInteger(n) || n < 1) {
    console.error(`--${nama} harus bilangan bulat ≥ 1.`);
    process.exit(2);
  }
  return n;
};

/** Waktu WIB yang terbaca manusia untuk Detail di Audit Log (bukan ISO UTC). */
const wib = (d) =>
  d instanceof Date ? d.toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" }) + " WIB" : d;

const lihatSaja = arg.includes("--lihat");
const MENIT = angka("menit", 60);
const AMBANG_LIHAT = angka("ambang-lihat", 25);
const AMBANG_CETAK = angka("ambang-cetak", 10);
const MENIT_LOGIN = angka("menit-login", 15);
const AMBANG_LOGIN_AKUN = angka("ambang-login", 5);
const AMBANG_LOGIN_IP = angka("ambang-login-ip", 20);
const AMBANG_MFA = angka("ambang-mfa", 3);
const jamMalam = opsi("jam-malam", "22-6");
let MALAM = null;
if (jamMalam !== "") {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(jamMalam);
  if (!m || +m[1] > 23 || +m[2] > 23) {
    console.error("--jam-malam berbentuk JAM_MULAI-JAM_SELESAI, mis. 22-6. Kosongkan untuk mematikan.");
    process.exit(2);
  }
  MALAM = { mulai: +m[1], selesai: +m[2] };
}
/** Satu peringatan akses malam per akun per malam sudah cukup. */
const MENIT_ULANG_MALAM = 12 * 60;

const env = bacaEnv();
const conn = await mysql.createConnection({
  host: env.DB_HOST ?? "127.0.0.1",
  port: Number(env.DB_PORT ?? 3306),
  user: env.DB_USER ?? "root",
  password: env.DB_PASSWORD ?? "",
  database: env.DB_NAME ?? "simklinik_kpsg",
  timezone: "local",
  ...opsiAutentikasi(env),
});

/** @type {{aturan:string, kunci:string, userId:number|null, siteId:number|null, ip:string|null, judul:string, pesan:string, jumlah:number, menitUlang:number, rincian:object}[]} */
const temuan = [];

// --- akses_massal ---------------------------------------------------------
{
  const [rows] = await conn.query(
    `SELECT a.user_id, u.nama, u.username, u.site_id, r.code AS peran,
            COUNT(DISTINCT a.entity, a.entity_id) AS n,
            MIN(a.created_at) AS dari, MAX(a.created_at) AS sampai
       FROM audit_logs a
       JOIN users u ON u.id = a.user_id
       JOIN roles r ON r.id = u.role_id
      WHERE a.aksi = 'view' AND a.created_at > NOW() - INTERVAL ? MINUTE
      GROUP BY a.user_id, u.nama, u.username, u.site_id, r.code
     HAVING n >= ?`,
    [MENIT, AMBANG_LIHAT],
  );
  for (const r of rows) {
    temuan.push({
      aturan: "akses_massal",
      kunci: `akses_massal:u${r.user_id}`,
      userId: r.user_id, siteId: r.site_id, ip: null, jumlah: Number(r.n), menitUlang: MENIT,
      judul: `Akses massal rekam medis oleh ${r.nama}`,
      pesan:
        `${r.nama} (${r.username}, ${r.peran}) membuka ${r.n} rekam medis berbeda dalam ${MENIT} menit ` +
        `(ambang ${AMBANG_LIHAT}). Pastikan ini pekerjaan yang wajar; bila tidak, nonaktifkan akunnya ` +
        `dan periksa Audit Log.`,
      rincian: { ambang: AMBANG_LIHAT, jendela_menit: MENIT, dari: wib(r.dari), sampai: wib(r.sampai) },
    });
  }
}

// --- cetak_massal ---------------------------------------------------------
{
  const [rows] = await conn.query(
    `SELECT a.user_id, u.nama, u.username, u.site_id, r.code AS peran, COUNT(*) AS n,
            MIN(a.created_at) AS dari, MAX(a.created_at) AS sampai
       FROM audit_logs a
       JOIN users u ON u.id = a.user_id
       JOIN roles r ON r.id = u.role_id
      WHERE a.aksi = 'print' AND a.created_at > NOW() - INTERVAL ? MINUTE
      GROUP BY a.user_id, u.nama, u.username, u.site_id, r.code
     HAVING n >= ?`,
    [MENIT, AMBANG_CETAK],
  );
  for (const r of rows) {
    temuan.push({
      aturan: "cetak_massal",
      kunci: `cetak_massal:u${r.user_id}`,
      userId: r.user_id, siteId: r.site_id, ip: null, jumlah: Number(r.n), menitUlang: MENIT,
      judul: `Cetak massal rekam medis oleh ${r.nama}`,
      pesan:
        `${r.nama} (${r.username}, ${r.peran}) mencetak ${r.n} rekam medis dalam ${MENIT} menit ` +
        `(ambang ${AMBANG_CETAK}). Rekam medis cetak yang keluar dari klinik tidak bisa ditarik kembali.`,
      rincian: { ambang: AMBANG_CETAK, jendela_menit: MENIT, dari: wib(r.dari), sampai: wib(r.sampai) },
    });
  }
}

// --- akses_malam ----------------------------------------------------------
if (MALAM) {
  const kondisiJam =
    MALAM.mulai > MALAM.selesai
      ? "(HOUR(a.created_at) >= ? OR HOUR(a.created_at) < ?)"
      : "(HOUR(a.created_at) >= ? AND HOUR(a.created_at) < ?)";
  const [rows] = await conn.query(
    `SELECT a.user_id, u.nama, u.username, u.site_id, r.code AS peran, COUNT(*) AS n,
            MIN(a.created_at) AS dari, MAX(a.created_at) AS sampai
       FROM audit_logs a
       JOIN users u ON u.id = a.user_id
       JOIN roles r ON r.id = u.role_id
      WHERE a.aksi IN ('view','print') AND a.created_at > NOW() - INTERVAL ? MINUTE
        AND ${kondisiJam}
      GROUP BY a.user_id, u.nama, u.username, u.site_id, r.code`,
    [MENIT, MALAM.mulai, MALAM.selesai],
  );
  const jam = `${String(MALAM.mulai).padStart(2, "0")}.00–${String((MALAM.selesai + 23) % 24).padStart(2, "0")}.59`;
  for (const r of rows) {
    temuan.push({
      aturan: "akses_malam",
      kunci: `akses_malam:u${r.user_id}`,
      userId: r.user_id, siteId: r.site_id, ip: null, jumlah: Number(r.n), menitUlang: MENIT_ULANG_MALAM,
      judul: `Akses rekam medis di luar jam layanan oleh ${r.nama}`,
      pesan:
        `${r.nama} (${r.username}, ${r.peran}) membuka/mencetak rekam medis ${r.n} kali pada ${jam} WIB. ` +
        `Pastikan memang ada layanan pada jam tersebut.`,
      rincian: { jam_malam: jamMalam, dari: wib(r.dari), sampai: wib(r.sampai) },
    });
  }
}

// --- login_beruntun (per username & per IP) -------------------------------
{
  const [perAkun] = await conn.query(
    `SELECT a.username, COUNT(*) AS n, COUNT(DISTINCT a.ip_address) AS jumlah_ip,
            MIN(a.created_at) AS dari, MAX(a.created_at) AS sampai,
            u.id AS user_id, u.nama, u.site_id
       FROM (SELECT JSON_UNQUOTE(JSON_EXTRACT(data_after, '$.username')) AS username,
                    ip_address, created_at
               FROM audit_logs
              WHERE aksi = 'login_gagal' AND created_at > NOW() - INTERVAL ? MINUTE) a
       LEFT JOIN users u ON u.username = a.username
      GROUP BY a.username, u.id, u.nama, u.site_id
     HAVING n >= ?`,
    [MENIT_LOGIN, AMBANG_LOGIN_AKUN],
  );
  for (const r of perAkun) {
    const ada = r.user_id != null;
    temuan.push({
      aturan: "login_beruntun",
      kunci: `login_beruntun:n${String(r.username).slice(0, 60)}`,
      userId: r.user_id ?? null, siteId: r.site_id ?? null, ip: null, jumlah: Number(r.n), menitUlang: MENIT_LOGIN,
      judul: ada ? `Percobaan login beruntun ke akun ${r.nama}` : `Percobaan login beruntun dengan username tak dikenal`,
      pesan:
        `${r.n} login gagal untuk username "${String(r.username).slice(0, 60)}" dalam ${MENIT_LOGIN} menit, ` +
        `dari ${r.jumlah_ip} alamat IP.` +
        (ada ? " Akun dikunci sementara oleh sistem; minta pemiliknya memastikan passwordnya kuat." : ""),
      rincian: { ambang: AMBANG_LOGIN_AKUN, jendela_menit: MENIT_LOGIN, dari: wib(r.dari), sampai: wib(r.sampai) },
    });
  }

  const [perIp] = await conn.query(
    `SELECT a.ip_address AS ip, COUNT(*) AS n,
            COUNT(DISTINCT JSON_UNQUOTE(JSON_EXTRACT(a.data_after, '$.username'))) AS jumlah_akun,
            MIN(a.created_at) AS dari, MAX(a.created_at) AS sampai
       FROM audit_logs a
      WHERE a.aksi = 'login_gagal' AND a.ip_address IS NOT NULL
        AND a.created_at > NOW() - INTERVAL ? MINUTE
      GROUP BY a.ip_address
     HAVING n >= ?`,
    [MENIT_LOGIN, AMBANG_LOGIN_IP],
  );
  for (const r of perIp) {
    temuan.push({
      aturan: "login_beruntun",
      kunci: `login_beruntun:ip${r.ip}`,
      userId: null, siteId: null, ip: r.ip, jumlah: Number(r.n), menitUlang: MENIT_LOGIN,
      judul: `Percobaan login beruntun dari IP ${r.ip}`,
      pesan:
        `${r.n} login gagal dari IP ${r.ip} ke ${r.jumlah_akun} username berbeda dalam ${MENIT_LOGIN} menit. ` +
        `Pertimbangkan memblokir IP ini di firewall: ufw deny from ${r.ip}`,
      rincian: { ambang: AMBANG_LOGIN_IP, jendela_menit: MENIT_LOGIN, dari: wib(r.dari), sampai: wib(r.sampai) },
    });
  }
}

// --- mfa_gagal ------------------------------------------------------------
{
  const [rows] = await conn.query(
    `SELECT a.entity_id AS user_id, u.nama, u.username, u.site_id, COUNT(*) AS n,
            COUNT(DISTINCT a.ip_address) AS jumlah_ip,
            MIN(a.created_at) AS dari, MAX(a.created_at) AS sampai
       FROM audit_logs a
       JOIN users u ON u.id = a.entity_id
      WHERE a.aksi = 'login_mfa_gagal' AND a.created_at > NOW() - INTERVAL ? MINUTE
      GROUP BY a.entity_id, u.nama, u.username, u.site_id
     HAVING n >= ?`,
    [MENIT_LOGIN, AMBANG_MFA],
  );
  for (const r of rows) {
    temuan.push({
      aturan: "mfa_gagal",
      kunci: `mfa_gagal:u${r.user_id}`,
      userId: r.user_id, siteId: r.site_id, ip: null, jumlah: Number(r.n), menitUlang: MENIT_LOGIN,
      judul: `Kode MFA salah berulang untuk akun ${r.nama}`,
      pesan:
        `${r.n} kode verifikasi salah untuk ${r.nama} (${r.username}) dalam ${MENIT_LOGIN} menit. ` +
        `Kode MFA hanya diminta SETELAH password benar — password akun ini kemungkinan sudah diketahui ` +
        `orang lain. Segera reset passwordnya.`,
      rincian: { ambang: AMBANG_MFA, jendela_menit: MENIT_LOGIN, dari: wib(r.dari), sampai: wib(r.sampai), jumlah_ip: Number(r.jumlah_ip) },
    });
  }
}

// --- Laporkan ---------------------------------------------------------------
const stempel = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" });
console.log(`\n[${stempel}] Pemantauan akses${lihatSaja ? " (LIHAT SAJA)" : ""} — ${temuan.length} temuan`);

let terkirim = 0;
let dilewati = 0;
if (temuan.length > 0) {
  const [superAdmin] = await conn.query(
    `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
      WHERE r.code = 'super_admin' AND u.is_active = 1 AND u.deleted_at IS NULL`,
  );
  const [[peranAdminCabang]] = await conn.query(`SELECT id FROM roles WHERE code = 'admin_cabang'`);

  for (const t of temuan) {
    const [[sudah]] = await conn.query(
      `SELECT COUNT(*) AS n FROM audit_logs
        WHERE entity = 'keamanan' AND aksi = 'anomali_akses'
          AND created_at > NOW() - INTERVAL ? MINUTE
          AND JSON_UNQUOTE(JSON_EXTRACT(data_after, '$.kunci')) = ?`,
      [t.menitUlang, t.kunci],
    );
    const baru = Number(sudah.n) === 0;
    console.log(`  ${baru ? "BARU    " : "SUDAH   "} ${t.aturan.padEnd(15)} ${t.judul} (${t.jumlah})`);
    if (!baru) {
      dilewati++;
      continue;
    }
    if (lihatSaja) continue;

    await conn.beginTransaction();
    try {
      await conn.query(
        `INSERT INTO audit_logs (site_id, user_id, aksi, entity, entity_id, data_after, ip_address)
         VALUES (?, NULL, 'anomali_akses', 'keamanan', ?, ?, ?)`,
        [
          t.siteId,
          t.userId,
          JSON.stringify({ aturan: t.aturan, kunci: t.kunci, jumlah: t.jumlah, ...t.rincian }),
          t.ip,
        ],
      );
      const isi = [
        "anomali_akses",
        t.judul.slice(0, 150),
        t.pesan.slice(0, 2000),
      ];
      for (const sa of superAdmin) {
        await conn.query(
          `INSERT INTO notifications (site_id, user_id, role_id, jenis, judul, pesan, link)
           VALUES (?, ?, NULL, ?, ?, ?, '/audit?aksi=anomali_akses')`,
          [t.siteId, sa.id, ...isi],
        );
      }
      if (t.siteId && peranAdminCabang) {
        await conn.query(
          `INSERT INTO notifications (site_id, user_id, role_id, jenis, judul, pesan, link)
           VALUES (?, NULL, ?, ?, ?, ?, NULL)`,
          [t.siteId, peranAdminCabang.id, ...isi],
        );
      }
      await conn.commit();
      terkirim++;
    } catch (e) {
      await conn.rollback();
      throw e;
    }
  }
}

console.log(
  lihatSaja
    ? `  (tidak ada yang ditulis)\n`
    : `  ${terkirim} peringatan dikirim, ${dilewati} sudah pernah dikirim.\n`,
);
await conn.end();
