"use client";

import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import toast from "react-hot-toast";
import { ArrowLeft, Eye, EyeOff, LogIn, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";

const schema = z.object({
  username: z.string().trim().min(1, "Username wajib diisi"),
  password: z.string().min(1, "Password wajib diisi"),
});

type FormValues = z.infer<typeof schema>;

export function LoginForm() {
  const router = useRouter();
  const [lihatPassword, setLihatPassword] = useState(false);
  /** Password sudah benar; tinggal kode verifikasi dua langkah. */
  const [langkahKode, setLangkahKode] = useState(false);

  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({ resolver: zodResolver(schema) });

  function masuk(redirectTo: string | undefined) {
    toast.success("Berhasil masuk");
    router.replace(redirectTo ?? "/dashboard");
    router.refresh();
  }

  async function onSubmit(values: FormValues) {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values),
    });

    if (!res.ok) {
      const { message } = await res.json().catch(() => ({ message: null }));
      const pesan = message ?? "Username atau password salah.";
      setError("password", { message: pesan });
      toast.error(pesan);
      return;
    }

    const data = await res.json();
    if (data.mfa) {
      setLangkahKode(true);
      return;
    }
    masuk(data.redirectTo);
  }

  if (langkahKode) {
    return (
      <FormKodeMfa
        onBerhasil={masuk}
        onUlang={() => setLangkahKode(false)}
      />
    );
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4">
      <Field label="Username" htmlFor="username" required error={errors.username?.message}>
        <Input
          id="username"
          autoComplete="username"
          autoFocus
          aria-invalid={Boolean(errors.username)}
          {...register("username")}
        />
      </Field>

      <Field label="Password" htmlFor="password" required error={errors.password?.message}>
        <div className="relative">
          <Input
            id="password"
            type={lihatPassword ? "text" : "password"}
            autoComplete="current-password"
            className="pr-10"
            aria-invalid={Boolean(errors.password)}
            {...register("password")}
          />
          <button
            type="button"
            onClick={() => setLihatPassword((v) => !v)}
            aria-label={lihatPassword ? "Sembunyikan password" : "Tampilkan password"}
            className="absolute inset-y-0 right-0 flex items-center px-3 text-ink-faint hover:text-ink"
          >
            {lihatPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
          </button>
        </div>
      </Field>

      <Button type="submit" variant="primary" disabled={isSubmitting} className="mt-1">
        <LogIn />
        {isSubmitting ? "Memeriksa…" : "Masuk"}
      </Button>
    </form>
  );
}

function FormKodeMfa({
  onBerhasil,
  onUlang,
}: {
  onBerhasil: (redirectTo: string | undefined) => void;
  onUlang: () => void;
}) {
  const [kode, setKode] = useState("");
  const [galat, setGalat] = useState<string | null>(null);
  const [proses, setProses] = useState(false);

  async function kirim(e: React.FormEvent) {
    e.preventDefault();
    setProses(true);
    setGalat(null);
    try {
      const res = await fetch("/api/auth/mfa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kode }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const pesan = data.message ?? "Kode verifikasi salah.";
        toast.error(pesan);
        if (data.ulang) {
          onUlang();
          return;
        }
        setGalat(pesan);
        setKode("");
        return;
      }
      if (data.kodeCadangan) {
        toast("Satu kode cadangan terpakai dan tidak berlaku lagi.", { duration: 6000 });
      }
      onBerhasil(data.redirectTo);
    } finally {
      setProses(false);
    }
  }

  return (
    <form onSubmit={kirim} className="flex flex-col gap-4">
      <p className="text-body text-ink-muted">
        Buka aplikasi authenticator di ponsel Anda dan masukkan kode 6 digit
        untuk <span className="font-medium text-ink">SIM Klinik KPSG</span>.
      </p>
      <Field
        label="Kode Verifikasi"
        htmlFor="kode"
        required
        error={galat ?? undefined}
        hint="Ponsel hilang? Masukkan salah satu kode cadangan Anda."
      >
        <Input
          id="kode"
          value={kode}
          onChange={(e) => setKode(e.target.value)}
          inputMode="text"
          autoComplete="one-time-code"
          autoFocus
          maxLength={20}
          className="font-mono tracking-widest"
          aria-invalid={Boolean(galat)}
        />
      </Field>
      <Button type="submit" variant="primary" disabled={proses || kode.trim().length < 6}>
        <ShieldCheck />
        {proses ? "Memeriksa…" : "Verifikasi"}
      </Button>
      <Button type="button" variant="ghost" onClick={onUlang} disabled={proses}>
        <ArrowLeft />
        Kembali
      </Button>
    </form>
  );
}
