import Link from "next/link";
export default function NotFound() {
  return (
    <main className="mx-auto max-w-md p-10 text-center">
      <h1 className="text-xl font-semibold">Not found</h1>
      <p className="mt-2 text-sm text-slate">That order, case or page does not exist, or it belongs to a store you cannot see.</p>
      <Link href="/" className="mt-4 inline-block text-teal underline">Back to overview</Link>
    </main>
  );
}
