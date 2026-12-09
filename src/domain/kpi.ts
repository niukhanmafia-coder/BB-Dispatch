/**
 * Weekly logistics KPIs.
 * On-time handover rate = lines handed over by their deadline / eligible lines due in the
 * period. Coverage and missing proof are reported separately, never folded into the rate.
 */
export interface KpiLine {
  dueBy: Date | null;
  handedOverAt: Date | null;
  booked: boolean;
  sourceCoverageOk: boolean;
  isPreorderUnreleased: boolean;
}

export interface OnTimeKpi {
  denominator: number;
  onTime: number;
  late: number;
  openOverdue: number;
  missingProof: number;
  coverageGaps: number;
  rate: number | null;
}

export function onTimeKpi(lines: KpiLine[], from: Date, to: Date, now: Date): OnTimeKpi {
  const due = lines.filter((l) => !l.isPreorderUnreleased && l.dueBy && l.dueBy >= from && l.dueBy < to && l.dueBy <= now);
  let onTime = 0;
  let late = 0;
  let openOverdue = 0;
  let missingProof = 0;
  let coverageGaps = 0;
  for (const l of due) {
    if (!l.sourceCoverageOk) coverageGaps++;
    if (l.handedOverAt && l.handedOverAt <= l.dueBy!) onTime++;
    else if (l.handedOverAt) late++;
    else {
      openOverdue++;
      if (l.booked) missingProof++;
    }
  }
  return { denominator: due.length, onTime, late, openOverdue, missingProof, coverageGaps, rate: due.length ? onTime / due.length : null };
}
