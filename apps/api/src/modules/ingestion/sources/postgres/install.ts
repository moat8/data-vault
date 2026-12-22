import type { SourceInstallGuideWire } from "@moat8/contract";

/** PostgreSQL's guide, served beside the database form. */
export const POSTGRES_INSTALL: SourceInstallGuideWire = {
  heading: "Connect PostgreSQL",
  lede: "Connect directly with TLS, or through an SSH tunnel. PostgreSQL 12 or later is required.",
  app_url: null,
  steps: [
    {
      text: "**Enter your database details.** Fill in the host, port, database, user and password. You can paste a PostgreSQL URL, JDBC URL or libpq string into **Host**. SSH is configured separately.",
      link: null,
      warning: {
        title: "",
        body: "We recommend a separate user with permission to read only the tables and columns you want Moat8 to access.",
      },
      note: null,
      copyable: null,
    },
    {
      text:
        "**Choose how to connect.**\n\n**Direct with TLS.** Use a public database address. Keep **Verify certificate and host name** selected; standard trusted CAs are used by default. Enable **Use a custom CA** if your provider requires one.\n\n**SSH tunnel.** Enter the public SSH host, port and user; follow the key instructions below. The SSH server can also host the database. Set the database **Host** as seen from the SSH server, e.g. localhost. TLS is optional here.",
      link: null,
      warning: null,
      note: {
        text: "**No TLS** is available only through SSH. SSH encrypts traffic to the SSH server; the onward connection to the database is unencrypted.",
        copyable: null,
      },
      copyable: null,
    },
  ],
  // Required by the contract; this connect path does not return token_missing_scopes.
  missing_grants_repair: "Give the database user permission to read the tables and columns you want Moat8 to access.",
  credential_label: "Password",
  credential_hint: "The password of your database user.",
  read_only_note: "Moat8 only reads, in read-only transactions. The database user's permissions determine what it can access.",
};
