import { isIP } from "node:net";
import { SSH_ROUTE_PREFIX, type SqlTarget, isBastionRoute } from "../../transport.js";

/**
 * **The route: what the person typed to reach the database, and this Source's `account`**.
 *
 * `<host>:<port>/<database>` — the host lower-cased and one trailing dot stripped, an IPv6 literal in
 * brackets, the database verbatim (names are case-sensitive). Tunnelled, the bastion goes in front as
 * `ssh://<ssh-host>:<ssh-port>/…`: behind a bastion the database host is often `localhost`, and the
 * prefix keeps the two shapes apart, since no direct route can start with it (a host holds no `/`,
 * §17 C20). The role, the TLS mode and the CA are not part of it; neither is `system_identifier`,
 * which moves under routine in-place upgrades.
 *
 * It is read from `SqlTransport.target()` — the document's non-secret half — never from the server.
 */

export function routeOf(target: SqlTarget): string {
  const database = `${hostPart(target.host)}:${target.port}/${target.database}`;
  return target.ssh === null ? database : `${SSH_ROUTE_PREFIX}${hostPart(target.ssh.host)}:${target.ssh.port}/${database}`;
}

/**
 * **A route taken apart again**: the database, and the host a person would name it by — the SSH host
 * when tunnelled, since behind a bastion the database host is usually `localhost`. The inverse of
 * {@link routeOf}, kept beside it: a host holds no `/`, so the first `/` after the host ends
 * `<host>:<port>`, and the database is everything after it.
 */
export function routeHostAndDatabase(route: string): { readonly host: string; readonly database: string } {
  const tunnelled = isBastionRoute(route);
  const rest = tunnelled ? route.slice(SSH_ROUTE_PREFIX.length) : route;
  const firstSlash = rest.indexOf("/");
  const first = rest.slice(0, firstSlash);
  const direct = tunnelled ? rest.slice(firstSlash + 1) : rest;
  return { host: first.slice(0, first.lastIndexOf(":")), database: direct.slice(direct.indexOf("/") + 1) };
}

/** The Connection's name, `<database> @ <host>[ via <ssh-host>]` (§7). The person may rename it. */
export function accountNameOf(target: SqlTarget): string {
  const name = `${target.database} @ ${normalisedHost(target.host)}`;
  return target.ssh === null ? name : `${name} via ${normalisedHost(target.ssh.host)}`;
}

function normalisedHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

/** A host as the route spells it: lower-cased, one trailing dot stripped, an IPv6 literal in brackets. */
export function hostPart(host: string): string {
  const normalised = normalisedHost(host);
  return isIP(normalised) === 6 ? `[${normalised}]` : normalised;
}
