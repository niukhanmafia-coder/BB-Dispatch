// Production entrypoint: apply migrations, then start Next. Exits non-zero if migrations fail.
import { spawnSync, spawn } from "node:child_process";

const migrate = spawnSync("node_modules/.bin/tsx", ["scripts/migrate.ts"], { stdio: "inherit" });
if (migrate.status !== 0) {
  console.error(JSON.stringify({ level: "error", msg: "migrations failed; not starting" }));
  process.exit(migrate.status ?? 1);
}
const web = spawn("node_modules/.bin/next", ["start", "-p", process.env.PORT ?? "3000"], { stdio: "inherit" });
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => web.kill(sig));
web.on("exit", (code) => process.exit(code ?? 0));
