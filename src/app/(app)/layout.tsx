import { requireUser } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { Shell } from "@/components/shell";
import { formatInZone } from "@/domain/time";
import { isDemoMode, isEmbeddedDemoDb } from "@/lib/demo";
import { errorText } from "@/lib/errors";
import { log } from "@/lib/log";
import { appVersion } from "@/lib/version";
import { currentStore } from "@/lib/view";
import { sourcesStatus } from "@/services/queries";
import { requestNow } from "@/services/board";
import { unconfirmedAwbCount } from "@/services/awb-contents";

export const dynamic = "force-dynamic";

/** The nav badge is a nicety: a failed count never breaks the page. */
async function awbCheckCount(...args: Parameters<typeof unconfirmedAwbCount>): Promise<number> {
  try {
    return await unconfirmedAwbCount(...args);
  } catch (e) {
    log.error("awb check count failed", { error: errorText(e, 200) });
    return 0;
  }
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const db = getDb();
  const store = await currentStore();
  const actor = toActor(user);
  const now = requestNow();
  const [sources, awbCheck] = await Promise.all([sourcesStatus(db), can(user.role, "awb.contents") ? awbCheckCount(db, actor, { store, now }) : Promise.resolve(0)]);
  const external = sources.filter((x) => x.kind !== "warehouse");
  const problems = external.filter((x) => !["Live", "Demo"].includes(x.fresh.label)).map((x) => `${x.label}: ${x.fresh.label}`);
  const last = external.map((x) => x.lastSuccessAt).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0];
  return (
    <Shell
      user={user}
      store={store}
      demo={isDemoMode()}
      embeddedDb={isEmbeddedDemoDb()}
      counts={{ awbCheck }}
      status={{
        sourcesOk: external.length - problems.length,
        sourcesTotal: external.length,
        problems,
        lastSync: last ? formatInZone(last, "Asia/Dubai", { withDate: false }) : null,
        version: appVersion(),
      }}
    >
      {children}
    </Shell>
  );
}
