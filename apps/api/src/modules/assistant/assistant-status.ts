import type { DashboardConnection } from "../dashboard/dashboard-connections.service.js";
import type { DashboardDevice } from "../dashboard/dashboard-devices.service.js";

/** What a Source line is built from — the role's column-scoped read, or a Dashboard card. */
export type StatusConnection = Pick<DashboardConnection, "id" | "sourceName" | "state" | "lastReadAt" | "lastReadFailedAt">;
/** What a Device line is built from. */
export type StatusDevice = Pick<DashboardDevice, "name" | "sources" | "lastSeenAt" | "revokedAt">;

/**
 * **What the help assistant may know about a Vault**.
 *
 * The internal role answers this and nothing else. Built from the two Dashboard screens, then cut
 * down to what telling a person "the second Gmail needs a reconnect" takes: per Source a label, a
 * state and three facts; per Device a name, what it receives and two times.
 *
 * Left behind on purpose: `accountLabel` (a mailbox address is Google user data under Limited Use),
 * every id, the Device's IP, client and platform, file counts. The assistant sends what it gets to a
 * model provider, so what is not here cannot leave.
 */

export interface AssistantSource {
  readonly label: string;
  readonly state: DashboardConnection["state"];
  readonly lastReadAt: string | null;
  readonly lastReadFailedAt: string | null;
}

export interface AssistantDevice {
  readonly name: string;
  readonly receives: "all" | readonly string[];
  readonly lastSeenAt: string | null;
  readonly revokedAt: string | null;
}

export interface AssistantStatus {
  readonly sources: readonly AssistantSource[];
  readonly devices: readonly AssistantDevice[];
}

const MAX_NAME = 64;
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/**
 * One short line. A Device's name is the person's own text and lands in a model's context, where a
 * line break could pose as a line of the summary; a Source's name comes from the plugin registry and
 * goes through the same door so there is one rule.
 */
function oneLine(text: string): string {
  const flat = text.replace(UNPRINTABLE, " ").replace(/\s+/g, " ").trim();
  return Array.from(flat).slice(0, MAX_NAME).join("");
}

/**
 * `connections` in the Sources screen's order (`ConnectionsRepository.list`: created, then id), so
 * "Gmail 2" here is the second Gmail on that screen.
 */
export function assistantStatus(
  connections: readonly StatusConnection[],
  devices: readonly StatusDevice[],
): AssistantStatus {
  const names = connections.map((connection) => oneLine(connection.sourceName));
  const totals = new Map<string, number>();
  for (const name of names) totals.set(name, (totals.get(name) ?? 0) + 1);

  const seen = new Map<string, number>();
  const labels = new Map<string, string>();
  const sources = connections.map((connection, index) => {
    const name = names[index] ?? "";
    const ordinal = (seen.get(name) ?? 0) + 1;
    seen.set(name, ordinal);
    const label = (totals.get(name) ?? 0) > 1 ? `${name} ${ordinal}` : name;
    labels.set(connection.id, label);
    return {
      label,
      state: connection.state,
      lastReadAt: connection.lastReadAt,
      lastReadFailedAt: connection.lastReadFailedAt,
    };
  });

  return {
    sources,
    devices: devices.map((device) => ({
      name: oneLine(device.name),
      receives: receives(device.sources, labels),
      lastSeenAt: device.lastSeenAt,
      revokedAt: device.revokedAt,
    })),
  };
}

/** A Connection the scope names but the screen no longer shows (disconnected) is simply not named. */
function receives(scope: StatusDevice["sources"], labels: ReadonlyMap<string, string>): "all" | readonly string[] {
  if (scope === "all") return "all";
  return scope.flatMap((id) => {
    const label = labels.get(id);
    return label === undefined ? [] : [label];
  });
}
