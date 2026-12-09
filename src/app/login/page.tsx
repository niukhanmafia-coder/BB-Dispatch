import Image from "next/image";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/auth/session";
import { isDemoMode } from "@/lib/demo";
import { LoginForm } from "./login-form";

export const metadata = { title: "Sign in" };
export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  if (await getCurrentUser()) redirect("/");
  const { next } = await searchParams;
  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center gap-3 text-center">
          <span aria-hidden="true" className="inline-flex size-11 items-center justify-center rounded-xl bg-[linear-gradient(135deg,#4f46e5,#7c74f2)] font-display text-[20px] font-semibold text-white">
            bb
          </span>
          <Image src="/babybrezza-wordmark.png" alt="Baby Brezza" width={140} height={27} priority className="opacity-80" />
          <p className="text-sm font-medium text-muted">Dispatch Control · ME &amp; KSA</p>
        </div>
        <div className="rounded-xl border border-line bg-surface p-6 shadow-[0_1px_2px_rgba(24,24,27,0.04)] sm:p-7">
          <h1 className="mb-5 font-display text-[32px] font-medium leading-none tracking-tight text-ink">Sign in</h1>
          <LoginForm next={next ?? "/"} />
        </div>
        {isDemoMode() && (
          <p className="mt-4 rounded-lg border border-[#f1d58c] bg-[#fdf3dc] px-3 py-2 text-center text-xs text-[#6b4100]">
            <strong>Demo mode</strong> — synthetic data only. Demo accounts are listed in the README.
          </p>
        )}
        <p className="mt-4 text-center text-xs text-subtle">Private application. Access is logged.</p>
      </div>
    </main>
  );
}
