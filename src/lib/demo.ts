/** Demo mode flag (server only). Demo builds never bind live credentials. */
export function isDemoMode() {
  return process.env.DEMO_MODE === "true";
}
