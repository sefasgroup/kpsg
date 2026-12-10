import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, verifySession } from "@/lib/session";
import { canAccess } from "@/lib/rbac";

/**
 * Lapis pertama penegakan RBAC (CLAUDE.md §2.1).
 * (Next.js 16 mengganti konvensi `middleware.ts` menjadi `proxy.ts`.)
 *
 * Lapis kedua ada di layer data lewat requireRole()/requireAccess() —
 * proxy saja tidak cukup karena Route Handler bisa dipanggil langsung.
 */

const PUBLIC = ["/login", "/api/auth/login", "/api/auth/mfa", "/api/auth/sesi-berakhir"];

/*
 * Identitas pemanggil untuk log akses nginx (asesmen SATUSEHAT kontrol 15):
 * nginx mencatat header ini lewat `$upstream_http_x_kpsg_pengguna` lalu
 * menyembunyikannya dari browser (`proxy_hide_header`). Isinya hanya ID
 * akun dan kode peran — bukan nama, apalagi data pasien.
 */
const HEADER_PENGGUNA = "x-kpsg-pengguna";
function tandai(res: NextResponse, s: { id: number; role: string }) {
  res.headers.set(HEADER_PENGGUNA, `${s.id}/${s.role}`);
  return res;
}

export default async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (PUBLIC.some((p) => pathname === p || pathname.startsWith(p + "/"))) {
    return NextResponse.next();
  }

  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const session = token ? await verifySession(token) : null;

  if (!session) {
    const url = new URL("/login", request.url);
    if (pathname !== "/") url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }

  /*
   * Password sementara (akun baru / direset Super Admin) wajib diganti
   * sebelum bekerja. Tanpa ini setiap password staf selamanya adalah
   * password yang dipilih atau dilihat orang lain — dan siapa pun yang
   * mengetahuinya bisa bekerja atas nama staf itu.
   *
   * Hal yang sama untuk MFA wajib (Super Admin, Admin Cabang) yang belum
   * didaftarkan: akun berhak administratif tidak boleh bekerja hanya dengan
   * password.
   */
  if (
    (session.mustChangePw || session.mfaBelum) &&
    pathname !== "/akun" &&
    !pathname.startsWith("/api/auth/")
  ) {
    return tandai(NextResponse.redirect(new URL("/akun", request.url)), session);
  }

  if (!canAccess(session.role, pathname)) {
    return tandai(NextResponse.redirect(new URL("/dashboard", request.url)), session);
  }

  return tandai(NextResponse.next(), session);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|brand|favicon.ico).*)"],
};
