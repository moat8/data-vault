import { createPrivateKey, createPublicKey, hash, sign, verify } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import {
  createOutboundAddressGuard,
  DEFAULT_OUTBOUND_DNS_SERVERS,
  parseCidr,
} from "../net/outbound-address-guard.js";

/**
 * The one Zod schema for the process environment. Nothing else in
 * this codebase reads `process.env` — everything else gets a typed `AppConfig` through
 * `ConfigService`.
 */

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

const DEFAULT_API_PORT = 3000;
const DEFAULT_ADMIN_PORT = 3001;
const DEFAULT_ASSISTANT_API_PORT = 3002;

function isSingleOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.pathname === "/" && url.search === "" && url.hash === "";
  } catch {
    return false;
  }
}

const issuerJwksSchema = z.object({
  keys: z.array(z.object({
    kty: z.literal("OKP"),
    crv: z.literal("Ed25519"),
    x: z.string().min(1),
    d: z.string().min(1),
    alg: z.literal("EdDSA").optional(),
    use: z.literal("sig").optional(),
    kid: z.string().min(1).optional(),
    key_ops: z.array(z.string().min(1)).refine(ops => ops.includes("sign")).optional(),
    x5c: z.array(z.string().min(1)).min(1).optional(),
  })).min(1),
});

function isUsableIssuerJwks(value: string): boolean {
  try {
    const { keys } = issuerJwksSchema.parse(JSON.parse(value));
    const kids = new Set<string>();
    const probe = Buffer.from("moat8:oauth-config-validation");
    return keys.every(key => {
      const kid = key.kid ?? hash("sha256", JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x }), "base64url");
      if (kids.has(kid)) return false;
      kids.add(kid);
      const privateKey = createPrivateKey({ key, format: "jwk" });
      const publicKey = createPublicKey({ key: { kty: key.kty, crv: key.crv, x: key.x }, format: "jwk" });
      // Verify against the supplied public key: importing a private seed alone does not check x.
      return verify(null, probe, publicKey, sign(null, probe, privateKey));
    });
  } catch {
    return false;
  }
}

