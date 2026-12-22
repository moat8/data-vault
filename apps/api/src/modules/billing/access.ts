export type ProGroundKind = "manual" | "subscription" | "renewal_grace";
export interface ProFact {
  readonly kind: ProGroundKind;
  readonly startsAt: Date;
  readonly endsAt: Date | null;
}

/** Half-open UTC terms; only explicit manual issuance may be indefinite. */
export function calculatePlan(facts: readonly ProFact[], connectionUsage: number, now: Date) {
  const valid = facts.filter((fact) => fact.startsAt <= now && (fact.endsAt === null ? fact.kind === "manual" : fact.endsAt > now));
  const boundaries = facts.flatMap((fact) => [fact.startsAt, ...(fact.endsAt === null ? [] : [fact.endsAt])]).filter((date) => date > now);
  const ends = valid.flatMap((fact) => fact.endsAt === null ? [] : [fact.endsAt.getTime()]);
  const pro = valid.length > 0;
  return {
    plan: pro ? "pro" as const : "free" as const,
    connection_limit: pro ? null : 3,
    connection_usage: connectionUsage,
    over_limit: !pro && connectionUsage > 3,
    effective_until: !pro || valid.some((fact) => fact.endsAt === null) ? null : new Date(Math.max(...ends)).toISOString(),
    next_change_at: boundaries.length > 0 ? new Date(Math.min(...boundaries.map((date) => date.getTime()))).toISOString() : null,
    server_time: now.toISOString(),
  };
}
