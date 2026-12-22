import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req, Res } from "@nestjs/common";
import {
  DASHBOARD_API_BASE_PATH,
  MAX_CONNECTION_NAME_LENGTH,
  MAX_INSTANCE_ADDRESS_LENGTH,
  MAX_OAUTH_CLIENT_FIELD_LENGTH,
  POSTGRES_DEFAULT_PORT,
  SSH_DEFAULT_PORT,
  databaseHostSchema,
  databasePasswordSchema,
  databasePortSchema,
  databaseTlsSchema,
  pastedTokenSchema,
  sourcePermissionChoicesSchema,
  postgresNameSchema,
  sshHostKeyFingerprintSchema,
  sshUserSchema,
} from "@moat8/contract";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { isUuid } from "../../platform/db/uuid.js";
import { ApiError } from "../../platform/http/api-error.js";
import { requireAuthenticatedRequest, requireSessionRequest } from "../../platform/http/principal.js";
import { catalogEntryToWire } from "../ingestion/source-catalog.js";
import { type BrowseNodeView, ConnectService, type DisconnectView } from "./connect.service.js";
import type { ConnectionView } from "./connections-view.js";

/**
 * **The Dashboard API's connect surface**  — session cookie, same-origin, behind the
 * global guard and therefore behind all three CSRF layers on every write.
 *
 * Every registered Source, marked rather than hidden |
 * | `POST /api/dashboard/connections` | `{source_type, display_name, config}` → `{connection_id, authorize_url}` |
 * | `POST /api/dashboard/connections/token` | `{source_type, config, token, confirm_webhook_takeover?}` → `{connection_id}` |
 * | `POST /api/dashboard/connections/:id/token` | `{token}` → `{connection_id}` |
 * | `POST /api/dashboard/connections/database` | `{source_type, config, database}` → `{connection_id}` |
 * | `POST /api/dashboard/connections/:id/database` | `{password?, tls?, ssh_user?, ssh_host_key?}` → `{connection_id}` |
 * | `GET /api/dashboard/connections/:id/config` | the configuration view.
 *
 * ## ⚠ The prefix, and the two routes that are not here any more
 *
 * *"everything but the
 * callback is Dashboard API"*. The dashboard effort then decided what that is **spelled** as. and
 * the one routing table for the domain the landing page, the SPA and this api share sends `/api` to
 * this server and nothing else, so `/catalog` and `/connections` at the root were addresses no
 * request could arrive at. Spelled the way the domain works.
 *
 * Two routes did not survive the move, because the dashboard's own surface already answered their
 * question and a path may have one handler:
 *
 * - **`GET /connections`** — the collection is `GET /api/dashboard/connections`, which is shaped like
 *   the screen that renders it. What this one added was per-Connection sync facts, and
 *   those live on the detail route below, where the editor that needs them asks for one Connection.
 * - **`GET /connections/:id`** — `GET /api/dashboard/connections/:id` is the card's read, and this one
 *   became `…/:id/config`, which is what it always was.
 *
 * **`{vaultId}` is in no path**. `:id` is not a tenant selector: it is looked up
 * *inside* the caller's `VaultScope`, so another Vault's Connection id is a `404` by the same code
 * path an unknown id is.
 *
 * ## The two writes that are `POST` and answer a URL rather than redirecting
 *
 * `POST /api/dashboard/connections` and `…/:id/reauthorize` both answer `{authorize_url}` and do
 * **not** send a `302`. The caller is an XHR from the SPA; a redirect would be followed by `fetch`
 * and the SPA would receive Google's consent HTML as a response body. **The server mints the URL,
 * the browser travels**.
 *
 * ## Why one route writes its own body
 *
 * `GET /api/dashboard/catalog` uses `@Res()` and serialises itself. Every other route here goes through the global
 * `CamelCaseToSnakeCaseInterceptor`, which is right for our own field names and **wrong for a
 * generated JSON Schema**: it would rewrite `additionalProperties` to `additional_properties` and
 * `minLength` to `min_length`, turning a valid document into a broken one. A `config_schema` is a
 * foreign document that we forward rather than author, so the one route that carries one steps
 * outside the case edge deliberately — the same reason `auth.controller.ts` takes `@Res()` for a
 * response shape the interceptor has no business in.
 */

