/**
 * **The client, from either place a token request may carry it**  — the
 * form body (every Source built so far) or an `Authorization: Basic base64(id:secret)` header
 * (`tokenEndpointClientAuth: "basic"`). Shared by `fake-source-provider.ts` and `fake-doorkeeper.ts`,
 * which both judge a token request the same way rather than keeping two copies of this rule.
 *
 * `undefined` for **both present and neither present**: a real token endpoint has one way to be
 * asked, and a request that names the client twice or not at all is not a client either fake
 * recognises.
 */
export function clientFrom(
  authorizationHeader: string | undefined,
  form: Record<string, string>,
): { readonly clientId: string; readonly clientSecret: string } | undefined {
  const encoded = /^Basic\s+(.+)$/i.exec(authorizationHeader ?? "")?.[1];
  const decoded = encoded === undefined ? undefined : Buffer.from(encoded, "base64").toString("utf8");
  const separator = decoded?.indexOf(":") ?? -1;
  const fromHeaderPresent = decoded !== undefined && separator >= 0;
  const fromFormPresent = form.client_id !== undefined && form.client_secret !== undefined;

  if (fromHeaderPresent === fromFormPresent) return undefined; // both, or neither
  return fromHeaderPresent
    ? { clientId: decoded!.slice(0, separator), clientSecret: decoded!.slice(separator + 1) }
    : { clientId: form.client_id!, clientSecret: form.client_secret! };
}
