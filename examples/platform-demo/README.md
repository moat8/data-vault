# Local Platform API demo

A standalone Node.js backend and one small web page. Connect an owner's Vault through real
Authorization Code + S256 PKCE consent, inspect Connections, mint a Setup code, and redeem it
for a show-once Device token. No dependencies, build step, database, or file downloads.

## Run

Use the repository's Node 24 version. Start the Moat8 API and dashboard first, with its OAuth
issuer configured (`OAUTH_JWKS`); see [Platform applications](../../apps/api/README.md#platform-applications) in the API README and
the [Platform API spec](../../apps/api/openapi/platform-api.json).

The demo needs an HTTPS callback: the Platform registry rejects plain HTTP even on localhost.
If you already have a trusted localhost certificate, use its paths below. Otherwise, with
[mkcert](https://github.com/FiloSottile/mkcert) installed:

```sh
mkcert -install
mkcert -cert-file /tmp/moat8-demo-localhost.pem \
  -key-file /tmp/moat8-demo-localhost-key.pem localhost 127.0.0.1
```

Register the demo application in the same Moat8 environment you will connect to. These are
operator commands, run with that environment's API configuration and database access:

```sh
pnpm --filter @moat8/api apps create --name 'Local Platform demo'
pnpm --filter @moat8/api apps callbacks add \
  --client APPLICATION_UUID --url https://localhost:5188/oauth/callback
```

Save the returned client id and show-once secret, then, from the repository root:

```sh
cp examples/platform-demo/.env.example examples/platform-demo/.env
```

Edit that ignored `.env`:

```dotenv
MOAT8_ORIGIN=http://localhost:5173
MOAT8_CLIENT_ID=APPLICATION_UUID
MOAT8_CLIENT_SECRET=THE_SHOW_ONCE_SECRET
DEMO_ORIGIN=https://localhost:5188
DEMO_HTTPS_CERT=/tmp/moat8-demo-localhost.pem
DEMO_HTTPS_KEY=/tmp/moat8-demo-localhost-key.pem
```

`MOAT8_ORIGIN` is the public origin serving both the dashboard and `/api`, without a path. For
a remote server, use its configured origin and credentials registered there. An application registered in your local database cannot authenticate there.

```sh
pnpm demo:platform
```

Open **https://localhost:5188**, choose the scopes and click **Connect Moat8**. Sign in with
any Account through the Moat8 dashboard and explicitly approve access. After returning, inspect
Connections or create a Device token. Use **Disconnect and revoke Devices** before connecting another Account;
that action revokes the entire authorization and its associated Application Devices.

The callback must exactly match `DEMO_ORIGIN` + `/oauth/callback` in the registration. Keep the
same browser hostname throughout. For a local HTTPS Moat8 server, Node also needs to trust its CA:
set `NODE_EXTRA_CA_CERTS` to the CA's public certificate (mkcert: `mkcert -CAROOT`, then
`rootCA.pem` in that directory). Never disable TLS verification. Certificate paths must be
absolute: env files do not expand `~` or `$HOME`.

If a local TLS proxy already serves `DEMO_ORIGIN`, leave both certificate variables unset;
the demo then listens on loopback HTTP at that origin's port for the proxy to forward to.

## Device parameters

The page exposes every configurable parameter this flow accepts:

| Step | Parameter | Meaning |
| --- | --- | --- |
| Authorize | `connections:read`, `devices:create` | Choose either or both OAuth scopes. |
| Setup code | `device_name` | Optional display name, normalized to at most 80 characters. Blank uses the name sent at redeem. |
| Redeem | `code` | The one-use Setup code, prefilled from the preceding step; editable to try a different code. |
| Redeem | `device_name` | Required client name, 1–120 characters; the Setup code's name takes precedence if set. |
| Redeem headers | `client_name`, `client_version`, `platform` | Optional reported metadata, forwarded as `x-moat8-client-name`, `x-moat8-client-version`, `x-moat8-client-platform`; limits 80/40/60 characters. |

Application Setup codes always cover **all current and future Connections**. The Platform API
does not accept source selection, file filters, a token lifetime, or a Device kind/origin selector.
The Device inherits its kind and authorization from the Setup code. Client metadata is optional;
leave it blank for an external client without first-party version headers.

## Credentials and lifetime

Client secrets and OAuth access/refresh tokens stay in backend memory. Each browser gets its own
HttpOnly session cookie and authorization. Refresh is serialized per session because reuse of a
spent refresh token revokes the entire authorization. The Device token is deliberately displayed
in the browser for copying; the demo does not persist it. Reloading loses that displayed token.

This is a local demo. Restarting the backend or expiring its local session loses OAuth credentials
without revoking server-side access or previously created Devices. Disconnect before stopping,
or revoke later in Moat8 **Settings → Applications**. OAuth token expiry and Dashboard logout do
not revoke a Device. Separate browser sessions authorizing the same Account/application share
one authorization episode; disconnecting any of them revokes that episode and all its Devices.

## Check

```sh
pnpm test:platform-demo
```

Tests use the actual local HTTP handler and a fake Moat8 transport. A real Moat8 sign-in still
requires a running server, a registered application, and a trusted HTTPS callback.
