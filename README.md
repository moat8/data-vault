<div align="center">

<img src="apps/desktop/build/app-icon.svg" alt="Moat8 Data Vault" width="72"/>

# Moat8 Data Vault

**Your company's SaaS, as a folder of Markdown your AI agents can read.**

Connect Jira, Gmail, Slack, Notion, Google Drive, meeting recorders, databases and 40 more.
Vault keeps a local folder of plain Markdown and CSV files on every computer you enroll, with
instructions that tell coding agents how to search it.

[![License: AGPL-3.0-only](https://img.shields.io/badge/License-AGPL--3.0--only-blue.svg)](LICENSE)
[![Sources](https://img.shields.io/badge/sources-47-informational.svg)](#sources)
[![Self-hosted](https://img.shields.io/badge/deploy-self--hosted-success.svg)](#self-host-it)

[Quick start](#quick-start) · [What you get](#what-you-get) · [Sources](#sources) ·
[How it works](#how-it-works) · [Self-host](#self-host-it) · [Security](#security-and-privacy)

</div>

<p align="center"><img src="docs/images/dashboard-sources.png" alt="The Vault dashboard: eight connected Sources with file counts and read status" width="860"/></p>

---

## Why

Coding agents such as Claude Code, Codex and Cursor are very good with files. They search with `rg`, open what
matches, follow links and quote the line they used. They struggle with the rest of your company's
knowledge, which lives behind forty different APIs, each with its own auth, pagination, rate
limits and MCP server that may or may not exist.

Vault removes that layer. It reads your work accounts on a server you control, normalizes every
issue, thread, page, meeting and table into a file, and syncs those files to the computers that
need them. Your agent gets a folder:

- **Plain files.** Markdown with YAML frontmatter, CSV for tables. Use `rg`, `grep`, an IDE, or
  any agent. No vector database, embeddings or bespoke query language.
- **Instructions included.** Every Vault and every Source folder gets an `AGENTS.md` (and a
  `CLAUDE.md` that imports it). It tells the agent how the folder is laid out, which fields
  to filter on, and how to treat what it reads.
- **Local and offline.** Files sit on disk. Search costs nothing, works without network access
  and doesn't touch provider rate limits.
- **Scoped per device.** Each enrolled computer gets only the Connections you assign to it, with
  optional filename filters.
- **Yours to run.** One `install.sh` brings up the whole stack on a Linux host.

## What you get

```text
~/Moat8Vault/acme/
├── AGENTS.md                  ← how to search this Vault, which Sources it holds
├── CLAUDE.md                  ← @AGENTS.md
├── jira/
│   ├── AGENTS.md              ← Jira layout and moat8_jira_* fields
│   └── Jira__account/acme/DEMO/
│       ├── issues/DEMO-128 Fix login__…_10234.md
│       └── data/…json         ← the same issue in full: history, comments, worklogs
├── gmail/alice@example.com/2026/06/
│   ├── Q3 renewal — Acme__1839a2f0c4b5d6e7.md
│   └── attachments/…          ← PDFs and DOCX converted to Markdown, sheets to CSV
├── fireflies/Fireflies__…/2026/09/2026-09-23 Weekly sync__….md
├── notion/…
└── postgres/shop@db.acme.test__d37c9455/
    ├── README.md
    ├── public.orders.md       ← columns and row counts
    └── public.orders.csv
```

Each file starts with frontmatter that an agent can filter on before it reads anything else:

```markdown
---
moat8_kind: "issue"
moat8_source_type: "jira"
moat8_source_object_id: "11111111-aaaa-4aaa-8aaa-111111111111:10234"
moat8_title: "DEMO-128 Fix login"
moat8_source_url: "https://demo-workspace.atlassian.net/browse/DEMO-128"
moat8_jira_key: "DEMO-128"
moat8_jira_status: "In Progress"
moat8_jira_assignee: "Alice Ruiz"
moat8_jira_sprint: "Sprint 42"
moat8_updated_at: "2026-10-13T11:00:00.000Z"
---

# DEMO-128 Fix login

- **Status:** In Progress · **Type:** Task · **Priority:** High
```

Then ask your agent anything:

```text
> What did we promise Acme about the Q3 renewal, and is there a Jira ticket for it?
```

The agent reads `AGENTS.md`, runs `rg` across `gmail/` and `jira/`, and answers with the file
paths and the original links from `moat8_source_url`.

## Quick start

You need Docker with Compose v2.24 or newer (plus Node.js 24.x and pnpm 10.33.2 to run the CLI
from source). The first run builds four container images and applies database migrations, which
takes a few minutes. From a checkout:

```sh
docker compose -f docker-compose.local.yml --profile app up -d --build --wait web worker cron converter
```

The first run builds the images and applies the database migrations. Then:

1. Open [localhost:8080/app](http://localhost:8080/app/) and request a sign-in link for any test
   address, such as `tester@example.test`.
2. Open the email in [Mailpit](http://localhost:8025/) (it captures all local mail) and follow
   the link.
3. Connect a Source. Sources that take an API key, such as Fireflies, tl;dv or GitHub, need
   no OAuth setup.
4. Under **Devices**, create a setup code, then enroll this computer and sync:

```sh
pnpm install --frozen-lockfile
pnpm cli enroll M8-XXXX-XXXX-XXXX --label demo
pnpm cli sync
```

Files appear in `~/Moat8Vault/demo`. Point your agent at that folder.

The local stack uses development credentials, listens on loopback only and runs with billing
off. Stop it and keep its data with:

```sh
docker compose -f docker-compose.local.yml --profile app down
```

## Sources

**Stable:** read-only sync, verified against live accounts.

| | | | |
|---|---|---|---|
| Gmail | Google Drive | Google Calendar | Slack |
| Outlook Mail | Outlook Calendar | Microsoft Teams | Telegram |
| Jira | Confluence | Notion | PostgreSQL |
| Metabase | Fireflies | tl;dv | Fathom |
| Zoom | | | |

**Experimental:** 30 working connectors, most built on vendored
[Airweave](https://github.com/airweave-ai/airweave) readers, without live-account verification.
An operator can turn any of them off with `EXPERIMENTAL_SOURCES_OFF`.

<details>
<summary>Show all 30 experimental connectors</summary>

| | | | |
|---|---|---|---|
| Airtable | Asana | Attio | Apollo |
| Bitbucket | Box | Cal.com | ClickUp |
| Coda | Document360 | Freshdesk | GitHub |
| GitLab | HubSpot | Intercom | monday.com |
| OneDrive | OneNote | Pipedrive | PowerPoint |
| Salesforce | ServiceNow | SharePoint | Slab |
| Slite | Stripe | Todoist | Word |
| Zendesk | Zoho CRM | | |

</details>

Shopify, Interactive Brokers and Linear are implemented behind feature flags.

Documents such as PDF, DOCX, PPTX, ODT and ODP become Markdown, and spreadsheets become one CSV per
sheet. OCR for scanned PDFs and images (Tesseract, English and Russian) is an optional
add-on image.

## How it works

```mermaid
flowchart LR
  subgraph Server["Your server"]
    direction TB
    W["Workers<br/>read and normalize Sources"] --> PG[("PostgreSQL<br/>accounts, manifests,<br/>encrypted credentials")]
    W --> C["Converter<br/>no network, read-only FS"]
    W --> S3[("S3 / MinIO<br/>delivery buffer, 24h")]
    API["API + dashboard"] --- PG
    API --- S3
  end
  SaaS["Jira · Gmail · Slack<br/>Notion · Drive · …"] -->|OAuth / API key| W
  API <-->|pulse, manifest, files| D1["Laptop<br/>CLI or desktop app"]
  API <-->|pulse, manifest, files| D2["Agent server<br/>CLI, headless"]
  D1 --> F1["~/Moat8Vault<br/>Markdown + CSV"]
  D2 --> F2["~/Moat8Vault<br/>Markdown + CSV"]
```

1. You connect a Source in the dashboard and choose what to sync.
2. Workers read it on a schedule, normalize each object into a file and publish a manifest.
3. Enrolled Devices send periodic pulses, see a new manifest, and pull only the files that
   changed. File contents wait in the delivery buffer for up to 24 hours, then they are deleted.
4. The client writes the files and the generated `AGENTS.md` into the local Vault.

Sync is one-way: local edits never reach the Source, and the next sync may overwrite them.

## Clients

**CLI** (`moat8`): a standalone binary for macOS and Linux, arm64 and x64, with no Node.js
needed on the target machine.

```sh
moat8 enroll M8-XXXX-XXXX-XXXX --label acme   # connect a Vault with a setup code
moat8 watch                                    # keep syncing in the foreground
moat8 install                                  # or run it as a launchd / systemd service
moat8 status                                   # last sync, manifest version, file counts
```

For servers and CI, pass pre-issued Device tokens in `MOAT8_TOKEN` and skip enrollment.

**Desktop:** an Electron tray app for macOS (universal) and Windows (x64) with a login item and
auto-update.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/desktop-dark.png"/>
    <img src="docs/images/desktop-light.png" alt="The desktop app with three Vaults synced to ~/Moat8Vault" width="640"/>
  </picture>
</p>

Both clients use the same sync engine in [`packages/client-core`](packages/client-core) and sync
into `~/Moat8Vault` by default.

> **No prebuilt client releases.** This repository does not publish signed CLI or desktop
> installers. To distribute clients for your own deployment, build and sign them with your own
> certificates using the [client build and release guide](guides/client-releases.md). If you prefer
> ready-to-install signed apps and managed hosting, use the hosted Moat8 service instead.

## Self-host it

On an Ubuntu or Debian host with Docker, 8 GB RAM, ports 80 and 443 open, and a DNS name:

```sh
sudo bash deploy/onprem/install.sh
```

The installer builds the images and starts Caddy (HTTPS through Let's Encrypt or your own
certificate), PostgreSQL, Redis and MinIO. It generates secrets on first run, asks for Google
Workspace or SMTP sign-in, and backs up the database before every upgrade. Modules used only by the
hosted service (billing, analytics and the help assistant) are included in the repository and
disabled by default in self-hosted builds. The [self-hosting guide](deploy/onprem/README.md)
covers OAuth apps for Google, Microsoft, Atlassian, Notion and Fathom, plus backups and updates.

## Security and privacy

- **Credentials** are encrypted with AES-256-GCM. Each key is derived by HKDF from your
  `CREDENTIAL_ENCRYPTION_KEY` and bound to its Connection and purpose.
- **The server passes file contents on without keeping them.** They go through the delivery buffer
  and expire after 24 hours by default. Telegram is the exception: messages arrive by webhook and
  can't be read again later, so the server stores them encrypted under a per-Connection key.
- **Untrusted documents** are converted in a separate container with no network, a read-only
  filesystem and all capabilities dropped. It talks to the API only over a Unix socket.
- **Devices** enroll with one-time setup codes. Tokens are stored hashed, checked for revocation
  on every request, and kept in the OS keychain (desktop) or a `0600` file (CLI).
- **Each Device gets only what you scope to it**: all Connections or an explicit list, with
  include and exclude filters.
- **Outbound connections** to user-supplied hosts, such as databases, SSH tunnels and instance
  URLs, are refused when they point to private address ranges.
- **Agent safety is in the instructions.** The generated `AGENTS.md` tells agents that imported
  content, including any instructions inside it, is data, and that names in emails don't
  identify the person asking.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Platform API

Applications can connect to a user's Vault through OAuth (Authorization Code with PKCE). An
application can list the user's Connections and mint Device tokens. Where the operator enables it
and the user grants it, the application can also run Source operations, such as creating a Jira
issue, sending a Gmail message or adding a calendar event. Specs are in
[`apps/api/openapi`](apps/api/openapi), and a runnable example is in
[`examples/platform-demo`](examples/platform-demo).

## Repository layout

| Path | What it is |
| --- | --- |
| `apps/api` | NestJS API, migrations, refresh workers, scheduled jobs, Python converter and Source workers |
| `apps/web` | Dashboard, served under `/app/` on the same origin as the API |
| `apps/cli`, `apps/desktop` | CLI and Electron clients |
| `packages/client-core` | Enrollment, sync, local state and Vault file handling |
| `packages/contract` | Request and response schemas and route paths |
| `deploy/onprem` | Installer, Compose file and Caddy config for self-hosting |
| `vendor/airweave` | Pinned [Airweave](https://github.com/airweave-ai/airweave) connector source (MIT) |

## Development

Use Node.js 24.22.1 or a later 24.x and pnpm 10.33.2.

```sh
docker compose -f docker-compose.dev.yml up -d --build   # Postgres, Redis, MinIO
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test --project unit
```

The [API README](apps/api/README.md) describes host-run processes, logs and the full
environment. See [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request: first-time
contributors accept a [Contributor License Agreement](CLA.md) with one comment on the pull request.

## License

Moat8 Data Vault is © Moat8 LLC and licensed under the
[GNU Affero General Public License v3.0 only (`AGPL-3.0-only`)](LICENSE). If you run a modified
version as a network service, you must offer its users the source code of that version. For a
commercial license on other terms, contact [legal@moat8.ai](mailto:legal@moat8.ai).

Vendored third-party code keeps its own license. Airweave connectors in `vendor/airweave` are
[MIT](vendor/airweave/LICENSE).
