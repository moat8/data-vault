# Self-host Moat8 Data Vault

Use a Linux host running Ubuntu or Debian with Docker Engine, Docker Compose v2.24 or newer,
at least 8 GB of RAM, and free ports 80 and 443. The host needs a DNS name such as
`vault.example.com` and outbound access to download build dependencies and reach the Sources you
enable.

## Install from source

Keep the checkout in a directory you can administer. The installer builds the application images
and starts Caddy, PostgreSQL, Redis and MinIO. It generates the local database and encryption
secrets on first install and keeps them on subsequent runs.

1. Point your DNS name at the host. Caddy can obtain a certificate if public DNS and inbound ports
   80 and 443 reach it. For your own certificate, create `deploy/onprem/certs` and put
   the full chain in `cert.pem` and the private key in `key.pem`. The Devices and browsers
   connecting to the server must trust its certificate authority.
2. Run the installer from the checkout root:

   ```sh
   sudo bash deploy/onprem/install.sh
   ```

3. Choose Google Workspace or SMTP email-link sign-in. With SMTP sign-in, anyone who can reach the
   dashboard and receive a link at the email address they enter can create an account. Restrict
   network access to the intended users.
4. Open `https://vault.example.com/` using your domain. Sign in, connect a Source, then use
   **Devices** to create a setup code. Follow the [client guide](../../guides/client-releases.md)
   to build and configure a Device for this server.

For email-link sign-in, provide your SMTP host, port, sender and, when required, a username and
password. Port 465 uses implicit TLS. Other ports use STARTTLS. Google sign-in can also use this
SMTP configuration for email links.

### Google Workspace sign-in and Sources

Register a Web application OAuth client in your Workspace's Google Cloud project. Enable the
Drive, Gmail and Calendar APIs. Set the OAuth audience to **Internal** if sign-in should be limited
to your Workspace. Register both redirect URIs with your own domain:

```text
https://vault.example.com/api/auth/google/callback
https://vault.example.com/api/oauth/callback
```

The sign-in scopes are `openid`, `email` and `profile`. For Google Sources, configure the
`https://www.googleapis.com/auth/drive.readonly`, `https://www.googleapis.com/auth/gmail.readonly`
and `https://www.googleapis.com/auth/calendar.readonly` scopes. Enter the client ID and secret
when the installer asks. The installer uses the same client for sign-in and the Google Sources.

### Other options

- The installer can configure OAuth for Jira, Microsoft, Notion and Fathom. Register
  `https://vault.example.com/api/oauth/callback` with each provider. For Microsoft's admin-consent
  flow, also register `https://vault.example.com/api/oauth/microsoft/admin-consent`.
- For other API options, see the [environment example](../../apps/api/.env.example). Put extra
  settings in `deploy/onprem/.env.operator` with mode `0600`. Compose loads it after the
  installer's `.env`. Deployment values set in Compose itself, including the public HTTPS origin
  and the disabled billing switch, take precedence.
- Enter your CLI installer HTTPS URL and desktop release repository if you want the dashboard's
  built-in client download links to work. With both left empty, distribute binaries from the
  [client guide](../../guides/client-releases.md) directly.
- If you build and distribute your own registry images, extract your installation package
  alongside its `VERSION` file. Set `MOAT8_REGISTRY` to the registry namespace holding
  `moat8-api`, `moat8-web` and `moat8-converter`, and `MOAT8_MINIO_IMAGE` to a fully qualified
  image with both `minio` and `mc`. The installer pulls these images using Docker's configuration.

## Operate the server

Run Compose commands from `deploy/onprem`. Use `sudo docker compose ps -a` and
`sudo docker compose logs --tail 50 migrate api edge` to check startup.
`sudo docker compose down` stops the server and keeps data.

Protect and back up `.env`, `.env.operator` if used, custom TLS files and the PostgreSQL database.
Losing the credential encryption key makes stored Source credentials unreadable. To update a source
install, check out the desired commit in the same directory and run the installer again.
It saves a database dump to `deploy/onprem/backups/` before a version change and applies forward
migrations when starting the new image. Keep a matching backup and configuration for rollback.