const rawEnvSchema = z.object({
  SOURCE_OPERATIONS_JOURNAL_KEY: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  // : only "development" relaxes the required-config and
  // cookie invariants below. There is no third "test" value — automated tests that need a
  // real Nest context set NODE_ENV=development explicitly, same as a local dev boot.
  NODE_ENV: z.enum(["development", "production"]).default("development"),

  BILLING_ENABLED: z.enum(["true", "false"]).default("false"),
  BILLING_ENVIRONMENT: z.enum(["off", "sandbox", "live"]).default("off"),
  BILLING_PURCHASES_ENABLED: z.enum(["true", "false"]).default("false"),
  BILLING_ENFORCEMENT_ENABLED: z.enum(["true", "false"]).default("false"),
  SLACK_ARCHIVE_DAYS: z.coerce.number().int().min(30).max(Number.MAX_SAFE_INTEGER).default(365),
  PADDLE_API_KEY: z.string().min(1).optional(),
  PADDLE_CLIENT_TOKEN: z.string().min(1).optional(),
  PADDLE_WEBHOOK_SECRET: z.string().min(1).optional(),
  PADDLE_PRODUCT_ID: z.string().regex(/^pro_[a-z0-9]{26}$/).optional(),
  PADDLE_MONTHLY_PRICE_ID: z.string().regex(/^pri_[a-z0-9]{26}$/).optional(),
  PADDLE_YEARLY_PRICE_ID: z.string().regex(/^pri_[a-z0-9]{26}$/).optional(),
  PADDLE_CURRENCY: z.string().regex(/^[A-Z]{3}$/).default("USD"),
  PADDLE_PAYMENT_PAGE_URL: z.url().optional(),
  DATABASE_URL: z.string().min(1).optional(),
  // The queues' Redis. Required outside development for the same reason
  // `DATABASE_URL` is.
  REDIS_URL: z.string().min(1).optional(),
  SESSION_SECRET: z.string().min(32, "must be at least 32 characters").optional(),
  OAUTH_JWKS: z.string().refine(isUsableIssuerJwks, "must be a JSON JWKS of usable private Ed25519 signing keys").optional(),
  CREDENTIAL_ENCRYPTION_KEY: z.string().min(32, "must be at least 32 characters").optional(),
  // Signs the help assistant's ten-minute read grant
  // (`modules/identity/assistant-grant.ts`). Optional everywhere: unset, `GET /api/auth/session`
  // issues no grant and `main.assistant.ts` refuses to start. The assistant itself never holds it.
  ASSISTANT_GRANT_KEY: z.string().min(32, "must be at least 32 characters").optional(),
  GOOGLE_OIDC_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_OIDC_CLIENT_SECRET: z.string().min(1).optional(),

  // **The Source OAuth client — one client for all three Google Sources, and never the sign-in
  // client**.
  //
  // Singular on purpose. Drive, Gmail and Calendar are three Sources and one OAuth client, because the
  // two things a second client could have bought are both scoped to the Cloud *project* rather
  // than to the client: verification is granted per project's registered scope set, and
  // revocation — Google's own Key Point — *"removes all OAuth 2.0 scopes previously granted to a
  // project, invalidating any issued access or refresh tokens for all clients registered under
  // that project"*. Three clients in one project revoke each other exactly as one client would,
  // and three projects would mean three verifications. Rejected: `GOOGLE_DRIVE_*`,
  // `GOOGLE_GMAIL_*` … — six variables, three console objects, no isolation bought.
  //
  // The scope set is *not* configuration: each Source plugin declares its own, and the token
  // response's `scope` field is what the callback checks a Connection against.
  // May hold the same value as `GOOGLE_OIDC_CLIENT_ID`: one console object serving sign-in and
  // Sources alike is a supported configuration, in every environment. See `parseConfig`.
  GOOGLE_SOURCE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_SOURCE_CLIENT_SECRET: z.string().min(1).optional(),

  // **The Fathom Source's OAuth client**. **Optional in every
  // environment** — deliberately not in `REQUIRED_OUTSIDE_DEVELOPMENT`: production has no Fathom app
  // yet, and a required pair would stop the deploy. Without it the catalog lists Fathom as
  // `not_configured`, never hidden. **One without the other refuses boot** (the pair rule in
  // `parseConfig`). One Fathom app per environment; its redirect URI is the shared
  // `${PUBLIC_ORIGIN}/api/oauth/callback`.
  FATHOM_SOURCE_CLIENT_ID: z.string().min(1).optional(),
  FATHOM_SOURCE_CLIENT_SECRET: z.string().min(1).optional(),

  // **The Jira Source's OAuth client**. Optional in every
  // environment and a pair, as Fathom's is; without it Jira is `not_configured`. With it, the Delivery
  // Buffer may keep content no longer than 24 hours (the rule in `parseConfig`). Redirect URI:
  // `${PUBLIC_ORIGIN}/api/oauth/callback`.
  JIRA_SOURCE_CLIENT_ID: z.string().min(1).optional(),
  JIRA_SOURCE_CLIENT_SECRET: z.string().min(1).optional(),
  MICROSOFT_SOURCE_CLIENT_ID: z.string().min(1).optional(),
  MICROSOFT_SOURCE_CLIENT_SECRET: z.string().min(1).optional(),

  // **The Confluence Source's OAuth client**: its own Atlassian app, never Jira's — one
  // grant per app and account, so a shared app would replace a person's Jira grant. Jira's terms
  // otherwise: optional, a pair, 24-hour Delivery Buffer. Redirect URI: `${PUBLIC_ORIGIN}/api/oauth/callback`.
  CONFLUENCE_SOURCE_CLIENT_ID: z.string().min(1).optional(),
  CONFLUENCE_SOURCE_CLIENT_SECRET: z.string().min(1).optional(),

  // **The Notion Source's OAuth client**. Optional in every
  // environment and a pair; without it Notion is `not_configured`. Redirect URI:
  // `${PUBLIC_ORIGIN}/api/oauth/callback`.
  NOTION_SOURCE_CLIENT_ID: z.string().min(1).optional(),
  NOTION_SOURCE_CLIENT_SECRET: z.string().min(1).optional(),

  PUBLIC_ORIGIN: z.string().refine(isSingleOrigin, "must be a single origin, no path/query/hash").optional(),

  // Not in the spec's required-variable list; overridable escape hatches so a non-HTTPS local
  // boot can still set NODE_ENV=production against a real Postgres without tripping the cookie
  // invariant. Outside development the invariant below still wins over any override.
  SESSION_COOKIE_NAME: z.string().min(1).optional(),
  SESSION_COOKIE_SECURE: z.enum(["true", "false"]).optional(),

  REAUTH_WINDOW_MS: z.coerce.number().int().positive().optional(),

  // The Device API's client version floor. **Unset means no floor**, which is the
  // correct default for a server whose clients are mid-cutover: a floor set before the replacement
  // client exists would lock out every install there is. It is a deployment decision — "we have
  // shipped the new client, now stop serving the old one" — so it is configuration and not a
  // constant.
  DEVICE_MIN_CLIENT_VERSION: z
    .string()
    .regex(/^\d+(\.\d+){0,2}$/, "must be a dotted version like 1.2.3")
    .optional(),

  // **The desktop's own Releases repo, `owner/name`**.
  // `GET /api/download/mac` reads it to ask GitHub which Release is current; **unset means the route
  // answers this server's own `404`**, the same "never a redirect to nowhere" rule
  // `CLI_INSTALL_URL` follows one layer up, in the web router rather than here.
  DESKTOP_RELEASES_REPO: z.string().min(1).optional(),
  // Public source repository URL shown in the dashboard footer (AGPL-3.0 §13). Defaults to the
  // upstream repo; set to "off" or "" to hide.
  SOURCE_CODE_URL: z.string().optional(),

  // **Development only, and the boot refuses it anywhere else** [see the invariant below].
  //
  // The sign-in flow talks to Google at three fixed, hard-coded endpoints
  // (`modules/identity/google-oidc.endpoints.ts`); there is no production knob that can point
  // identity verification at another issuer, because "who signs our id_tokens" is not a thing an
  // environment variable should be able to answer. A local integration test *does* need a fake
  // issuer — a real Google sign-in cannot be performed offline — so this override exists and is
  // fenced to `NODE_ENV=development`.
  GOOGLE_OIDC_ISSUER_URL: z.string().refine(isSingleOrigin, "must be a single origin, no path/query/hash").optional(),

  // **The Fixture Source's registration, and the boot refuses the variable anywhere else**.
  //
  // The Fixture *ships in the production image* on purpose: a Source registered only under `test/`
  // would give the registry one code path in tests and another in production, which is the seam
  // most likely to rot. What keeps it out of a real deploy is this flag — **off by default**, and
  // refused outside development the same way `GOOGLE_OIDC_ISSUER_URL` is, for the same reason: an
  // environment carrying it is misconfigured in a way that would otherwise be invisible until
  // somebody wondered why a Vault had a Connection to a Source with no provider behind it.
  //
  // Refused by *presence* rather than by value. `FIXTURE_SOURCE_ENABLED=false` in production is
  // harmless and pointless, and a variable that is tolerated when false is a variable one deploy
  // script away from being true.
  SOURCE_OPERATIONS_ENABLED: z.enum(["true", "false"]).optional(),
  FIXTURE_SOURCE_ENABLED: z.enum(["true", "false"]).optional(),

  // ── The outbound address guard  ──
  //
  // **CIDRs the guard admits in addition to its rule — development and tests only, and the boot
  // refuses the variable anywhere else, by presence**, as `FIXTURE_SOURCE_ENABLED` is. There is no
  // off switch for the guard: unset, nothing is exempt, in every environment. Addresses only, never
  // names, so an entry is judged by the same code path as everything else. Set by the integration
  // project and by a developer whose database is on loopback or in compose — who then types its
  // *address*, because names resolve on public DNS and the name rule has no exemption.
  OUTBOUND_GUARD_ALLOW: z.string().optional(),
  // **The resolvers customer host names are looked up on** — comma-separated IP addresses, never
  // names; default `1.1.1.1,8.8.8.8`. Each must pass the guard's own `judge` (with the allowlist
  // above applied): a private resolver such as Docker's `127.0.0.11` would answer our own service
  // names and bring back the leak public resolution closed (§17 C28).
  OUTBOUND_DNS_SERVERS: z.string().optional(),
  // **The Vendored Extractor's registration, and the two things a vendored read needs to exist**.
  //
  // This flag registers `linear`, and `linear` alone: it is not promoted, so the
  // flag is refused by *presence* outside development, for the Fixture's reason — a flag that is
  // tolerated when false is a flag one deploy script away from being true. `notion`
  // is vendored too and will register unconditionally; no flag will be its own (`jira` is native now).
  //
  // ⚠ **The flag gates registration, not the catalog's answer.** A registered Source whose OAuth
  // client is not configured is marked `available: false` and never hidden, so
  // promoting `linear` is configuration rather than a rewrite.
  VENDORED_SOURCES_ENABLED: z.enum(["true", "false"]).optional(),
  // The fork's `backend/` directory — the one holding the `airweave` package. Accepted in every
  // environment: the runtime image carries the fork at `/opt/airweave/backend` and names it here; a laptop names its `vendor/airweave/backend` submodule. Resolved
  // here and passed on the spawn, because `load-config.ts` is the one place in `apps/api` that reads
  // the environment and a worker's whole environment is *built* rather than inherited
  // [`vendored/worker-channel.ts`, `vendored/fork-environment.ts`].
  AIRWEAVE_BACKEND_DIR: z.string().min(1).optional(),
  // The interpreter, when it is not the fork's own `<backend>/.venv/bin/python`. Accepted in every
  // environment: the runtime image installs the dependencies into one virtual environment of its
  // own, so the image names it here rather than making the checkout carry a `.venv` [`Dockerfile`].
  AIRWEAVE_WORKER_PYTHON: z.string().min(1).optional(),
  CONVERTER_SOCKET_PATH: z.string().min(1).default("/run/moat8-converter/converter.sock"),
  CONVERTER_OCR_SOCKET_PATH: z.string().min(1).optional(),

  // **The off switch**. A comma-separated list of experimental Source
  // types to keep switched off across a restart. Accepted in every environment — unlike
  // `OUTBOUND_GUARD_ALLOW`, this is a lever an operator reaches for in production. Split and trimmed
  // the same way; a stray comma yields an empty entry, refused right here. *Which* names are valid
  // experimental Sources is `SourceCatalog`'s question, not this schema's — it is the one file
  // importing `EXPERIMENTAL_SOURCES` — so an unknown or non-experimental name refuses boot there
  // instead [`source-catalog.ts`], the same division `VendoredWorkerCheck` already draws with the
  // registry rather than a second list here.
  EXPERIMENTAL_SOURCES_OFF: z.string().optional(),

  // **Whether Shopify is registered**. Off unless `true`, and accepted in every
  // environment. so a release `dev` → `main` does not
  // carry the Source into the production catalog by itself.
  SHOPIFY_SOURCE_ENABLED: z.enum(["true", "false"]).optional(),
  // **Whether IBKR is registered**. Off unless `true`, as Shopify's: the dev contour turns it
  // on, production keeps it off until a live pass with a real account has run.
  IBKR_SOURCE_ENABLED: z.enum(["true", "false"]).optional(),

  // The Delivery Buffer's bucket. Four variables and not a single URL, because
  // a URL carrying a secret is a URL that ends up in a log line; the redaction layer would then
  // have to know about a shape it cannot parse [`platform/http/log-redaction.ts`].
  OBJECT_STORAGE_ENDPOINT: z
    .string()
    .refine(isSingleOrigin, "must be a single origin, no path/query/hash")
    .optional(),
  OBJECT_STORAGE_BUCKET: z.string().min(1).optional(),
  OBJECT_STORAGE_REGION: z.string().min(1).optional(),
  OBJECT_STORAGE_ACCESS_KEY_ID: z.string().min(1).optional(),
  OBJECT_STORAGE_SECRET_ACCESS_KEY: z.string().min(1).optional(),

  // **The retention window: one number per deploy, validated at startup**.
  // Deliberately *not* a property of a Source — `enumeration.fullEvery` is a fact about somebody
  // else's API, this is a fact about our delivery, and a Device syncs a Vault rather than a Source,
  // so per-Source windows would expire part of a person's folder before the rest.
  //
  // The bounds are the honest ones: under an hour the Buffer cannot serve a first sync, and past a
  // month "the Buffer is a buffer, not a store" stops being true in any sense.
  DELIVERY_BUFFER_RETENTION_MS: z.coerce.number().int().positive().optional(),

  // **The interval the server names, and the only lever we have over a self-updating fleet**. It goes on the wire in every pulse response precisely so that slowing
  // every Device down under load costs a deploy rather than a client release — a fleet that
  // updates on its own schedule cannot be reached any other way.
  //
  // 45 matches the client's own `DEFAULT_PULSE_INTERVAL_SECONDS`, so an unconfigured server names
  // the number the Device would have used anyway. The bounds are the client's own clamp
  // (`moat8-v1.ts`: 5 s – 3600 s): a value outside them would be silently rewritten by every
  // Device, which is worse than being refused here.
  PULSE_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(3600).optional(),

  // ── The redeem rate limit  ──────────────────────────────────────────
  //
  // A Setup code carries ~58.9 bits, under the criterion's 64-bit line, so the number of guesses is
  // the control. Both numbers are here rather than in `rate-limit.operations.ts` because tightening
  // a ceiling while an attack is in progress must not need a release.

  // **Refused redemptions per minute, for the whole deploy.** The one that is always on, and the
  // one with no key an attacker can choose. It counts *failures*, so ordinary enrollment never
  // spends it — see `platform/http/rate-limit.interceptor.ts` for why that matters and for the cost
  // it does have. 600 a minute is three orders of magnitude above any organic level and is still
  // nothing against a 58.9-bit keyspace; the floor of 1 is here because a ceiling of 0 would refuse
  // enrollment outright, which is a configuration mistake and not a policy.
  REDEEM_FAILURES_PER_MINUTE: z.coerce.number().int().min(1).max(1_000_000).optional(),

  // **Attempts per minute per calling address**, off when unset. The address is the caller's, not
  // the router's, since `main.api.ts` trusts the private hops.
  REDEEM_PER_CALLER_PER_MINUTE: z.coerce.number().int().min(1).max(1_000_000).optional(),

  // ── The database probe's limit  ──────────────────────────
  //
  // Each probe dials an address a person typed. The outbound address guard stops it being an oracle
  // for our own network; this stops it being a free port scanner of the internet run from our
  // address. Probes per Account per window, on the two database routes together; 30 per 10 minutes
  // by default — far above a person correcting typos, far below a scan. Here rather than in code for
  // the redeem limit's reason: tightening it during an incident must not need a release.
  DATABASE_PROBES_PER_WINDOW: z.coerce.number().int().min(1).max(1_000_000).optional(),
  DATABASE_PROBE_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86_400).optional(),

  // ── Sign-in by email  ─────────────────────────
  //
  // ⚠ **None of these is in `REQUIRED_OUTSIDE_DEVELOPMENT`, and that is the decision rather than an
  // oversight**. Adding them there would mean the next `main` deploy refuses to boot until
  // somebody puts a relay in its environment — a production outage bought to enforce a feature that
  // production has not been asked for yet. What a missing relay costs instead is stated where it is
  // felt: `POST /api/auth/email/request` answers `503 email_sign_in_unavailable` outside development, and Google sign-in is untouched either way.
  //
  // The relay is Google Workspace's — `smtp-relay.gmail.com:587`, STARTTLS, authorised by the
  // sending IP rather than by credentials on the dev contour  — which is why user and password
  // are optional, and a pair or nothing [`parseConfig`]. A customer's server names its own relay —
  // STARTTLS, or implicit TLS on 465 — and without Google it is the only way in [`MOAT8_SIGN_IN`].
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  // Development-only: talk to the relay **without STARTTLS**. The mailer otherwise demands the
  // upgrade and refuses a relay that does not offer it [`email-sign-in.mailer.ts`], which is right
  // for `smtp-relay.gmail.com` and wrong for the Mailpit container in `docker-compose.local.yml`,
  // which speaks plain SMTP on 1025 and exists so a person can *see* the message. Refused outside
  // development by presence, the way `FIXTURE_SOURCE_ENABLED` is: a deploy that carries this
  // variable at all is one line away from mailing sign-in links in the clear.
  SMTP_PLAINTEXT: z.enum(["true", "false"]).optional(),
  // The envelope sender. A display name plus an address, as a mail header — not an origin, and not
  // validated as one.
  MAIL_FROM: z.string().min(1).optional(),
  // Written by the on-prem installer and nothing else.
  // `email` is a customer's server without Google: the four Google keys stop being required and
  // `SMTP_HOST` is required in their place [`parseConfig`]. Unset — production, dev — or `google`,
  // the Google keys are required as they always were.
  MOAT8_SIGN_IN: z.enum(["google", "email"]).optional(),

  // Namespaces every BullMQ key. One knob, so two deploys (or two test files) can
  // share a Redis without either one's `refresh` job id colliding with the other's — the job id is
  // the Vault id, and Vault ids are unique per database, not per Redis.
  QUEUE_PREFIX: z.string().min(1).max(64).optional(),

  // min(0): port 0 means "OS, pick a free one" — Node's own `listen()` convention, used by
  // this ticket's own tests so parallel test files never collide on a fixed port.
  API_PORT: z.coerce.number().int().min(0).max(65535).optional(),

  // **Which interface the api accepts on.** Unset in every deployment — a server in a container
  // must accept on all of them — and set to `127.0.0.1` by the integration harness, which is the
  // only caller there will ever be [`test/support/ephemeral-server.ts`, which argues it]. The short
  // version: with `API_PORT=0`, a wildcard bind and a loopback bind can be handed the *same* port
  // in two different processes, and the loopback one silently wins every request; the harness's
  // fake OAuth issuers bind loopback, so the api had to as well or it could be shadowed by one.
  API_HOST: z.string().min(1).max(255).optional(),
  ADMIN_PORT: z.coerce.number().int().min(0).max(65535).optional(),
  // The assistant's internal role [`main.assistant.ts`], on its own network, never in the ingress.
  ASSISTANT_API_PORT: z.coerce.number().int().min(0).max(65535).optional(),

  // Process metrics listener [platform/metrics]. Absent = the feature does not exist in this
  // process. `z.coerce` alone would turn an empty `METRICS_PORT=` line into port 0 — a random
  // listener on a contour that meant "off" — so blank is folded into absent first.
  METRICS_PORT: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(0).max(65535).optional(),
  ),
  METRICS_HOST: z.string().min(1).max(255).optional(),

  // Product analytics, sent from this process only. Optional in every environment:
  // without the key the sender exists and does nothing. Prod and dev are separate PostHog projects,
  // so the key alone says which; no event names its environment.
  POSTHOG_KEY: z.string().min(1).optional(),
  POSTHOG_HOST: z.string().url().optional(),

  // Lifecycle email through Loops. Optional in every
  // environment: without the key a new Account sends nothing to Loops, and sign-in is the same.
  LOOPS_API_KEY: z.string().min(1).optional(),
  // The service notices, each a Loops transactional template named by the ID Loops gave
  // it. Optional one by one: a notice whose ID is unset is not sent, and the log says so.
  LOOPS_TX_WELCOME: z.string().min(1).optional(),
  LOOPS_TX_RECONNECT: z.string().min(1).optional(),
  LOOPS_TX_UPDATES_STOPPED: z.string().min(1).optional(),
  LOOPS_TX_UPDATES_STOPPED_REMINDER: z.string().min(1).optional(),
  LOOPS_TX_PRO_ACTIVE: z.string().min(1).optional(),
});