/**
 * `POST /api/dashboard/connections`. `config` is the plugin's own bag, validated by that plugin alone.
 *
 * ⚠ `typedName` is **optional**, where `displayName` was required: a
 * Source whose provider names the account asks for no name, and the SPA no longer sends the catalog's
 * own name for the Source type in place of one.
 */
/**
 * **A person's own OAuth client** — `oauth_client: {client_id, client_secret}` on the wire, the
 * contract's `oauthClientSchema` in camelCase. Both halves, non-empty,
 * or a `400`; whether the Source asks for one at all is the service's question, because only the
 * resolved plugin knows. Write-only: no route answers it back.
 */
const oauthClientSchema = z.object({
  clientId: z.string().trim().min(1).max(MAX_OAUTH_CLIENT_FIELD_LENGTH),
  clientSecret: z.string().trim().min(1).max(MAX_OAUTH_CLIENT_FIELD_LENGTH),
});

export const createConnectionSchema = z.object({
  sourceType: z.string().min(1).max(64),
  typedName: z.string().trim().min(1).max(MAX_CONNECTION_NAME_LENGTH).optional(),
  config: z.record(z.string(), z.unknown()),
  oauthClient: oauthClientSchema.optional(),
  instanceAddress: z.string().min(1).max(MAX_INSTANCE_ADDRESS_LENGTH).optional(),
});

export class CreateConnectionDto extends createZodDto(createConnectionSchema) {}

/**
 * `POST /api/dashboard/connections/:id/reauthorize` — empty, or the person's own client pasted again.
 * `.default({})` for the disconnect's reason: a `POST` with no `Content-Type` leaves the body undefined.
 */
export const reauthorizeSchema = z.object({ oauthClient: oauthClientSchema.optional() }).default({});

export class ReauthorizeDto extends createZodDto(reauthorizeSchema) {}
export const operationPermissionUpgradeSchema = z.strictObject({choices: sourcePermissionChoicesSchema, oauthClient: oauthClientSchema.optional(), token: pastedTokenSchema.optional()});
export class OperationPermissionUpgradeDto extends createZodDto(operationPermissionUpgradeSchema) {}

/**
 * ⚠⚠ **`POST /api/dashboard/connections/token`, and the field is named `token`**.
 *
 * The name is the security control, not a label: `log-redaction.ts` masks `token=…` and
 * `"token":"…"` by that exact `\b`-anchored name, so a body serialised into a stack trace, into
 * Nest's own logging or into a transport failure is redacted **with no edit to the redaction list**.
 * `user_token`, `bot_token`, `api_key`, `secret` and `pat` are not on that list, so renaming this
 * field later is a security change wearing a cosmetic diff. `pastedTokenSchema` in
 * `packages/contract` carries the whole argument and the shape rules.
 *
 * ⚠ **It is a `POST` with a body and it has to be.** The value must never reach a query parameter or
 * a path segment: neither of those is covered by whole-URL redaction here — these routes are not
 * under the OAuth prefix — and both end up in access logs, browser history and `Referer` headers
 * that a body never touches.
 */
export const connectWithTokenSchema = z.object({
  sourceType: z.string().min(1).max(64),
  config: z.record(z.string(), z.unknown()),
  token: pastedTokenSchema,
  clientId: z.string().trim().min(1).max(MAX_OAUTH_CLIENT_FIELD_LENGTH).optional(),
  /**
   * **What to call this Connection's account, when the provider cannot**.
   * `typed_name` on the wire, optional, trimmed, and bounded by the same
   * {@link MAX_CONNECTION_NAME_LENGTH} as the create beside it. Absent is not blank: absent means
   * *the probe names it*, and where the probe names nothing either, the card says the Source's type
   * and nothing under it.
   */
  typedName: z.string().trim().min(1).max(MAX_CONNECTION_NAME_LENGTH).optional(),
  /**
   * **The instance address, for a Source whose person supplies it**. `instance_address` on the wire; required exactly where the catalog says
   * `needs_instance_address`, refused anywhere else, and validated by the service when it is sealed.
   */
  instanceAddress: z.string().trim().min(1).max(MAX_INSTANCE_ADDRESS_LENGTH).optional(),
  /**
   * **The webhook takeover's release**.
   * `confirm_webhook_takeover` on the wire; absent and `false` are one thing, and it confirms **this**
   * request — so, like `confirmNarrowing`, it is a field of the request and never reaches a row.
   */
  confirmWebhookTakeover: z.boolean().optional(),
});

