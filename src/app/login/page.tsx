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
    <main className="flex min-h-screen items-center justify-center bg-ink px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center gap-3 text-center">
          <Image src="/babybrezza-wordmark-white.png" alt="Baby Brezza" width={180} height={35} priority />
          <p className="text-sm font-medium tracking-wide text-mist">Dispatch Control · ME &amp; KSA</p>
        </div>
        <div className="rounded-2xl bg-white p-6 shadow-xl">
          <h1 className="mb-4 text-lg font-semibold text-ink">Sign in</h1>
          <LoginForm next={next ?? "/"} />
        </div>
        {isDemoMode() && (
          <p className="mt-4 rounded-lg bg-sun px-3 py-2 text-center text-xs text-ink">
            <strong>Demo mode</strong> — synthetic data only. Demo accounts are listed in the README.
          </p>
        )}
        <p className="mt-4 text-center text-xs text-slate-400">Private application. Access is logged.</p>
      </div>
    </main>
  );
}