/**
 * Every name the schema recognises, for a test that wants a hermetic `process.env`: `ConfigService`
 * reads the whole environment, so a boot test that cleared only the keys it sets would still be at
 * the mercy of whatever the shell inherited.
 */
export const RAW_ENV_KEYS: readonly string[] = Object.keys(rawEnvSchema.shape);

const REQUIRED_OUTSIDE_DEVELOPMENT = [
  "DATABASE_URL",
  // [L3] Without it the worker consumes nothing and the pulse enqueues nothing — a server that
  // answers every request and never reads a Source.
  "REDIS_URL",
  "SESSION_SECRET",
  "CREDENTIAL_ENCRYPTION_KEY",
  // The four Google keys, unless the on-prem installer said `MOAT8_SIGN_IN=email` — then `SMTP_HOST`
  // instead, and each Google pair a pair or nothing [`parseConfig`, `GOOGLE_CLIENT_PAIRS`].
  "GOOGLE_OIDC_CLIENT_ID",
  "GOOGLE_OIDC_CLIENT_SECRET",
  // Required for the same reason `CREDENTIAL_ENCRYPTION_KEY` already is, and before the first
  // Google Source exists: a deploy without it serves a catalog whose Google entries cannot be
  // connected, and the failure would surface at the first person clicking *Connect Drive*
  // rather than at boot.
  "GOOGLE_SOURCE_CLIENT_ID",
  "GOOGLE_SOURCE_CLIENT_SECRET",
  // The one origin the frontend shares with this API. A deploy missing it is a deploy whose same-origin guarantee is *unstated*: the
  // CSRF `Origin` check resolves against it and denies everything without it
  // [`platform/http/csrf.ts`], and every post-sign-in redirect is built from it.
  // that is a startup invariant rather than a runtime check — an unset value would otherwise show
  // up as "sign-in stopped working", one request at a time, instead of as a boot that refused.
  "PUBLIC_ORIGIN",
  // A deploy with no bucket has a Delivery Buffer that cannot deliver, and the failure would
  // otherwise surface at the first download rather than at boot.
  "OBJECT_STORAGE_ENDPOINT",
  "OBJECT_STORAGE_BUCKET",
  "OBJECT_STORAGE_ACCESS_KEY_ID",
  "OBJECT_STORAGE_SECRET_ACCESS_KEY",
] as const;

