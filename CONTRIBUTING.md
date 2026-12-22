# Contributing

Thanks for helping improve Moat8 Data Vault. Bug reports, new Sources, fixes to existing
connectors and documentation are all welcome.

## Before you start

- **Bugs:** open an issue with the Source, what you expected, what happened, and the request ID
  from the error, if there was one. Never paste credentials, tokens or synced file contents.
- **New Sources or larger changes:** open an issue first, so we can agree on the approach
  before you write the code.
- **Security issues:** don't open a public issue. Follow [SECURITY.md](SECURITY.md).

## Development

Use Node.js 24.22.1 or a later 24.x and pnpm 10.33.2.

```sh
docker compose -f docker-compose.dev.yml up -d --build
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test --project unit
```

Integration tests need the database from `docker-compose.dev.yml`:

```sh
pnpm test --project integration
```

The [API README](apps/api/README.md) covers host-run processes, migrations and logs.

## Pull requests

- Keep each pull request to one change, and include tests for it.
- A new or changed Source needs a golden file in `apps/api/test/golden/<source>/` showing
  the Markdown it produces.
- Run `pnpm typecheck` and `pnpm test --project unit` before you push.
- Write commit messages in the imperative mood, such as "Add Linear comments to issue files".

## Contributor License Agreement

Before we can merge your first pull request, you need to accept the
[Contributor License Agreement](CLA.md). A bot asks you to do this on the pull request. You reply
with one comment, once, and the agreement covers all your future contributions.

The CLA lets Moat8 LLC distribute your contribution under the [AGPL-3.0](LICENSE), like the rest
of the project, and also under other terms, including commercial licenses. You keep the copyright
in your contribution and can use it however you like.
