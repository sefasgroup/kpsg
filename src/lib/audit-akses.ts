import "server-only";
import { headers } from "next/headers";
import { ipKlien } from "./batas-login";
import { execute, queryOne } from "./db";
import type { SessionUser } from "./session";

/**
 * Jejak AKSES BACA data sensitif — asesmen keamanan SATUSEHAT kontrol 17:
 * audit trail wajib mencatat login, perubahan data, DAN akses terhadap data
 * sensitif.
 *
 * `auditLog()` di lib/auth.ts mencatat perubahan. Berkas ini melengkapinya
 * dengan siapa MEMBUKA atau MENCETAK rekam medis — kebocoran data kesehatan
 * hampir selalu berupa pembacaan, bukan pengubahan, dan tanpa jejak ini
 * pertanyaan "siapa saja yang melihat rekam medis pasien X?" tidak punya
 * jawaban.
 *
 * Aksi yang dicatat:
 *   - `view`  — membuka layar yang menampilkan data klinis;
 *   - `print` — mengambil rekam medis untuk dicetak (selalu dicatat).
 */

/**
 * `view` yang sama oleh orang yang sama dalam rentang ini tidak dicatat
 * ulang. Layar dokter dimuat ulang puluhan kali selama satu pemeriksaan
 * (setiap simpan memicu render ulang); mencatat semuanya menenggelamkan
 * jejak yang berarti di antara ribuan baris yang identik.
 */
const JEDA_VIEW_MENIT = 10;

export type AksiAkses = "view" | "print";

/** `headers()` melempar secara SINKRON bila dipanggil di luar request. */
async function headerRequest() {
  try {
    return await headers();
  } catch {
    return null;
  }
}

export async function catatAkses(opts: {
  session: SessionUser;
  aksi: AksiAkses;
  /** Tabel catatan yang dibuka: `visits`, `patients`, `lab_orders`, `visit_documents`. */
  entity: string;
  entityId: number;
  /** Konteks tambahan, mis. pasien pemilik catatan. JANGAN isi data klinis. */
  info?: Record<string, unknown>;
}): Promise<void> {
  /*
   * Tidak pernah melempar: gagal mencatat tidak boleh menutup layar dokter
   * di tengah pelayanan. Galatnya tetap ditulis ke log server agar terlihat.
   */
  try {
    const { session, aksi, entity, entityId } = opts;

    if (aksi === "view") {
      const sudah = await queryOne(
        `SELECT 1 AS x FROM audit_logs
          WHERE entity = ? AND entity_id = ? AND user_id = ? AND aksi = 'view'
            AND created_at > NOW() - INTERVAL ${JEDA_VIEW_MENIT} MINUTE
          LIMIT 1`,
        [entity, entityId, session.id],
      );
      if (sudah) return;
    }

    // Di luar request (skrip, uji) tidak ada header — tetap dicatat tanpa IP.
    const h = await headerRequest();
    await execute(
      `INSERT INTO audit_logs
         (site_id, user_id, aksi, entity, entity_id, data_after, ip_address, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        session.siteId,
        session.id,
        aksi,
        entity,
        entityId,
        opts.info ? JSON.stringify(opts.info) : null,
        h ? ipKlien(h as unknown as Headers).slice(0, 45) : null,
        (h?.get("user-agent") ?? "").slice(0, 255) || null,
      ],
    );
  } catch (err) {
    console.error("[AUDIT] Gagal mencatat akses", opts.aksi, opts.entity, opts.entityId, err);
  }
}