type RequiredKey = keyof z.infer<typeof rawEnvSchema>;

/**
 * **What the help assistant's internal role needs, and nothing else**. The role answers two reads from Postgres under its own read-only
 * login, so it boots on that login and the grant key; it is never handed the session secret, the
 * credential key, a provider secret or the bucket — `main.assistant.ts` parses with this list, and
 * its compose service names only these variables.
 */
export const ASSISTANT_ROLE_REQUIRED: readonly RequiredKey[] = ["DATABASE_URL", "ASSISTANT_GRANT_KEY"];

/** Where the dashboard footer points for the source code (AGPL-3.0 §13) unless `SOURCE_CODE_URL` says otherwise. */
const DEFAULT_SOURCE_CODE_URL = "https://github.com/moat8/data-vault";

function parseSourceCodeUrl(raw: string | undefined, errors: string[]): string | null {
  if (raw === undefined) return DEFAULT_SOURCE_CODE_URL;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "off") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.href;
  } catch {
    // Not a URL: reported below.
  }
  errors.push("SOURCE_CODE_URL must be an http:// or https:// URL (or empty / 'off' to hide)");
  return null;
}

/** PostHog's EU cloud ingestion host. */
const DEFAULT_POSTHOG_HOST = "https://eu.i.posthog.com";

/** `us-east-1` is what every S3-compatible store accepts when the region is not meaningful. */
const DEFAULT_OBJECT_STORAGE_REGION = "us-east-1";

/**
 * [D7] Google Workspace's relay speaks STARTTLS here. Implicit TLS on 465 is a different protocol,
 * spoken when the port says so [`email-sign-in.mailer.ts`, `smtpTransportOptions`].
 */
const DEFAULT_SMTP_PORT = 587;

/** [D6] Who the one message is from, when the environment does not say. */
const DEFAULT_MAIL_FROM = "Moat8 <no-reply@localhost>";

/** The client's `DEFAULT_PULSE_INTERVAL_SECONDS`, restated by the server that names it. */
const DEFAULT_PULSE_INTERVAL_SECONDS = 45;

/** BullMQ's own default is `bull`; ours says whose keys these are. */
const DEFAULT_QUEUE_PREFIX = "moat8";

/**
 * **Refused redemptions a minute, deploy-wide**. Not a round number for its own sake:
 * it is far above anything a person's enrollment can produce (a Setup code is minted by hand and
 * redeemed once), and far below the number of guesses that would move the arithmetic on a
 * 58.9-bit secret — 600 a minute is 5.3 × 10⁸ years of guessing per live code.
 */
const DEFAULT_REDEEM_FAILURES_PER_MINUTE = 600;

/** The database probe's default window: 30 probes per Account per 10 minutes. */
const DEFAULT_DATABASE_PROBES_PER_WINDOW = 30;
const DEFAULT_DATABASE_PROBE_WINDOW_SECONDS = 600;

export type RawEnv = Record<string, string | undefined>;

/** What bounds the database probe: a fixed window per Account. */
export interface DatabaseProbeLimitConfig {
  readonly limit: number;
  readonly windowMs: number;
}

export interface SessionCookieConfig {
  readonly name: string;
  readonly secure: boolean;
}

/**
 * The two windows of `POST /api/device/redeem`. Minute windows both; the criterion is
 * written per hour and `platform/http/rate-limit.interceptor.ts` holds the one place that says so.
 */
export interface RedeemRateLimitConfig {
  /** Refused redemptions per minute across the whole deploy. Always in force. */
  readonly failuresPerMinute: number;
  /** Attempts per minute per calling address, or `undefined` — off. */
  readonly perCallerPerMinute: number | undefined;
}

/**
 * The relay, or `undefined` when this process was given none [D6]. All-or-nothing on `SMTP_HOST`:
 * a port with no host is not half a relay, it is a typo.
 */
export interface SmtpConfig {
  readonly host: string;
  readonly port: number;
  /** Both or neither — the dev relay authorises by IP and takes no `AUTH` at all [D7]. */
  readonly user: string | undefined;
  readonly password: string | undefined;
  readonly from: string;
  /** `true` only in development, and only when asked for: no STARTTLS, for a local Mailpit. */
  readonly plaintext: boolean;
}

/**
 * The service notices sent as Loops transactional templates, each configured by its
 * template ID (`LOOPS_TX_*`). Re-exported by `LoopsService`, the one thing that sends them.
 */
export type TransactionalKind = "welcome" | "reconnect" | "updatesStopped" | "updatesStoppedReminder" | "proActive";

/** Where analytics go, or `undefined` when this process was given no key. */
export interface PosthogConfig {
  readonly key: string;
  /** Origin only, no trailing slash — `https://eu.i.posthog.com`. */
  readonly host: string;
}

/** What `createOutboundAddressGuard` is built from. */
export interface OutboundGuardConfig {
  /** `OUTBOUND_GUARD_ALLOW`'s CIDRs; always empty outside development, by boot invariant. */
  readonly allow: readonly string[];
  /** Public resolvers only — each one passed the guard's `judge` at boot. */
  readonly dnsServers: readonly string[];
}

