import "server-only";
import {
  createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt,
  timingSafeEqual,
} from "node:crypto";
import type { RoleCode } from "./rbac";

/**
 * Verifikasi dua langkah (TOTP, RFC 6238) — asesmen keamanan SATUSEHAT
 * kontrol 18: MFA wajib untuk akun berhak administratif.
 *
 * Ditulis dengan `node:crypto` saja. TOTP hanyalah HMAC-SHA1 atas hitungan
 * 30 detik; pustaka pihak ketiga untuk itu menambah satu entri SBOM yang
 * harus dipantau (kontrol 12) tanpa menambah keamanan apa pun.
 *
 * Kompatibel dengan Google Authenticator, Microsoft Authenticator, Authy,
 * 1Password, dsb.: SHA-1, 6 digit, periode 30 detik — satu-satunya
 * kombinasi yang didukung semua aplikasi itu.
 */

/** Peran yang WAJIB memakai MFA. Peran lain boleh mengaktifkannya sendiri. */
export const ROLE_WAJIB_MFA: readonly RoleCode[] = ["super_admin", "admin_cabang"];

export const PENERBIT = "SIM Klinik KPSG";
const PERIODE = 30;
const DIGIT = 6;
/** ±1 langkah: jam ponsel yang meleset sampai 30 detik masih diterima. */
const JENDELA = 1;

// ---------------------------------------------------------------------
// Base32 (RFC 4648) — format rahasia yang dipahami aplikasi authenticator
// ---------------------------------------------------------------------