export class ConnectWithTokenDto extends createZodDto(connectWithTokenSchema) {}

/**
 * `POST /api/dashboard/connections/:id/token` — the repair. The Connection already exists, so the
 * body is the credential and nothing else: neither the Source nor the configuration may change here,
 * which is what makes this a *reconnect* rather than a create wearing an id.
 */
export const reconnectWithTokenSchema = z.object({
  token: pastedTokenSchema,
  /**
   * **The webhook takeover's release, on the repair too**.
   * The same flag as the create's: a replacement classifies the provider's current delivery as a connect
   * does, and this confirms that one request. It never reaches a row.
   */
  confirmWebhookTakeover: z.boolean().optional(),
});

export class ReconnectWithTokenDto extends createZodDto(reconnectWithTokenSchema) {}

/**
 * ⚠ **`POST /api/dashboard/connections/database` — a database login, field by field**. The wire's `database.{host, port, name, user, password, tls, ssh}`, camelCase here
 * (`ssh.host_key` → `hostKey`), each field held to `packages/contract`'s shape — so a Unix-socket host,
 * a port of 0 or a 1 025-character password is a `400` before any socket. The pairs a field cannot see
 * alone (§5.1's TLS rules, a CA that is not certificates) are the service's, also before any socket.
 *
 * The password field is named `password`, which `log-redaction.ts` masks by name and by key. It travels
 * in a body and nowhere else, and is never read back. The body may be 512 KiB on this path (a pasted CA
 * bundle), where every other route keeps 100 kB [`wire-http.ts`].
 */
export const connectDatabaseSchema = z.object({
  sourceType: z.string().min(1).max(64),
  config: z.record(z.string(), z.unknown()),
  /**
   * ⚠ **Here only to be refused** `409 name_not_allowed`, as on the other two creates: a `z.object` strips a field it does not name, so without it a name sent here vanished
   * without a word. A database names its own account.
   */
  typedName: z.string().trim().min(1).max(MAX_CONNECTION_NAME_LENGTH).optional(),
  database: z.object({
    host: databaseHostSchema,
    port: databasePortSchema.default(POSTGRES_DEFAULT_PORT),
    name: postgresNameSchema,
    user: postgresNameSchema,
    password: databasePasswordSchema,
    tls: databaseTlsSchema.default({ mode: "verify-full" }),
    ssh: z
      .object({
        host: databaseHostSchema,
        port: databasePortSchema.default(SSH_DEFAULT_PORT),
        user: sshUserSchema,
        hostKey: sshHostKeyFingerprintSchema.optional(),
      })
      .nullable()
      .default(null),
  }),
});

export class ConnectDatabaseDto extends createZodDto(connectDatabaseSchema) {}

/**
 * ⚠ **`POST /api/dashboard/connections/:id/database` — an edit of a stored login, every field optional**. Absent means keep; an empty body re-probes what is stored. The wire's
 * `password`, `tls`, `ssh_user`, `ssh_host_key`, camelCase here, each held to the create's field shapes.
 * The route is the Connection's identity and is not in the body.
 *
 * **Strict**: a field it does not name — a `host` sent in the hope of moving the Connection — is a `400`,
 * never silently ignored while the stored route is probed and saved. `.default({})` because Express
 * leaves the body undefined for a `POST` with no `Content-Type`, which is the plainest way to ask for an
 * empty edit — as the disconnect's body argues. Up to 512 KiB on this path, like the create.
 */
