import { CircleCheck, CircleX, Inbox, MapPin, PauseCircle, Tag, TriangleAlert, Truck, type LucideIcon } from "lucide-react";
import { STAGE_META, type OrderStage, type StageIcon, type StageTone } from "@/domain/order-stage";
import { Badge, cx } from "@/components/ui";

export const STAGE_ICONS: Record<StageIcon, LucideIcon> = { Inbox, Tag, Truck, MapPin, CircleCheck, PauseCircle, TriangleAlert, CircleX };

/** Solid dot colour per stage tone (tiles, legend, trend bars). */
export const TONE_DOT: Record<StageTone, string> = {
  amber: "bg-amber-500",
  violet: "bg-[#a259f0]",
  blue: "bg-[#3451d1]",
  teal: "bg-[#14897d]",
  green: "bg-emerald-600",
  neutral: "bg-zinc-400",
  red: "bg-red-600",
  dark: "bg-ink",
};
/** Soft background + text per stage tone (tile icon chip). */
export const TONE_SOFT: Record<StageTone, string> = {
  amber: "bg-[#fdf3dc] text-[#8a5300]",
  violet: "bg-accent-soft text-accent-dark",
  blue: "bg-[#eef1fd] text-[#2a41ad]",
  teal: "bg-[#e2f4f1] text-[#0f625a]",
  green: "bg-[#e6f6ec] text-[#17663a]",
  neutral: "bg-chip text-ink-3",
  red: "bg-[#fdecec] text-[#a1231f]",
  dark: "bg-ink text-white",
};

export function StageIconFor({ stage, className }: { stage: OrderStage; className?: string }) {
  const Icon = STAGE_ICONS[STAGE_META[stage].icon];
  return <Icon aria-hidden="true" strokeWidth={2} className={cx("size-3.5 shrink-0", className)} />;
}

/** Stage chip: colour + icon + words (never colour alone). */
export function StageBadge({ stage, long = false }: { stage: OrderStage; long?: boolean }) {
  const m = STAGE_META[stage];
  return (
    <Badge tone={m.tone} title={m.explain}>
      <StageIconFor stage={stage} />
      {long ? m.label : m.short}
    </Badge>
  );
}