export interface ObjectStorageConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface AppConfig {
  readonly slackArchiveDays: number;
  readonly billingEnabled: boolean;
  readonly billingEnforcementEnabled: boolean;
  readonly billing: {
    readonly environment: "sandbox" | "live" | undefined;
    readonly purchasesEnabled: boolean;
    readonly apiKey: string | undefined;
    readonly clientToken: string | undefined;
    readonly webhookSecret: string | undefined;
    readonly productId: string | undefined;
    readonly monthlyPriceId: string | undefined;
    readonly yearlyPriceId: string | undefined;
    readonly currency: string;
    readonly paymentPageUrl: string | undefined;
  };
  readonly nodeEnv: "development" | "production";
  readonly isDevelopment: boolean;
  readonly databaseUrl: string | undefined;
  /**
   * The queues' Redis, or `undefined` when this process was not given one. Shaped like
   * `databaseUrl`: optional in the type, required outside development, and the thing that *uses*
   * it throws with a message naming the variable [`platform/queue/queue.module.ts`]. That is what
   * keeps `/health` free of infrastructure and lets `main.api.ts` boot with no Redis at all.
   */
  readonly redisUrl: string | undefined;
  readonly sessionSecret: string | undefined;
  readonly oauthJwks?: string;
  readonly credentialEncryptionKey: string | undefined;
  readonly assistantGrantKey: string | undefined;
  readonly googleOidcClientId: string | undefined;
  readonly googleOidcClientSecret: string | undefined;
  /**
   * **The Source OAuth client**, shared by all three Google Sources, and allowed to be the sign-in
   * client itself [see the note in `parseConfig`]. `undefined` when the boot was given none — a
   * development boot, or a customer's server with `MOAT8_SIGN_IN=email` — where the Google Sources
   * are listed `not_configured`, the same way the object store is absent rather than faked.
   */
  readonly googleSourceClientId: string | undefined;
  readonly googleSourceClientSecret: string | undefined;
  /**
   * **The Fathom Source's OAuth client** — both or neither, in every environment; `undefined` means
   * Fathom is listed as not configured.
   */
  readonly fathomSourceClientId: string | undefined;
  readonly fathomSourceClientSecret: string | undefined;
  /** **The Jira Source's OAuth client** — both or neither; `undefined` means not configured. */
  readonly jiraSourceClientId: string | undefined;
  readonly jiraSourceClientSecret: string | undefined;
  /** **The Confluence Source's OAuth client** — both or neither; `undefined` means not configured. */
  readonly confluenceSourceClientId: string | undefined;
  readonly confluenceSourceClientSecret: string | undefined;
  readonly microsoftSourceClientId: string | undefined;
  readonly microsoftSourceClientSecret: string | undefined;
  /** **The Notion Source's OAuth client** — both or neither; `undefined` means not configured. */
  readonly notionSourceClientId: string | undefined;
  readonly notionSourceClientSecret: string | undefined;
  /**
   * The origin the frontend and this API share.
   *
   * `| undefined` in the type and **required outside development** by the check above — the same
   * shape `databaseUrl` and `redisUrl` have, and for the same reason: a development boot may
   * legitimately not have one, and the readers that need it say so themselves
   * (`google-oidc.service.ts` names the variable; `assertRequestOrigin` resolves "cannot check" to
   * deny). Giving it a development default was rejected: the default would be a guess at which port
   * somebody's Vite dev server is on, and a wrong guess fails the `Origin` check in a way that reads
   * like a CSRF bug rather than like a missing variable.
   */
  readonly publicOrigin: string | undefined;
  readonly sessionCookie: SessionCookieConfig;
  /**
   * The short-lived cookie that carries `state` and `code_verifier` through the OIDC round trip. Derived from `sessionCookie` rather than
   * configured separately so the `__Host-` / `Secure` invariant below covers both cookies at once
   * and a writer never re-decides an attribute per write.
   */
  readonly signInCookie: SessionCookieConfig;
  /**
   * The double-submit CSRF cookie. Derived from `sessionCookie` for the same
   * reason `signInCookie` is: the `__Host-` / `Secure` invariant below then covers every cookie
   * this server sets, and a third environment variable cannot drift away from the prefix.
   *
   * `HttpOnly` is **not** part of this config, and that is not an omission — this is the one cookie
   * written without it, deliberately, so the SPA can read the value it has to echo back. The
   * attribute is a per-write argument to `serializeCookie`, and `csrf.ts` is the only caller that
   * passes `false`.
   */
  readonly csrfCookie: SessionCookieConfig;
  /**
   * The step-up link's browser cookie:
   * a nonce that binds an emailed link to the browser that asked for it. Derived for the trio's
   * reason — the `__Host-` invariant below names it and a variable cannot drift from the prefix.
   */
  readonly stepUpCookie: SessionCookieConfig;
  readonly reauthWindowMs: number | undefined;
  /**
   * The Delivery Buffer's bucket, or `undefined` when this process was not given one. Shaped the
   * way `databaseUrl` is: optional in the type, required outside development by the check above,
   * and the thing that *uses* it throws with a message naming the variable [`storage.module.ts`].
   * That keeps L0a's "`/health` answers 200 and touches no infrastructure" true for L3 too.
   */
  readonly objectStorage: ObjectStorageConfig | undefined;
  /**
   * The mail relay, or `undefined` [D6]. Shaped like `objectStorage` — optional in the type, and the
   * thing that needs it says what its absence means — except that this one is **not** required
   * outside development: see the block in `rawEnvSchema` for why that is the decision.
   */
  readonly smtp: SmtpConfig | undefined;
  /** The Buffer's retention window in milliseconds — one number per deploy. */
  readonly deliveryBufferRetentionMs: number;
  /**
   * **The pulse interval this server names**, in seconds. Two things read it: the
   * pulse response (`pulse_interval_seconds`) and warmth, which is "within 3× this number" — so
   * slowing the fleet down also widens the window before a Vault reads as cold, which is the
   * behaviour you want and is why they are one number rather than two.
   */
  readonly pulseIntervalSeconds: number;
  /** What bounds guesses at a Setup code. See `RedeemRateLimitConfig`. */
  readonly redeemRateLimit: RedeemRateLimitConfig;
  /** How many database probes one Account may run per window. */
  readonly databaseProbeLimit: DatabaseProbeLimitConfig;
  /** Namespaces every BullMQ key. */
  readonly queuePrefix: string;
  /** The Device API version floor; `undefined` means no floor is in force. */
  readonly minClientVersion: string | undefined;
  /**
   * The desktop's Releases repo, `owner/name` — `GET /api/download/mac`'s only configuration. `undefined` means the route answers this server's own
   * `404`, never a redirect built from nothing.
   */
  readonly desktopReleasesRepo: string | undefined;
  /** Public source code URL shown in the dashboard footer (AGPL-3.0 §13); `null` hides it. */
  readonly sourceCodeUrl: string | null;
  /** Development-only fake-issuer override; `undefined` everywhere else, by boot invariant. */
  readonly googleOidcIssuerUrl: string | undefined;
  /**
   * **Whether the Fixture Source is registered**. `false` everywhere but a development
   * boot that asked for it — the variable itself is refused outside development by the invariant
   * below, so this is `false` in production by construction rather than by default.
   */
  readonly sourceOperationsEnabled: boolean;
  readonly sourceOperationsJournalKey?: string;
  readonly fixtureSourceEnabled: boolean;
  /** **Whether Shopify is registered** — `SHOPIFY_SOURCE_ENABLED=true`; off by default. */
  readonly shopifySourceEnabled: boolean;
  /** **Whether IBKR is registered** — `IBKR_SOURCE_ENABLED=true`; off by default. */
  readonly ibkrSourceEnabled: boolean;
  /** The outbound address guard's allowlist and resolvers. */
  readonly outboundGuard: OutboundGuardConfig;
  /**
   * **Whether `linear` is registered**  — the one vendored
   * Source behind a flag. `false` everywhere but a development boot that asked for it, and the
   * variable itself is refused outside development. When it is `true`, `airweaveBackendDir` is
   * present — the boot invariant below holds the pair together, because a registered vendored Source
   * with nowhere to find the fork is a Source whose every read fails.
   */
  readonly vendoredSourcesEnabled: boolean;
  /**
   * The fork's `backend/` directory, in any environment — the runtime image always sets it
   * [`Dockerfile`]; `undefined` on a laptop that names no checkout.
   */
  readonly airweaveBackendDir: string | undefined;
  /** The interpreter for a vendored read, when it is not the fork's own `.venv`. */
  readonly airweaveWorkerPython: string | undefined;
  readonly converterSocketPath: string;
  readonly converterOcrSocketPath?: string;
  /**
   * **`EXPERIMENTAL_SOURCES_OFF`'s list, split and trimmed**  — every
   * entry a non-empty string, and nothing said yet about whether it names a real, experimental
   * Source. `SourceCatalog.onModuleInit` is where that is decided and where an unknown or
   * non-experimental name refuses the boot; this is empty when the variable was not set.
   */
  readonly experimentalSourcesOff: readonly string[];
  readonly apiPort: number;
  /** `undefined` — every interface — everywhere but the integration harness [see `API_HOST`]. */
  readonly apiHost: string | undefined;
  readonly adminPort: number;
  readonly assistantApiPort: number;
  /** Undefined = no metrics listener and no instruments at all; 0 = OS-assigned, tests only. */
  readonly metricsPort: number | undefined;
  readonly metricsHost: string | undefined;
  readonly posthog: PosthogConfig | undefined;
  /** `undefined` means nothing goes to Loops. */
  readonly loopsApiKey: string | undefined;
  /** The Loops template ID per notice; a kind left out is never sent. */
  readonly loopsTransactional: Partial<Record<TransactionalKind, string>>;
}

/**
 * `__Host-session` → `__Host-session_signin`, `session` → `session_signin`. Keeping the prefix on
 * the front is the point.
 */
function signInCookieNameFor(sessionCookieName: string): string {
  return `${sessionCookieName}_signin`;
}

/** Same derivation, same reason: `__Host-session` → `__Host-session_csrf`. */
function csrfCookieNameFor(sessionCookieName: string): string {
  return `${sessionCookieName}_csrf`;
}

/** Same derivation: `__Host-session` → `__Host-session_stepup`. */
function stepUpCookieNameFor(sessionCookieName: string): string {
  return `${sessionCookieName}_stepup`;
}

/**
 * ⚠ **The fourth cookie, `__Host-session` → `__Host-session_connect`**  — the per-flow cookie that binds a
 * connect to the browser that started it.
 *
 * It is here, beside the other two, for the reason the whole trio is derived rather than configured:
 * a name that comes from `SESSION_COOKIE_NAME` cannot drift away from the `__Host-` prefix, and the
 * boot invariant below can therefore *name* it. Until now the invariant covered it **by
 * inheritance** — the derivation lives in the connections module, so the prefix was carried along and
 * nothing at boot ever said the word. Coverage by derivation is coverage the next person can leave
 * without noticing: a `CONNECT_COOKIE_NAME` variable, or a derivation that stopped prefixing, would
 * both have booted.
 *
 * Behaviour-neutral: three names that start with `__Host-` and a fourth derived from the same string
 * start with it too, so this invariant has never had a value to refuse. It is here so that it *can*
 * refuse one. `test/config.test.ts` holds the derivation against `connect-flow-cookie.ts`'s copy, so
 * the two cannot disagree while that copy still exists.
 */
export function connectFlowCookieNameFor(sessionCookieName: string): string {
  return `${sessionCookieName}_connect`;
}

/**
 * All four secrets or nothing. An endpoint with no credentials.
 */
function objectStorageConfigFrom(raw: z.infer<typeof rawEnvSchema>): ObjectStorageConfig | undefined {
  const { OBJECT_STORAGE_ENDPOINT, OBJECT_STORAGE_BUCKET, OBJECT_STORAGE_ACCESS_KEY_ID } = raw;
  const secret = raw.OBJECT_STORAGE_SECRET_ACCESS_KEY;
  if (!OBJECT_STORAGE_ENDPOINT || !OBJECT_STORAGE_BUCKET || !OBJECT_STORAGE_ACCESS_KEY_ID || !secret) {
    return undefined;
  }
  return {
    endpoint: OBJECT_STORAGE_ENDPOINT,
    bucket: OBJECT_STORAGE_BUCKET,
    region: raw.OBJECT_STORAGE_REGION ?? DEFAULT_OBJECT_STORAGE_REGION,
    accessKeyId: OBJECT_STORAGE_ACCESS_KEY_ID,
    secretAccessKey: secret,
  };
}

