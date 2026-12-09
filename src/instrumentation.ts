/**
 * Next.js instrumentation: runs once per server instance before it serves requests.
 * Node-only work lives in ./instrumentation-node, imported only inside the NEXT_RUNTIME
 * branch so the edge bundle (middleware) never includes it.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { registerNode } = await import("./instrumentation-node");
    await registerNode();
  }
}
