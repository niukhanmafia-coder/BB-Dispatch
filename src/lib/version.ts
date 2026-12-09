import pkg from "../../package.json";

/** "0.2.0+abc1234" — package version plus the deployed commit when the platform exposes it. */
export function appVersion() {
  const sha = process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.GIT_SHA ?? "";
  return sha ? `${pkg.version}+${sha.slice(0, 7)}` : pkg.version;
}