/**
 * `SMTP_HOST` is the switch [D6]: with it, a relay; without it, none, whatever else is set. The
 * credentials are a pair or nothing — half a login is refused at boot [`parseConfig`].
 */
function smtpConfigFrom(raw: z.infer<typeof rawEnvSchema>): SmtpConfig | undefined {
  if (!raw.SMTP_HOST) return undefined;
  return {
    host: raw.SMTP_HOST,
    port: raw.SMTP_PORT ?? DEFAULT_SMTP_PORT,
    user: raw.SMTP_USER,
    password: raw.SMTP_PASSWORD,
    from: raw.MAIL_FROM ?? DEFAULT_MAIL_FROM,
    plaintext: raw.SMTP_PLAINTEXT === "true",
  };
}

/**
 * The guard's two variables, validated. Every entry of each
 * comma-separated list must be valid — a stray comma is a typo, not an empty entry to skip. The
 * allowlist is read only in development (outside it the variable is refused above); each resolver
 * is then judged by the guard itself, with that allowlist applied, so the boot and the dial can
 * never disagree about what is private.
 */
function outboundGuardConfigFrom(
  raw: z.infer<typeof rawEnvSchema>,
  isDevelopment: boolean,
  errors: string[],
): OutboundGuardConfig {
  const entries = (value: string) => value.split(",").map((entry) => entry.trim());

  const allow: string[] = [];
  if (isDevelopment && raw.OUTBOUND_GUARD_ALLOW !== undefined) {
    for (const entry of entries(raw.OUTBOUND_GUARD_ALLOW)) {
      if (parseCidr(entry) === undefined) {
        errors.push(`OUTBOUND_GUARD_ALLOW must list CIDRs such as 127.0.0.0/8 — "${entry}" is not one`);
      } else {
        allow.push(entry);
      }
    }
  }

  if (raw.OUTBOUND_DNS_SERVERS === undefined) return { allow, dnsServers: DEFAULT_OUTBOUND_DNS_SERVERS };
  const guard = createOutboundAddressGuard({ allow });
  const dnsServers: string[] = [];
  for (const entry of entries(raw.OUTBOUND_DNS_SERVERS)) {
    if (isIP(entry) === 0) {
      errors.push(`OUTBOUND_DNS_SERVERS must list IP addresses, never names or ports — "${entry}" is not one`);
    } else if (guard.judge(entry) === "refused") {
      errors.push(
        `OUTBOUND_DNS_SERVERS names ${entry}, which the outbound address guard refuses — a private resolver ` +
          "would answer our own service names; use public resolvers",
      );
    } else {
      dnsServers.push(entry);
    }
  }
  return { allow, dnsServers };
}

/**
 * `EXPERIMENTAL_SOURCES_OFF`'s list, split and trimmed like `OUTBOUND_GUARD_ALLOW`'s. A stray comma yields an empty entry, refused here — that is the whole of this
 * module's opinion about the value. *Which* names name an experimental Source is answered where
 * `EXPERIMENTAL_SOURCES` is defined, not here: `SourceCatalog.onModuleInit` refuses the boot for an
 * unknown or non-experimental name, the same division `VendoredWorkerCheck` already draws between
 * this schema and the registry.
 */
function experimentalSourcesOffFrom(raw: z.infer<typeof rawEnvSchema>, errors: string[]): readonly string[] {
  if (raw.EXPERIMENTAL_SOURCES_OFF === undefined) return [];
  const off: string[] = [];
  for (const entry of raw.EXPERIMENTAL_SOURCES_OFF.split(",").map((value) => value.trim())) {
    if (entry === "") {
      errors.push("EXPERIMENTAL_SOURCES_OFF must be a comma-separated list of Source types, with no empty entries");
    } else {
      off.push(entry);
    }
  }
  return off;
}

