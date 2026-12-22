# Build and release Moat8 Data Vault clients

Use Node.js 24.22.1 or a later 24.x patch and pnpm 10.33.2. From the checkout root:

```sh
pnpm install --frozen-lockfile
```

Set `MOAT8_DEFAULT_SERVER_URL` to your server's origin to build it into a client. Its default is
`http://localhost:8080`. The desktop app also accepts these build settings in
`apps/desktop/.env` and shows a server selector by default. The CLI accepts `--base-url` or
`MOAT8_BASE_URL` at runtime. Installers and binaries can be distributed as files. Builds with no
release repository configured use manual updates.

## CLI

Build a standalone binary for the current macOS or Linux machine:

```sh
pnpm --filter @moat8/cli build:binary
```

Find the binary and its `.gz` archive in `apps/cli/dist/prod/bin/`. Copy or rename the executable to
`moat8` on your PATH. The target machine does not need Node.js. The build uses an ad-hoc signature
on macOS unless you supply `MOAT8_SIGN_IDENTITY`. To build all four targets (macOS and Linux, arm64
and x64), run `pnpm --filter @moat8/cli build:binary:prod` on a Mac. The script downloads and
checks the official Node runtimes.

Create a setup code in **Devices**, then enroll and sync:

```sh
export MOAT8_BASE_URL=https://vault.example.com
moat8 enroll M8-4F2K-9QX7-K4TP
moat8 watch
```

Replace the example setup code with the code from the dashboard. Use `moat8 install` to run the watch loop
as a background service.

### Publish the CLI

Create a public GitHub repository that you control for release assets. Authenticate `gh` with
write access to it. Set `MOAT8_CLI_RELEASES_REPO` to its `owner/repo`, and
`MOAT8_DEFAULT_SERVER_URL` to your own HTTPS origin. Install a Developer ID Application certificate
and its private key in your Mac's keychain. Set `MOAT8_SIGN_TEAM_ID` to your ten-character Apple
Team ID. If there are multiple Developer ID identities, set `MOAT8_SIGN_IDENTITY` to the name or
SHA-1 of the one to use.

The first release pins the exact designated requirement from the signed CLI binaries. Build and
extract it, review the `apps/cli/flavors.cjs` change, and commit that change in your source
repository before rebuilding.

```sh
pnpm --filter @moat8/cli release:build
pnpm --filter @moat8/cli release:requirement
# Review and commit the requirement before continuing.
pnpm --filter @moat8/cli release:all
```

`release:all` builds, validates, generates the feed and uploads the archives, `latest.json` and
`install.sh` to a versioned GitHub Release. Use a new version in `apps/cli/package.json` for each
later release. The release tooling checks the signatures and the pinned signing requirement before
publication. The client derives its feed and optional update policy from your release repository.
For a dashboard install link, set the server's `CLI_INSTALL_URL` to
`https://github.com/OWNER/REPO/releases/latest/download/install.sh`.

## Desktop

Build a local test package:

```sh
# On macOS, universal app and installers
pnpm --filter @moat8/desktop run pack --mac
pnpm --filter @moat8/desktop run dist --mac

# On Windows, x64 unpacked app and NSIS installer
pnpm --filter @moat8/desktop run pack --win
pnpm --filter @moat8/desktop run dist --win
```

`pack` produces the unpacked app. Run `dist` when you want an installer. Find the artifacts in
`apps/desktop/release/prod/macos/` and `apps/desktop/release/prod/windows/`. These are unsigned test
builds. Start the app, choose your server if needed, and paste a setup code from **Devices**.

### Publish the desktop app

Create a separate public GitHub repository you control for desktop releases. Copy
`apps/desktop/.env.example` to `apps/desktop/.env` on each build machine. Set
`MOAT8_DESKTOP_RELEASES_REPO` to its `owner/repo` and `MOAT8_DEFAULT_SERVER_URL` to your HTTPS
origin. Supply a `GH_TOKEN` with Contents read/write access to that repository. Keep credentials
in the environment or the ignored `.env` file.

On macOS, install a Developer ID Application certificate and its private key in your login keychain.
Select an identity with `MOAT8_SIGN_IDENTITY` if needed. Create a notarization profile in the
keychain with your App Store Connect key and set its name in `MOAT8_NOTARY_PROFILE`:

```sh
xcrun notarytool store-credentials vault-notary \
  --key /path/to/AuthKey.p8 --key-id YOUR_KEY_ID --issuer YOUR_ISSUER_UUID
pnpm --filter @moat8/desktop release:macos:doctor
```

Change the version in `apps/desktop/package.json` and build both platforms from the same commit
with the same release repository. Run on macOS:

```sh
pnpm --filter @moat8/desktop release:macos:all
```

This produces a signed, notarized universal build and stages its DMG, ZIP and update metadata.
On Windows, run:

```powershell
pnpm --filter @moat8/desktop release:windows:doctor
pnpm --filter @moat8/desktop release:windows:all
```

The Windows command builds and stages an unsigned x64 NSIS installer and its update metadata.
Windows may show a SmartScreen prompt. The first platform upload creates a draft and the second
publishes it once both asset sets are present. If both uploads succeeded and only the final
publication failed, run `release:macos:finalize` or `release:windows:finalize` for that version.

The packaged app reads updates from your release repository. Set `DESKTOP_RELEASES_REPO` on
your server to the same `owner/repo` to serve dashboard download links. The CLI and desktop
repos can each serve an optional `policy.json` on their `main` branch.
