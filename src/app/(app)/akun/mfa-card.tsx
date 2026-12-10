"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { Copy, ShieldCheck, ShieldOff, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import {
  aktifkanMfaAction, buatUlangKodeCadanganAction, mulaiMfaAction, nonaktifkanMfaAction,
} from "./actions";

type Props = {
  aktif: boolean;
  wajib: boolean;
  sisaKodeCadangan: number;
  /** Ke mana setelah pendaftaran yang diwajibkan selesai. */
  beranda: string | null;
};

type Tahap =
  | { t: "diam" }
  | { t: "pindai"; rahasia: string; svg: string }
  | { t: "kode-cadangan"; kode: string[] }
  | { t: "konfirmasi"; aksi: "buat-ulang" | "nonaktif" };

export function MfaCard({ aktif, wajib, sisaKodeCadangan, beranda }: Props) {
  const router = useRouter();
  const [tahap, setTahap] = useState<Tahap>({ t: "diam" });
  const [kode, setKode] = useState("");
  const [proses, setProses] = useState(false);

  async function jalankan<T>(fn: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>) {
    setProses(true);
    try {
      const h = await fn();
      if (!h.ok) {
        toast.error(h.error);
        return null;
      }
      return h.data;
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
      return null;
    } finally {
      setProses(false);
    }
  }

  async function mulai() {
    const d = await jalankan(() => mulaiMfaAction());
    if (d) {
      setKode("");
      setTahap({ t: "pindai", ...d });
    }
  }

  async function aktifkan(e: React.FormEvent) {
    e.preventDefault();
    const d = await jalankan(() => aktifkanMfaAction(kode));
    if (d) {
      toast.success("Verifikasi dua langkah aktif.");
      setTahap({ t: "kode-cadangan", kode: d.kodeCadangan });
    }
  }

  async function konfirmasi(e: React.FormEvent) {
    e.preventDefault();
    if (tahap.t !== "konfirmasi") return;
    if (tahap.aksi === "buat-ulang") {
      const d = await jalankan(() => buatUlangKodeCadanganAction(kode));
      if (d) setTahap({ t: "kode-cadangan", kode: d.kodeCadangan });
    } else {
      const d = await jalankan(() => nonaktifkanMfaAction(kode));
      if (d) {
        toast.success("Verifikasi dua langkah dinonaktifkan.");
        setTahap({ t: "diam" });
        router.refresh();
      }
    }
  }

  function selesai() {
    setTahap({ t: "diam" });
    if (beranda) router.replace(beranda);
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle icon={ShieldCheck}>Verifikasi Dua Langkah</CardTitle>
        {aktif ? <Badge variant="success">Aktif</Badge> : <Badge variant="warning">Belum aktif</Badge>}
      </CardHeader>

      {tahap.t === "diam" && !aktif ? (
        <div className="flex flex-col gap-3 text-body">
          <p className="text-ink-muted">
            Setelah aktif, masuk ke sistem membutuhkan password <em>dan</em> kode
            6 digit dari aplikasi authenticator di ponsel Anda (Google
            Authenticator, Microsoft Authenticator, dsb.).
            {wajib ? " Peran Anda wajib mengaktifkannya sebelum mulai bekerja." : null}
          </p>
          <div>
            <Button variant="primary" onClick={mulai} disabled={proses}>
              <ShieldCheck />
              {proses ? "Menyiapkan…" : "Aktifkan"}
            </Button>
          </div>
        </div>
      ) : null}

      {tahap.t === "diam" && aktif ? (
        <div className="flex flex-col gap-3 text-body">
          <p className="text-ink-muted">
            Sisa kode cadangan: <span className="font-medium text-ink">{sisaKodeCadangan}</span>
            {sisaKodeCadangan <= 2 ? " — buat ulang sebelum habis." : null}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => { setKode(""); setTahap({ t: "konfirmasi", aksi: "buat-ulang" }); }}>
              <RefreshCw />
              Buat Ulang Kode Cadangan
            </Button>
            {!wajib ? (
              <Button variant="ghost" onClick={() => { setKode(""); setTahap({ t: "konfirmasi", aksi: "nonaktif" }); }}>
                <ShieldOff />
                Nonaktifkan
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {tahap.t === "pindai" ? (
        <form onSubmit={aktifkan} className="flex flex-col gap-4 text-body">
          <ol className="list-decimal space-y-1 pl-5 text-ink-muted">
            <li>Buka aplikasi authenticator, pilih tambah akun, lalu pindai kode QR ini.</li>
            <li>Masukkan kode 6 digit yang muncul untuk memastikan berhasil.</li>
          </ol>
          <div
            className="mx-auto w-48 rounded-md border border-line bg-white p-2"
            // SVG dibangkitkan di server oleh `uqr` dari URI otpauth kita sendiri.
            dangerouslySetInnerHTML={{ __html: tahap.svg }}
          />
          <p className="text-center text-meta text-ink-muted">
            Tidak bisa memindai? Ketik kunci ini:
            <br />
            <span className="font-mono text-body text-ink select-all">{tahap.rahasia}</span>
          </p>
          <Field label="Kode dari aplikasi" htmlFor="kode-mfa" required>
            <Input
              id="kode-mfa"
              value={kode}
              onChange={(e) => setKode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              className="font-mono tracking-widest"
              autoFocus
            />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" disabled={proses || kode.trim().length !== 6}>
              {proses ? "Memeriksa…" : "Konfirmasi"}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setTahap({ t: "diam" })} disabled={proses}>
              Batal
            </Button>
          </div>
        </form>
      ) : null}

      {tahap.t === "kode-cadangan" ? (
        <div className="flex flex-col gap-3 text-body">
          <p className="rounded-lg border border-warning/25 bg-warning-bg px-3 py-2 text-ink">
            Simpan kode cadangan ini di tempat aman (dicetak atau di pengelola
            password). Masing-masing hanya bisa dipakai <strong>sekali</strong>, bila
            ponsel Anda hilang. Kode ini <strong>tidak akan ditampilkan lagi</strong>.
          </p>
          <ul className="grid grid-cols-2 gap-2 rounded-md border border-line p-3 font-mono text-ink">
            {tahap.kode.map((k) => (
              <li key={k}>{k}</li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(tahap.kode.join("\n"))
                  .then(() => toast.success("Kode cadangan disalin."));
              }}
            >
              <Copy />
              Salin
            </Button>
            <Button variant="primary" onClick={selesai}>
              Saya sudah menyimpannya
            </Button>
          </div>
        </div>
      ) : null}

      {tahap.t === "konfirmasi" ? (
        <form onSubmit={konfirmasi} className="flex flex-col gap-3 text-body">
          <p className="text-ink-muted">
            {tahap.aksi === "buat-ulang"
              ? "Kode cadangan lama tidak berlaku lagi setelah ini."
              : "Setelah dinonaktifkan, masuk hanya membutuhkan password."}
          </p>
          <Field label="Kode dari aplikasi atau kode cadangan" htmlFor="kode-konfirmasi" required>
            <Input
              id="kode-konfirmasi"
              value={kode}
              onChange={(e) => setKode(e.target.value)}
              autoComplete="one-time-code"
              maxLength={20}
              className="font-mono tracking-widest"
              autoFocus
            />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" disabled={proses || kode.trim().length < 6}>
              {proses ? "Memeriksa…" : "Lanjutkan"}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setTahap({ t: "diam" })} disabled={proses}>
              Batal
            </Button>
          </div>
        </form>
      ) : null}
    </Card>
  );
}