export const editDatabaseSchema = z
  .strictObject({
    password: databasePasswordSchema.optional(),
    tls: databaseTlsSchema.optional(),
    sshUser: sshUserSchema.optional(),
    sshHostKey: sshHostKeyFingerprintSchema.optional(),
  })
  .default({});

export class EditDatabaseDto extends createZodDto(editDatabaseSchema) {}

/** `PUT /api/dashboard/connections/:id/config`. Whole-document, never a merge — see `connect.service.ts`. */
export const updateConnectionConfigSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  /**
   * **The horizon narrowing gate's release**. `confirm_narrowing` on the
   * wire; absent and `false` are one thing, and it confirms **this** write rather than setting a
   * preference — which is why it is a field of the request and not of the config bag beside it.
   */
  confirmNarrowing: z.boolean().optional(),
});

export class UpdateConnectionConfigDto extends createZodDto(updateConnectionConfigSchema) {}

/**
 * **The body of `POST /api/dashboard/connections/:id/disconnect`: empty, and strict about it**.
 *
 * Disconnecting deletes the files the Source exported — always. `z.strictObject({})` is how that is
 * written into the request: a client that sends `{ "keep_files": true }` gets a `validation_failed`
 * rather than a silent shrug, and the day someone re-proposes the flag they will find this line
 * rather than an empty `z.object` that never minded. It moved here from
 * `dashboard-connections.controller.ts` with the route it guards, and nothing about it changed.
 *
 * `.default({})` is not a loosening of that. Express leaves `req.body` **undefined** for a `POST`
 * with no `Content-Type`, which is the ordinary way to call an action that takes no arguments — and
 * is exactly how the two sibling writes on this surface (revoke, cancel) are called, neither of
 * which declares a body at all. Without the default, "send nothing" would be the one spelling of an
 * empty body this route refused, which is an inconsistency across the surface rather than a rule.
 * An *empty object* and *no object* are the same request; `{ keep_files: true }` is still a `400`.
 */
export const disconnectConnectionSchema = z.strictObject({}).default({});

export class DisconnectConnectionDto extends createZodDto(disconnectConnectionSchema) {}

interface HttpResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string | string[]): unknown;
  end(body?: string): unknown;
}

/** Duck-typed, following `auth.controller.ts`: `express`'s types are not a declared dependency. */
interface HttpRequestWithCookies {
  readonly headers?: Record<string, string | string[] | undefined> | undefined;
}