const ABJAD = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let nilai = 0;
  let out = "";
  for (const b of buf) {
    nilai = (nilai << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ABJAD[(nilai >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ABJAD[(nilai << (5 - bits)) & 31];
  return out;
}

export function base32Decode(teks: string): Buffer {
  const bersih = teks.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let nilai = 0;
  const out: number[] = [];
  for (const c of bersih) {
    const i = ABJAD.indexOf(c);
    if (i === -1) throw new Error("Rahasia base32 tidak sah.");
    nilai = (nilai << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((nilai >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// ---------------------------------------------------------------------
// TOTP
// ---------------------------------------------------------------------

/** 160 bit — panjang yang dianjurkan RFC 4226 untuk HMAC-SHA1. */
export function buatRahasia(): string {
  return base32Encode(randomBytes(20));
}

export function langkahSaatIni(sekarangMs = Date.now()): number {
  return Math.floor(sekarangMs / 1000 / PERIODE);
}

/** HOTP (RFC 4226) untuk satu langkah waktu. */
export function kodePada(rahasia: string, langkah: number): string {
  const pesan = Buffer.alloc(8);
  pesan.writeBigUInt64BE(BigInt(langkah));
  const h = createHmac("sha1", base32Decode(rahasia)).update(pesan).digest();
  const o = h[h.length - 1] & 0x0f;
  const angka =
    (((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 10 ** DIGIT;
  return String(angka).padStart(DIGIT, "0");
}

/**
 * Mencocokkan kode 6 digit. Mengembalikan langkah waktu yang cocok, atau
 * null. Langkah yang sudah pernah diterima (`langkahTerakhir`) DITOLAK:
 * kode yang terlihat orang di belakang layar tidak boleh bisa dipakai
 * ulang dalam 30–90 detik masa berlakunya.
 */
export function cocokkanTotp(
  rahasia: string,
  kode: string,
  langkahTerakhir: number | null,
  sekarangMs = Date.now(),
): number | null {
  const bersih = kode.replace(/\s/g, "");
  if (!/^\d{6}$/.test(bersih)) return null;
  const kini = langkahSaatIni(sekarangMs);
  for (let d = -JENDELA; d <= JENDELA; d++) {
    const langkah = kini + d;
    if (langkahTerakhir !== null && langkah <= langkahTerakhir) continue;
    const a = Buffer.from(kodePada(rahasia, langkah));
    if (timingSafeEqual(a, Buffer.from(bersih))) return langkah;
  }
  return null;
}

export function otpauthUri(username: string, rahasia: string): string {
  const label = encodeURIComponent(`${PENERBIT}:${username}`);
  const q = new URLSearchParams({
    secret: rahasia,
    issuer: PENERBIT,
    algorithm: "SHA1",
    digits: String(DIGIT),
    period: String(PERIODE),
  });
  return `otpauth://totp/${label}?${q}`;
}

/** Rahasia dikelompokkan per 4 huruf supaya mudah diketik manual. */
export function rahasiaTerbaca(rahasia: string): string {
  return rahasia.match(/.{1,4}/g)?.join(" ") ?? rahasia;
}

// ---------------------------------------------------------------------
// Kode cadangan — jalan masuk bila ponsel hilang
// ---------------------------------------------------------------------

/** Tanpa huruf/angka yang mudah tertukar (0/O, 1/I/L). */
const ABJAD_CADANGAN = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const JUMLAH_KODE_CADANGAN = 8;

function normalKodeCadangan(kode: string): string {
  return kode.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

export function hashKodeCadangan(kode: string): string {
  return createHash("sha256").update(normalKodeCadangan(kode)).digest("hex");
}

/**
 * Kode cadangan 10 karakter (~49 bit) — cukup untuk SHA-256 tanpa salt:
 * kode dibangkitkan acak oleh sistem, bukan dipilih manusia, jadi tidak ada
 * kamus yang bisa dicoba. Disimpan hanya hash-nya; teksnya tampil sekali.
 */
export function buatKodeCadangan(): { kode: string[]; hash: string[] } {
  const kode = Array.from({ length: JUMLAH_KODE_CADANGAN }, () => {
    let s = "";
    for (let i = 0; i < 10; i++) s += ABJAD_CADANGAN[randomInt(ABJAD_CADANGAN.length)];
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
  return { kode, hash: kode.map(hashKodeCadangan) };
}

/**
 * Bila `kode` adalah salah satu kode cadangan, kembalikan daftar hash yang
 * TERSISA (kode itu dicoret). Selain itu null.
 */
export function pakaiKodeCadangan(kode: string, hashTersimpan: string[]): string[] | null {
  if (normalKodeCadangan(kode).length !== 10) return null;
  const h = hashKodeCadangan(kode);
  const i = hashTersimpan.indexOf(h);
  return i === -1 ? null : hashTersimpan.filter((_, j) => j !== i);
}

// ---------------------------------------------------------------------
// Enkripsi rahasia TOTP di basis data
// ---------------------------------------------------------------------

/*
 * Rahasia TOTP TIDAK boleh disimpan apa adanya: siapa pun yang memegang
 * salinan basis data (backup, dump untuk debugging) bisa membangkitkan kode
 * setiap admin. Kuncinya di variabel lingkungan `MFA_KEY` — terpisah dari
 * basis data, dan terpisah dari SESSION_SECRET supaya merotasi kunci sesi
 * (yang wajar dilakukan) tidak mematikan MFA seluruh admin.
 */

let kunciCache: Buffer | null | undefined;

function kunci(): Buffer | null {
  if (kunciCache !== undefined) return kunciCache;
  const s = process.env.MFA_KEY?.trim();
  if (!s) return (kunciCache = null);
  const buf = Buffer.from(s, "base64url");
  if (buf.length !== 32) {
    // Dicatat, bukan dilempar: galat di sini dipanggil dari jalur login dan
    // akan menutup pintu masuk untuk SEMUA pengguna, bukan hanya admin.
    console.error(
      "[KEAMANAN] MFA_KEY tidak sah (harus 32 byte base64url) — diperlakukan " +
        "seperti belum diset. Buat dengan: " +
        `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`,
    );
    return (kunciCache = null);
  }
  return (kunciCache = buf);
}

let sudahDiperingatkan = false;

/**
 * Apakah server siap menjalankan MFA (MFA_KEY terpasang).
 *
 * Tanpa kunci, MFA TIDAK dipaksakan dan sebuah peringatan ditulis ke log —
 * sama dengan sikap terhadap SESSION_SECRET contoh di lib/session.ts. Deploy
 * berjalan otomatis; memaksa MFA tanpa kunci berarti seluruh admin terkunci
 * di halaman pendaftaran yang tidak bisa berhasil.
 */
export function mfaSiap(): boolean {
  const ada = kunci() !== null;
  if (!ada && !sudahDiperingatkan) {
    sudahDiperingatkan = true;
    console.error(
      "[KEAMANAN] MFA_KEY belum diset — verifikasi dua langkah untuk Super Admin " +
        "dan Admin Cabang TIDAK dipaksakan. Lihat .env.example.",
    );
  }
  return ada;
}

export function wajibMfa(role: RoleCode): boolean {
  return ROLE_WAJIB_MFA.includes(role) && mfaSiap();
}

const VERSI = "v1";

export function enkripsiRahasia(teks: string): string {
  const k = kunci();
  if (!k) throw new Error("MFA_KEY belum diset di server.");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k, iv);
  const isi = Buffer.concat([c.update(teks, "utf8"), c.final()]);
  return `${VERSI}:${Buffer.concat([iv, c.getAuthTag(), isi]).toString("base64url")}`;
}

export function dekripsiRahasia(tersimpan: string): string {
  const k = kunci();
  if (!k) throw new Error("MFA_KEY belum diset di server.");
  const [versi, data] = tersimpan.split(":");
  if (versi !== VERSI || !data) throw new Error("Format rahasia MFA tidak dikenal.");
  const buf = Buffer.from(data, "base64url");
  const d = createDecipheriv("aes-256-gcm", k, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}

/** Untuk uji: lupakan kunci yang sudah dibaca dari lingkungan. */
export function _setelUlangKunci() {
  kunciCache = undefined;
}