export class ConfigError extends Error {
  constructor(messages: string[]) {
    super(`invalid configuration:\n- ${messages.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

/**
 * Google's two clients. Required outside development, unless `MOAT8_SIGN_IN=email` — then each is a
 * pair or nothing, which is what being required guarantees otherwise [on-prem package].
 */
const GOOGLE_CLIENT_PAIRS = [
  ["GOOGLE_OIDC_CLIENT_ID", "GOOGLE_OIDC_CLIENT_SECRET", "Google sign-in"],
  ["GOOGLE_SOURCE_CLIENT_ID", "GOOGLE_SOURCE_CLIENT_SECRET", "Google"],
] as const;

const isGoogleKey = (key: RequiredKey): boolean => GOOGLE_CLIENT_PAIRS.some(([id, secret]) => key === id || key === secret);

/** The optional Source OAuth clients, each a pair or nothing [`parseConfig`]. */
const OPTIONAL_SOURCE_CLIENT_PAIRS = [
  ["FATHOM_SOURCE_CLIENT_ID", "FATHOM_SOURCE_CLIENT_SECRET", "Fathom"],
  ["JIRA_SOURCE_CLIENT_ID", "JIRA_SOURCE_CLIENT_SECRET", "Jira"],
  ["CONFLUENCE_SOURCE_CLIENT_ID", "CONFLUENCE_SOURCE_CLIENT_SECRET", "Confluence"],
  ["MICROSOFT_SOURCE_CLIENT_ID", "MICROSOFT_SOURCE_CLIENT_SECRET", "Microsoft"],
  ["NOTION_SOURCE_CLIENT_ID", "NOTION_SOURCE_CLIENT_SECRET", "Notion"],
] as const;

/**
 * Validates and shapes the process environment into an `AppConfig`, called once at boot
 * (`ConfigService`'s constructor). Throws `ConfigError` — with every violation, not just the
 * first — rather than let a bad deploy fail later at the first request that needed the value.
 */
export function parseConfig(
  env: RawEnv,
  required: readonly RequiredKey[] = REQUIRED_OUTSIDE_DEVELOPMENT,
): AppConfig {
  const parsed = rawEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  }
  const raw = parsed.data;
  const isDevelopment = raw.NODE_ENV === "development";
  const errors: string[] = [];

  // A customer's server without Google signs people in by
  // email, so the relay is required where Google was — only for a list that requires Google: the
  // assistant role signs nobody in [`ASSISTANT_ROLE_REQUIRED`].
  const withoutGoogle = raw.MOAT8_SIGN_IN === "email";
  const requiredHere: readonly RequiredKey[] =
    withoutGoogle && required.some(isGoogleKey) ? [...required.filter((key) => !isGoogleKey(key)), "SMTP_HOST"] : required;
  if (!isDevelopment) {
    for (const key of requiredHere) {
      if (!raw[key]) {
        errors.push(`${key} is required outside development${key === "SMTP_HOST" ? " with MOAT8_SIGN_IN=email" : ""}`);
      }
    }
  }

  // Half a login is a connection that fails at the `AUTH` command, at the first person asking for a
  // link, and the request answers 200 whatever happens  — refused here instead.
  if ((raw.SMTP_USER === undefined) !== (raw.SMTP_PASSWORD === undefined)) {
    errors.push("SMTP_USER and SMTP_PASSWORD are a pair — set both or neither");
  }

  const cookieName = raw.SESSION_COOKIE_NAME ?? (isDevelopment ? "session" : "__Host-session");
  const cookieSecure = raw.SESSION_COOKIE_SECURE !== undefined ? raw.SESSION_COOKIE_SECURE === "true" : !isDevelopment;
  const signInName = signInCookieNameFor(cookieName);
  const csrfName = csrfCookieNameFor(cookieName);
  const connectName = connectFlowCookieNameFor(cookieName);
  const stepUpName = stepUpCookieNameFor(cookieName);

  // Not a NODE_ENV coincidence at cookie-write time — asserted here,
  // at boot, against whatever the config actually resolved to (default or override). **All five**
  // cookies this server sets are covered, and all five are named rather than left to inheritance:
  // the session cookie, the sign-in `state`/`code_verifier` cookie,
  // the CSRF double-submit cookie,
  // the per-flow connect cookie  and the step-up link's browser cookie, whose whole security argument is that an attacker cannot set a
  // cookie on *this origin* in a victim's browser — which is what `__Host-` is for.
  if (
    !isDevelopment &&
    (!cookieSecure ||
      !cookieName.startsWith("__Host-") ||
      !signInName.startsWith("__Host-") ||
      !csrfName.startsWith("__Host-") ||
      !connectName.startsWith("__Host-") ||
      !stepUpName.startsWith("__Host-"))
  ) {
    errors.push(
      `session cookie must be Secure and __Host--prefixed outside development (resolved name=${cookieName} secure=${cookieSecure})`,
    );
  }

  // The fake-issuer override is a test affordance, not a deployment knob. Refusing the boot is
  // louder than ignoring the variable: a production environment that carries it is misconfigured
  // in a way that would otherwise be invisible until someone wondered which issuer signed a token.
  if (!isDevelopment && raw.GOOGLE_OIDC_ISSUER_URL !== undefined) {
    errors.push("GOOGLE_OIDC_ISSUER_URL is a development-only override and must not be set outside development");
  }

  // The Fixture Source ships in the image and is registered by nothing but this flag.
  // A deploy that carries the variable at all is refused, so "off by default" is enforced at boot
  // rather than trusted to whoever wrote the environment.
  if (!isDevelopment && raw.FIXTURE_SOURCE_ENABLED !== undefined) {
    errors.push(
      "FIXTURE_SOURCE_ENABLED is a development-only flag and must not be set outside development — the Fixture " +
        "Source has no provider behind it and must never appear in a real catalog",
    );
  }

  // The guard's allowlist exists so a developer and the test suite can
  // reach loopback and compose. Refused by presence outside development.
  if (!isDevelopment && raw.OUTBOUND_GUARD_ALLOW !== undefined) {
    errors.push(
      "OUTBOUND_GUARD_ALLOW is a development-only allowlist and must not be set outside development — the " +
        "outbound address guard has no exemptions in a deployment",
    );
  }
  const outboundGuard = outboundGuardConfigFrom(raw, isDevelopment, errors);
  const experimentalSourcesOff = experimentalSourcesOffFrom(raw, errors);

  // [D6] Plain SMTP is for the Mailpit container and nothing else. Refused by presence, like the
  // Fixture flag above: a deploy tolerating `SMTP_PLAINTEXT=false` is one edit from mailing
  // sign-in links in the clear, and the refusal is what keeps that edit from being silent.
  if (!isDevelopment && raw.SMTP_PLAINTEXT !== undefined) {
    errors.push(
      "SMTP_PLAINTEXT is a development-only flag and must not be set outside development — sign-in links " +
        "leave this process over STARTTLS or not at all",
    );
  }

  // The flag that registers `linear`,
  // refused outside development by *presence*, exactly as the Fixture's flag is (see the schema).
  //
  // ⚠ The fork's two paths are **not** refused, and used to be. The runtime image carries the fork
  // and names both as `ENV`, for the vendored Sources that register without
  // a flag; what guards a production boot is `VendoredWorkerCheck`,
  // which imports every vendored Source that is configured and refuses the boot when one does not.
  if (!isDevelopment && raw.VENDORED_SOURCES_ENABLED !== undefined) {
    errors.push(
      "VENDORED_SOURCES_ENABLED is a development-only flag and must not be set outside development — it " +
        "registers linear, which is not promoted",
    );
  }

  // ⚠ And the pair, held together here because this is the only place both halves are visible: a
  // registered vendored Source with no checkout to run is a Source whose every read fails with a
  // named error nobody asked for.
  if (raw.VENDORED_SOURCES_ENABLED === "true" && raw.AIRWEAVE_BACKEND_DIR === undefined) {
    errors.push(
      "VENDORED_SOURCES_ENABLED is set and AIRWEAVE_BACKEND_DIR is not — a vendored Source is a forked Airweave " +
        "Source class, and the fork's backend/ directory is where the worker imports it from",
    );
  }

  if (raw.REAUTH_WINDOW_MS !== undefined) {
    if (raw.REAUTH_WINDOW_MS < FIVE_MINUTES_MS || raw.REAUTH_WINDOW_MS > TWENTY_FOUR_HOURS_MS) {
      errors.push("REAUTH_WINDOW_MS must be between 5 minutes and 24 hours");
    }
  }

  // The window is the deploy's, so a nonsense value must stop the boot rather than
  // reach the sweep — which would otherwise delete content the moment it was written.
  if (raw.DELIVERY_BUFFER_RETENTION_MS !== undefined) {
    if (raw.DELIVERY_BUFFER_RETENTION_MS < ONE_HOUR_MS || raw.DELIVERY_BUFFER_RETENTION_MS > THIRTY_DAYS_MS) {
      errors.push("DELIVERY_BUFFER_RETENTION_MS must be between 1 hour and 30 days");
    }
  }

  // Optional, but **a
  // pair**: half a client is a typo that would otherwise surface at the first person pressing
  // *Connect* — or, worse, not at all, because `OauthClientRegistry.find` reads half a pair as *not
  // configured* and the catalog would say so calmly. Every environment, because each pair is optional
  // in every environment. One rule for every optional Source client, and for Google's two on a server
  // that made them optional.
  for (const [id, secret, provider] of [...(withoutGoogle ? GOOGLE_CLIENT_PAIRS : []), ...OPTIONAL_SOURCE_CLIENT_PAIRS]) {
    if ((raw[id] === undefined) !== (raw[secret] === undefined)) {
      const [set, missing] = raw[id] === undefined ? [secret, id] : [id, secret];
      errors.push(`${set} is set but ${missing} is not — the ${provider} OAuth client is configured as a pair or not at all`);
    }
  }

  // Jira content may sit in the Delivery Buffer for
  // at most a day — the personal-data answer given for the Atlassian app, and for Confluence's.
  // The *effective* window: the default is 24 hours, so only a longer override is refused.
  for (const [id, secret, provider] of [
    ["JIRA_SOURCE_CLIENT_ID", "JIRA_SOURCE_CLIENT_SECRET", "Jira"],
    ["CONFLUENCE_SOURCE_CLIENT_ID", "CONFLUENCE_SOURCE_CLIENT_SECRET", "Confluence"],
  ] as const) {
    if (raw[id] !== undefined && raw[secret] !== undefined && (raw.DELIVERY_BUFFER_RETENTION_MS ?? TWENTY_FOUR_HOURS_MS) > TWENTY_FOUR_HOURS_MS) {
      errors.push(`DELIVERY_BUFFER_RETENTION_MS exceeds 24 hours while the ${provider} OAuth client is configured — ${provider} content may be kept at most a day`);
    }
  }

  // A host with no port names an interface for a listener that does not exist. Refused rather than
  // ignored: a half-edited .env should fail the boot, not quietly run without metrics.
  if (raw.METRICS_HOST !== undefined && raw.METRICS_PORT === undefined) {
    errors.push("METRICS_HOST is set but METRICS_PORT is not — there is no listener for the host to bind");
  }

  // Analytics: a host with no key is a half-edited.env — refused the way
  // METRICS_HOST without METRICS_PORT is.
  if (raw.POSTHOG_HOST !== undefined && raw.POSTHOG_KEY === undefined) {
    errors.push("POSTHOG_HOST is set but POSTHOG_KEY is not — nothing would be sent");
  }
  const posthogHost = (raw.POSTHOG_HOST ?? DEFAULT_POSTHOG_HOST).replace(/\/+$/, "");
  if (!isDevelopment && raw.POSTHOG_HOST !== undefined) {
    // Development may point the sender at a local fake. A deployment may name only PostHog, over
    // TLS, so a typo cannot send the product's events to whoever answers at that address.
    const url = new URL(posthogHost);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".posthog.com") || url.pathname !== "/") {
      errors.push("POSTHOG_HOST must be an https://….posthog.com origin outside development");
    }
  }

  // **The sign-in client and the Source client may be the same client** — no check here, in any
  // environment. Which had the boot refuse both a shared client
  // id and two clients sharing a Cloud project. and that a startup refusal is the wrong
  // place to argue about it.
  //
  // What the refusal used to buy, and what is now the operator's to manage instead: a `Testing`
  // client issues 7-day refresh tokens for anything outside name/email/profile, and Google's
  // revocation *"removes all OAuth 2.0 scopes previously granted to a project … for all clients
  // registered under that project"*. Both remain true — they are Google's behaviour, and this
  // process never changed them. Sign-in survives a revoked grant regardless, because it keeps no
  // Google refresh token: the session is this server's own row [`session.service.ts`].

  const billingEnabled = raw.BILLING_ENABLED === "true";
  const providerEnabled = billingEnabled && raw.BILLING_ENVIRONMENT !== "off";
  const billingSecrets = [raw.PADDLE_API_KEY, raw.PADDLE_CLIENT_TOKEN, raw.PADDLE_WEBHOOK_SECRET, raw.PADDLE_PRODUCT_ID, raw.PADDLE_MONTHLY_PRICE_ID, raw.PADDLE_YEARLY_PRICE_ID, raw.PADDLE_PAYMENT_PAGE_URL];
  if (providerEnabled && billingSecrets.some(value => !value)) errors.push("Billing requires the complete Paddle configuration");
  if (billingEnabled && !providerEnabled && (raw.BILLING_PURCHASES_ENABLED === "true" || billingSecrets.some(Boolean))) errors.push("Paddle configuration and purchases require a selected billing environment");
  const billingOrigin = raw.PUBLIC_ORIGIN === undefined ? undefined : new URL(raw.PUBLIC_ORIGIN);
  const localBillingHost = billingOrigin !== undefined &&
    ["localhost", "127.0.0.1", "[::1]", "local.moat8.test"].includes(billingOrigin.hostname);
  const hostedBillingOrigin = billingOrigin?.protocol === "https:" && !localBillingHost;
  const localBillingOrigin = isDevelopment && localBillingHost &&
    (billingOrigin?.protocol === "https:" ||
      (billingOrigin?.protocol === "http:" && billingOrigin.hostname !== "local.moat8.test"));
  if (providerEnabled && raw.BILLING_ENVIRONMENT === "sandbox" && !hostedBillingOrigin && !localBillingOrigin) errors.push("Sandbox billing requires an HTTPS origin or a local development origin");
  if (providerEnabled && raw.BILLING_ENVIRONMENT === "live" && (!hostedBillingOrigin || raw.NODE_ENV !== "production")) errors.push("Live billing requires a production HTTPS origin");
  if (providerEnabled && raw.PADDLE_CLIENT_TOKEN && !raw.PADDLE_CLIENT_TOKEN.startsWith(raw.BILLING_ENVIRONMENT === "sandbox" ? "test_" : "live_")) errors.push("Paddle client token does not match billing environment");
  if (providerEnabled && raw.PADDLE_PAYMENT_PAGE_URL !== `${raw.PUBLIC_ORIGIN}/app/billing/pay`) errors.push("Paddle payment URL must be the selected origin's /app/billing/pay");
  if (providerEnabled && raw.PADDLE_MONTHLY_PRICE_ID && raw.PADDLE_MONTHLY_PRICE_ID === raw.PADDLE_YEARLY_PRICE_ID) errors.push("Monthly and yearly Paddle prices must differ");
  const sourceCodeUrl = parseSourceCodeUrl(raw.SOURCE_CODE_URL, errors);
  if (errors.length > 0) {
    throw new ConfigError(errors);
  }

  return {
    slackArchiveDays: raw.SLACK_ARCHIVE_DAYS,
    billingEnabled,
    billingEnforcementEnabled: billingEnabled && raw.BILLING_ENFORCEMENT_ENABLED === "true",
    billing: { environment: !providerEnabled || raw.BILLING_ENVIRONMENT === "off" ? undefined : raw.BILLING_ENVIRONMENT,
      purchasesEnabled: billingEnabled && raw.BILLING_PURCHASES_ENABLED === "true", apiKey: raw.PADDLE_API_KEY, clientToken: raw.PADDLE_CLIENT_TOKEN,
      webhookSecret: raw.PADDLE_WEBHOOK_SECRET, productId: raw.PADDLE_PRODUCT_ID, monthlyPriceId: raw.PADDLE_MONTHLY_PRICE_ID,
      yearlyPriceId: raw.PADDLE_YEARLY_PRICE_ID, currency: raw.PADDLE_CURRENCY, paymentPageUrl: raw.PADDLE_PAYMENT_PAGE_URL },
    nodeEnv: raw.NODE_ENV,
    isDevelopment,
    databaseUrl: raw.DATABASE_URL,
    redisUrl: raw.REDIS_URL,
    sessionSecret: raw.SESSION_SECRET,
    ...(raw.OAUTH_JWKS ? {oauthJwks: raw.OAUTH_JWKS} : {}),
    credentialEncryptionKey: raw.CREDENTIAL_ENCRYPTION_KEY,
    assistantGrantKey: raw.ASSISTANT_GRANT_KEY,
    googleOidcClientId: raw.GOOGLE_OIDC_CLIENT_ID,
    googleOidcClientSecret: raw.GOOGLE_OIDC_CLIENT_SECRET,
    googleSourceClientId: raw.GOOGLE_SOURCE_CLIENT_ID,
    googleSourceClientSecret: raw.GOOGLE_SOURCE_CLIENT_SECRET,
    fathomSourceClientId: raw.FATHOM_SOURCE_CLIENT_ID,
    fathomSourceClientSecret: raw.FATHOM_SOURCE_CLIENT_SECRET,
    jiraSourceClientId: raw.JIRA_SOURCE_CLIENT_ID,
    jiraSourceClientSecret: raw.JIRA_SOURCE_CLIENT_SECRET,
    confluenceSourceClientId: raw.CONFLUENCE_SOURCE_CLIENT_ID,
    confluenceSourceClientSecret: raw.CONFLUENCE_SOURCE_CLIENT_SECRET,
    microsoftSourceClientId: raw.MICROSOFT_SOURCE_CLIENT_ID,
    microsoftSourceClientSecret: raw.MICROSOFT_SOURCE_CLIENT_SECRET,
    notionSourceClientId: raw.NOTION_SOURCE_CLIENT_ID,
    notionSourceClientSecret: raw.NOTION_SOURCE_CLIENT_SECRET,
    publicOrigin: raw.PUBLIC_ORIGIN,
    sessionCookie: { name: cookieName, secure: cookieSecure },
    signInCookie: { name: signInName, secure: cookieSecure },
    csrfCookie: { name: csrfName, secure: cookieSecure },
    stepUpCookie: { name: stepUpName, secure: cookieSecure },
    reauthWindowMs: raw.REAUTH_WINDOW_MS,
    objectStorage: objectStorageConfigFrom(raw),
    smtp: smtpConfigFrom(raw),
    deliveryBufferRetentionMs: raw.DELIVERY_BUFFER_RETENTION_MS ?? TWENTY_FOUR_HOURS_MS,
    pulseIntervalSeconds: raw.PULSE_INTERVAL_SECONDS ?? DEFAULT_PULSE_INTERVAL_SECONDS,
    redeemRateLimit: {
      failuresPerMinute: raw.REDEEM_FAILURES_PER_MINUTE ?? DEFAULT_REDEEM_FAILURES_PER_MINUTE,
      perCallerPerMinute: raw.REDEEM_PER_CALLER_PER_MINUTE,
    },
    databaseProbeLimit: {
      limit: raw.DATABASE_PROBES_PER_WINDOW ?? DEFAULT_DATABASE_PROBES_PER_WINDOW,
      windowMs: (raw.DATABASE_PROBE_WINDOW_SECONDS ?? DEFAULT_DATABASE_PROBE_WINDOW_SECONDS) * 1000,
    },
    queuePrefix: raw.QUEUE_PREFIX ?? DEFAULT_QUEUE_PREFIX,
    minClientVersion: raw.DEVICE_MIN_CLIENT_VERSION,
    desktopReleasesRepo: raw.DESKTOP_RELEASES_REPO,
    sourceCodeUrl,
    googleOidcIssuerUrl: raw.GOOGLE_OIDC_ISSUER_URL,
    sourceOperationsEnabled: raw.SOURCE_OPERATIONS_ENABLED === "true",
    sourceOperationsJournalKey: raw.SOURCE_OPERATIONS_JOURNAL_KEY,
    fixtureSourceEnabled: raw.FIXTURE_SOURCE_ENABLED === "true",
    shopifySourceEnabled: raw.SHOPIFY_SOURCE_ENABLED === "true",
    ibkrSourceEnabled: raw.IBKR_SOURCE_ENABLED === "true",
    outboundGuard,
    vendoredSourcesEnabled: raw.VENDORED_SOURCES_ENABLED === "true",
    airweaveBackendDir: raw.AIRWEAVE_BACKEND_DIR,
    airweaveWorkerPython: raw.AIRWEAVE_WORKER_PYTHON,
    converterSocketPath: raw.CONVERTER_SOCKET_PATH,
    converterOcrSocketPath: raw.CONVERTER_OCR_SOCKET_PATH,
    experimentalSourcesOff,
    apiPort: raw.API_PORT ?? DEFAULT_API_PORT,
    apiHost: raw.API_HOST,
    adminPort: raw.ADMIN_PORT ?? DEFAULT_ADMIN_PORT,
    assistantApiPort: raw.ASSISTANT_API_PORT ?? DEFAULT_ASSISTANT_API_PORT,
    metricsPort: raw.METRICS_PORT,
    metricsHost: raw.METRICS_HOST,
    posthog: raw.POSTHOG_KEY ? { key: raw.POSTHOG_KEY, host: posthogHost } : undefined,
    loopsApiKey: raw.LOOPS_API_KEY,
    loopsTransactional: {
      welcome: raw.LOOPS_TX_WELCOME,
      reconnect: raw.LOOPS_TX_RECONNECT,
      updatesStopped: raw.LOOPS_TX_UPDATES_STOPPED,
      updatesStoppedReminder: raw.LOOPS_TX_UPDATES_STOPPED_REMINDER,
      proActive: raw.LOOPS_TX_PRO_ACTIVE,
    },
  };
}