function cookieHeaderOf(request: object): string | undefined {
  const value = (request as HttpRequestWithCookies).headers?.cookie;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

@Controller(DASHBOARD_API_BASE_PATH)
export class ConnectionsController {
  readonly #connect: ConnectService;

  constructor(connect: ConnectService) {
    this.#connect = connect;
  }

  /**
   * `GET /api/dashboard/catalog` — **every registered Source, including the ones that cannot be connected**. Hiding a misconfigured Source makes a broken deploy look like a smaller product,
   * and the absence is invisible in a screenshot and in a bug report.
   */
  @Get("catalog")
  async catalog(@Req() request: object, @Res() response: HttpResponse): Promise<void> {
    // Authenticated, but the catalog reads no Vault: `ConnectService.catalog` takes none.
    requireAuthenticatedRequest(request);
    const entries = await this.#connect.catalog();
    // ⚠ **The mapping is `source-catalog.ts`'s and not a literal here**, deliberately. Written out
    // by hand this way, a field added to `CatalogEntry` and forgotten here would silently never
    // reach the wire, because a hand-written body cannot be exhaustive. `catalogEntryToWire` is
    // exhaustive by type.
    const body = { sources: entries.map(catalogEntryToWire) };
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    // Not a shared-cache resource regardless: it is served behind authentication, and a cache keyed
    // on nothing but the route would leak one caller's view of a misconfigured deploy to the next.
    response.setHeader("Cache-Control", "no-store");
    response.status(200);
    response.end(JSON.stringify(body));
  }

  /**
   * **`GET /api/dashboard/connections/:id/config` — the read half of the `PUT` below it.**
   *
   * Which says three
   * words about a Connection and may render no id. no state string and no provider text. Both are
   * real and neither is the other, so the collapse of the two efforts gave each its own path rather
   * than one shape trying to be both — and this one took the name of what it actually is. It
   * carries the configuration bag, the granted scopes and the sync facts, which is
   * what a selection editor needs and what a card must never show.
   */
  @Get("connections/:id/config")
  async one(@Req() request: object, @Param("id") id: string): Promise<ConnectionView> {
    const { scope } = requireAuthenticatedRequest(request);
    return this.#connect.one(scope, requireConnectionId(id));
  }

  /**
   * `201`, and Nest's default is right here for once: this **creates** a Connection row, in
   * `connecting`, which the callback then completes and which `/connections/{id}` can already show.
   *
   * ⚠ **It also sets the per-flow cookie that binds the flow to this browser**. `@Res({ passthrough: true })` because the body still goes
   * through the wire interceptor — this adds a header to an otherwise ordinary response, unlike
   * `GET /api/dashboard/catalog`, which writes its own body and therefore steps outside the edge entirely.
   */
  @Post("connections")
  async create(
    @Req() request: object,
    @Res({ passthrough: true }) response: HttpResponse,
    @Body() body: CreateConnectionDto,
  ): Promise<{ connectionId: string; authorizeUrl: string }> {
    const { scope, session } = requireAuthenticatedRequest(request);
    const { connectionId, authorizeUrl, setCookie } = await this.#connect.firstConnect(
      scope,
      session?.accountId,
      body.sourceType,
      "redirect",
      () =>
        this.#connect.create(
          scope,
          { sourceType: body.sourceType, typedName: body.typedName, config: body.config, oauthClient: body.oauthClient, instanceAddress: body.instanceAddress },
          cookieHeaderOf(request),
        ),
    );
    response.setHeader("Set-Cookie", setCookie);
    return { connectionId, authorizeUrl };
  }

  /**
   * **`POST /api/dashboard/connections/token`** — connect a Source by pasting a credential. `201`, because this creates a Connection; **`{connection_id}` and nothing else**,
   * because a body that carried anything derived from the secret would be a body somebody had to
   * audit.
   *
   * ⚠ **Its gating cannot be copied from `connect-connection`'s**. That route is `never`-gated for exactly one reason — *the provider's own consent
   * screen is the verification* — and there is no consent screen here. This one is `never` too, but
   * by a decision of its own (the gate was built and taken out). The gating is keyed on method plus
   * path, which is why this is a route of its own rather than an optional field on the create beside it.
   *
   * No `Set-Cookie`: there is no flow to bind to a browser, because there is no browser hop.
   */
  @Post("connections/token")
  async connectWithToken(
    @Req() request: object,
    @Body() body: ConnectWithTokenDto,
  ): Promise<{ connectionId: string }> {
    const { scope, session } = requireAuthenticatedRequest(request);
    return this.#connect.firstConnect(scope, session?.accountId, body.sourceType, "active", () =>
      this.#connect.connectWithToken(scope, {
        sourceType: body.sourceType,
        config: body.config,
        token: body.token,
        clientId: body.clientId,
        typedName: body.typedName,
        instanceAddress: body.instanceAddress,
        confirmWebhookTakeover: body.confirmWebhookTakeover,
      }),
    );
  }

  /**
   * **`POST /api/dashboard/connections/database`** — connect a database with a login the person fills
   * in. `201 {connection_id}` and nothing else, like the token create;
   * no step-up and no `Set-Cookie`, for the same reasons. Refusals are the probe's, `429
   * rate_limited` past the Account's probe window.
   */
  @Post("connections/database")
  async connectDatabase(@Req() request: object, @Body() body: ConnectDatabaseDto): Promise<{ connectionId: string }> {
    const { scope, session } = requireAuthenticatedRequest(request);
    return this.#connect.firstConnect(scope, session?.accountId, body.sourceType, "active", () =>
      this.#connect.connectDatabase(scope, {
        sourceType: body.sourceType,
        config: body.config,
        typedName: body.typedName,
        database: {
          ...body.database,
          tls: { mode: body.database.tls.mode, ca: body.database.tls.ca },
        },
      }),
    );
  }

  /**
   * **`POST /api/dashboard/connections/:id/database`** — edit or repair a database login in place. `200 {connection_id}` and nothing else — nothing about the stored
   * login is served back, by this route or any other. No step-up, like its create sibling. Refusals are
   * the probe's, `invalid_transition` for a Connection that is being set up or has ended, `429
   * rate_limited` past the Account's probe window, shared with the create.
   */
  @Post("connections/:id/database")
  @HttpCode(200)
  async editDatabase(
    @Req() request: object,
    @Param("id") id: string,
    @Body() body: EditDatabaseDto,
  ): Promise<{ connectionId: string }> {
    const { scope } = requireAuthenticatedRequest(request);
    return this.#connect.editDatabase(scope, requireConnectionId(id), {
      password: body.password,
      tls: body.tls === undefined ? undefined : { mode: body.tls.mode, ca: body.tls.ca },
      sshUser: body.sshUser,
      sshHostKey: body.sshHostKey,
    });
  }

  /**
   * **`POST /api/dashboard/connections/:id/token`** — replace the credential of a Connection that
   * already exists. `200`, not Nest's default `201`: this creates nothing.
   *
   * Gated like its sibling — not at all — and as a **separate** entry, because they are
   * different acts: this one may not bind a new provider account, and it is the repair path a
   * `needs_reconnect` Connection needs.
   */
  @Post("connections/:id/token")
  @HttpCode(200)
  async reconnectWithToken(
    @Req() request: object,
    @Param("id") id: string,
    @Body() body: ReconnectWithTokenDto,
  ): Promise<{ connectionId: string }> {
    const { scope } = requireAuthenticatedRequest(request);
    return this.#connect.reconnectWithToken(scope, requireConnectionId(id), {
      token: body.token,
      confirmWebhookTakeover: body.confirmWebhookTakeover,
    });
  }

  @Put("connections/:id/config")
  async updateConfig(
    @Req() request: object,
    @Param("id") id: string,
    @Body() body: UpdateConnectionConfigDto,
  ): Promise<{ connection: ConnectionView }> {
    const { scope } = requireAuthenticatedRequest(request);
    return {
      connection: await this.#connect.updateConfig(scope, requireConnectionId(id), body.config, {
        confirmNarrowing: body.confirmNarrowing,
      }),
    };
  }

  /**
   * `?node=<id>&page_token=<t>`, both optional. Query keys are **not** run through the case edge —
   * `SnakeCaseToCamelCasePipe` touches bodies only — so they are read here exactly as the contract
   * spells them.
   */
  @Get("connections/:id/browse")
  async browse(
    @Req() request: object,
    @Param("id") id: string,
    @Query("node") node: string | undefined,
    @Query("page_token") pageToken: string | undefined,
  ): Promise<{
    nodes: readonly BrowseNodeView[];
    nextPageToken: string | null;
    unresolvable: readonly string[];
  }> {
    const { scope } = requireAuthenticatedRequest(request);
    // An omitted `node` asks for the roots; an empty one is the same request spelled badly, and
    // treating it as an id would ask a plugin to browse `""`.
    return this.#connect.browse(scope, requireConnectionId(id), node ? requireProviderNodeId(node) : null, pageToken || undefined);
  }

  // 200, not Nest's default 201: this creates nothing — the Connection already exists.
  @Post("connections/:id/reauthorize")
  @HttpCode(200)
  async reauthorize(
    @Req() request: object,
    @Res({ passthrough: true }) response: HttpResponse,
    @Param("id") id: string,
    @Body() body: ReauthorizeDto,
  ): Promise<{ authorizeUrl: string }> {
    const { scope } = requireAuthenticatedRequest(request);
    // The same binding `POST /api/dashboard/connections` writes, and for the same reason: a re-authorization is a
    // flow, and a flow belongs to the browser that started it.
    const { authorizeUrl, setCookie } = await this.#connect.reauthorize(
      scope,
      requireConnectionId(id),
      cookieHeaderOf(request),
      body.oauthClient,
    );
    response.setHeader("Set-Cookie", setCookie);
    return { authorizeUrl };
  }

  @Get("connections/:id/operation-permissions")
  operationPermissions(@Req() request: object, @Param("id") id: string) {
    return this.#connect.operationPermissions(requireSessionRequest(request).scope, requireConnectionId(id));
  }

  @Post("connections/:id/operation-permissions")
  @HttpCode(200)
  async upgradeOperationPermissions(@Req() request: object, @Res({passthrough: true}) response: HttpResponse, @Param("id") id: string, @Body() body: OperationPermissionUpgradeDto) {
    const result = await this.#connect.upgradeOperationPermissions(requireSessionRequest(request).scope, requireConnectionId(id), body.choices, cookieHeaderOf(request), body.oauthClient, body.token);
    if ("setCookie" in result) response.setHeader("Set-Cookie", result.setCookie);
    return "authorizeUrl" in result ? {authorizeUrl: result.authorizeUrl} : result;
  }

  /**
   * **The one disconnect**. Both efforts built one; this is the
   * survivor, because it is the one that answers what became of the grant — `provider_grant_remains`
   * and `provider_permissions_url` — rather than only that the row changed. The deletion underneath
   * is the same `ConnectionLifecycleService.disconnect` either way.
   *
   * `@Body()` is declared even though the body is empty, and that is the dashboard's contribution
   * kept intact: it is what puts `DisconnectConnectionDto` in front of the global validation pipe,
   * and therefore what makes `keep_files` a `400` rather than a field nobody reads.
   */
  @Post("connections/:id/disconnect")
  @HttpCode(200)
  async disconnect(
    @Req() request: object,
    @Param("id") id: string,
    @Body() _body: DisconnectConnectionDto,
  ): Promise<DisconnectView> {
    const { scope } = requireAuthenticatedRequest(request);
    return this.#connect.disconnect(scope, requireConnectionId(id));
  }
}

/**
 * Checked before it reaches SQL, exactly as `DevicesController.revoke` does it: `where id =
 * 'not-a-uuid'` is a Postgres type error, which would answer `500` to what is simply a request for
 * something that does not exist.
 */
export function requireConnectionId(id: string): string {
  if (!isUuid(id)) throw new ApiError(404, "not_found", "No such connection");
  return id;
}

/**
 * ⚠ **`?node` is a provider object id, and this is where that stops being a hope.**
 *
 * A plugin receives this value and puts it into a provider's own query language — Drive builds
 * `'<id>' in parents`, and the comment justifying the missing escaping there says *"Drive ids
 * contain no `'`"*. That is true of **ids**, and false of an arbitrary query parameter, which is
 * what this is until something checks. The impact is bounded (the query runs under the caller's own
 * credential over the caller's own Drive), so this is defence in depth rather than a hole being
 * closed — but the cheap half of the defence belongs at the edge, where *"is this even shaped like
 * an id"* can be asked once for every Source instead of once per plugin.
 *
 * The rule is deliberately about **shape, not syntax**: a provider object id is one opaque token.
 * Quotes, backslashes, whitespace and control characters are refused because no provider in the v1
 * catalog mints ids containing them, and 512 characters is far above the longest any of them
 * produces. It is not a substitute for escaping in the plugin, and the comment there still owes a
 * correction.
 *
 * `404` and not `400`: an id no provider could have minted is a node that does not exist, and the
 * answer to a request for something that does not exist should not be a lesson in our validation.
 */
function requireProviderNodeId(node: string): string {
  if (node.length > MAX_PROVIDER_NODE_ID_LENGTH || FORBIDDEN_IN_A_PROVIDER_ID.test(node)) {
    throw new ApiError(404, "not_found", "No such node");
  }
  return node;
}

const MAX_PROVIDER_NODE_ID_LENGTH = 512;

/** Quotes, a backslash, whitespace, a control character. No v1 provider mints an id holding one. */
const FORBIDDEN_IN_A_PROVIDER_ID = /["'`\\\s\u0000-\u001f\u007f]/;
