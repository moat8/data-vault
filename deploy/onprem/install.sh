#!/usr/bin/env bash
# Installs, reconfigures or updates Moat8 Data Vault on this server — README.md is the procedure.
#
#   sudo /opt/moat8/install.sh
#
# Run it again to change an answer, and after unpacking a newer package into /opt/moat8 to update.
# Every question can be answered ahead by an environment variable of the same name; that is also
# how an unattended install works (README.md § Unattended install). "-" removes an earlier answer.
set -euo pipefail

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ENV_FILE=$DIR/.env
SOURCE_DIR=$(cd "$DIR/../.." && pwd)

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }

compose() { docker compose --project-directory "$DIR" -f "$DIR/docker-compose.yml" "$@"; }

# What .env already holds for a key, else the fallback: secrets are kept, earlier answers offered again.
# A value with a quote in it is double-quoted, with \ " and $ escaped [write_env].
previous() {
  local value=""
  [ ! -f "$ENV_FILE" ] || value=$(sed -n -e "s/^$1='\(.*\)'\$/\1/p; t" \
    -e "s/^$1=\"\(.*\)\"\$/\1/; T; s/\\\\\(.\)/\1/g; p" "$ENV_FILE" | tail -n 1)
  printf '%s' "${value:-${2:-}}"
}

# ask VAR "question" [fallback] [secret]: a preset variable wins, then the answer, then .env, then the fallback.
# "-", preset or answered, leaves it empty.
ask() {
  local var=$1 question=$2 default secret=${4:-} answer
  if [ -z "${!var:-}" ]; then
    default=$(previous "$var" "${3:-}")
    if [ -t 0 ]; then
      if [ -n "$secret" ]; then
        read -rsp "$question${default:+ [Enter keeps the current one]}: " answer
        echo
      else
        read -rp "$question${default:+ [$default]}: " answer
      fi
    fi
    printf -v "$var" '%s' "${answer:-$default}"
  fi
  [ "${!var}" != - ] || printf -v "$var" '%s' ""
}
require() { [ -n "${!1:-}" ] || die "$1 is required: $2"; }

# Generated once and then kept: a new CREDENTIAL_ENCRYPTION_KEY loses every stored connection, a new
# POSTGRES_PASSWORD no longer opens the database that exists. Hex, so it needs no escaping in a URL.
secret() { printf -v "$1" '%s' "$(previous "$1" "$(od -An -vtx1 -N"$2" /dev/urandom | tr -d ' \n')")"; }

preflight() {
  . /etc/os-release 2>/dev/null || die "this installer runs on Ubuntu or Debian."
  case $ID in
    ubuntu | debian) ;;
    *) die "Ubuntu and Debian are supported; this server runs $PRETTY_NAME." ;;
  esac
  [ "$(id -u)" = 0 ] || die "run it as root: sudo $0"
  local memory_kb; memory_kb=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)
  [ "$memory_kb" -ge 7500000 ] || warn "this server has $((memory_kb / 1048576)) GB of memory; 8 GB is the minimum."
  docker compose version >/dev/null 2>&1 || die "Docker with the Compose plugin is missing: README.md § Prepare the server."
  local root; root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null) || die "Docker is installed but not running: systemctl start docker"
  local free_kb; free_kb=$(df -Pk "$root" | awk 'NR == 2 { print $4 }')
  [ "$free_kb" -ge 20000000 ] || warn "only $((free_kb / 1048576)) GB are free in $root, where Docker keeps Moat8's data."
  # Free, or already held by this stack's edge.
  if [ -z "$(compose ps -q edge 2>/dev/null)" ]; then
    if ! command -v ss >/dev/null; then
      warn "'ss' (package iproute2) is missing, so nobody checked that ports 80 and 443 are free."
    elif ss -Hltn '( sport = :80 or sport = :443 )' | grep -q .; then
      die "ports 80 and 443 must be free for Moat8, and something already listens on them."
    fi
  fi
}

configure() {
  say "Domain and certificate"
  ask MOAT8_DOMAIN "Domain people will open, e.g. vault.example.com"
  MOAT8_DOMAIN=${MOAT8_DOMAIN,,}
  [[ $MOAT8_DOMAIN =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]] || die "\"$MOAT8_DOMAIN\" is not a domain name."
  ask MOAT8_TLS "Certificate: 'letsencrypt' if the domain is public and ports 80 and 443 reach this server from the internet, otherwise 'files'" letsencrypt
  case $MOAT8_TLS in
    letsencrypt)
      ask MOAT8_ACME_EMAIL "Email for Let's Encrypt notices"
      require MOAT8_ACME_EMAIL "Let's Encrypt needs a contact address."
      ;;
    files)
      [ -s "$DIR/certs/cert.pem" ] && [ -s "$DIR/certs/key.pem" ] ||
        die "put the certificate (full chain) in $DIR/certs/cert.pem and its key in $DIR/certs/key.pem, then run this again."
      chmod 600 "$DIR/certs/key.pem"
      ;;
    *) die "the certificate must be 'letsencrypt' or 'files'." ;;
  esac

  say "How people sign in"
  ask MOAT8_SIGN_IN "'google' for Google Workspace accounts, 'email' for a link sent by your SMTP server" google
  case $MOAT8_SIGN_IN in
    google)
      say "Google OAuth client (README.md § Create the Google OAuth client)"
      ask GOOGLE_OIDC_CLIENT_ID "Client ID"
      require GOOGLE_OIDC_CLIENT_ID "with 'google', Moat8 does not start without it."
      ask GOOGLE_OIDC_CLIENT_SECRET "Client secret" "" secret
      require GOOGLE_OIDC_CLIENT_SECRET "with 'google', Moat8 does not start without it."
      # One client signs people in and reads Drive, Gmail and Calendar: a supported configuration
      # (apps/api/src/platform/config/config.schema.ts, GOOGLE_SOURCE_CLIENT_ID).
      GOOGLE_SOURCE_CLIENT_ID=$GOOGLE_OIDC_CLIENT_ID
      GOOGLE_SOURCE_CLIENT_SECRET=$GOOGLE_OIDC_CLIENT_SECRET
      say "Sign-in by email link as well (optional; '-' removes an earlier answer)"
      ask SMTP_HOST "SMTP server, Enter to skip"
      ;;
    email)
      if [ -n "$(previous GOOGLE_OIDC_CLIENT_ID)" ]; then
        warn "switching to 'email' removes the Google client: Google sign-in stops, and Drive, Gmail and Calendar connections stop updating."
        ask MOAT8_DROP_GOOGLE "Type 'yes' to switch"
        [ "$MOAT8_DROP_GOOGLE" = yes ] || die "Google is kept. To switch without questions, set MOAT8_DROP_GOOGLE=yes."
      fi
      # Not asked, so not written: a server switched from 'google' stops offering Google.
      GOOGLE_OIDC_CLIENT_ID= GOOGLE_OIDC_CLIENT_SECRET= GOOGLE_SOURCE_CLIENT_ID= GOOGLE_SOURCE_CLIENT_SECRET=
      say "Your SMTP server, which mails the sign-in links"
      ask SMTP_HOST "SMTP server, e.g. smtp.example.com"
      require SMTP_HOST "with 'email', nobody can sign in without it."
      ;;
    *) die "sign-in must be 'google' or 'email'." ;;
  esac
  # Cleared with the question that owns them, so neither a preset nor an old answer outlives it.
  if [ -n "$SMTP_HOST" ]; then
    ask SMTP_PORT "SMTP port: 465 for SSL, any other for STARTTLS (unencrypted SMTP is not supported)" 587
    ask SMTP_USER "SMTP user, Enter if the server needs none"
    if [ -n "$SMTP_USER" ]; then
      ask SMTP_PASSWORD "SMTP password" "" secret
      require SMTP_PASSWORD "the server refuses an SMTP user without its password."
    else
      SMTP_PASSWORD=
    fi
    ask MAIL_FROM "Sender, an address your SMTP server lets you send from" "Moat8 <no-reply@$MOAT8_DOMAIN>"
  else
    SMTP_PORT= SMTP_USER= SMTP_PASSWORD= MAIL_FROM=
  fi

  say "Jira, Microsoft, Notion and Fathom (optional): OAuth apps with the redirect URI https://$MOAT8_DOMAIN/api/oauth/callback"
  say "Microsoft's app also needs the redirect URI https://$MOAT8_DOMAIN/api/oauth/microsoft/admin-consent"
  local name id secret
  for name in Jira Microsoft Notion Fathom; do
    id=${name^^}_SOURCE_CLIENT_ID secret=${name^^}_SOURCE_CLIENT_SECRET
    ask "$id" "$name client ID, Enter to skip"
    [ -n "${!id}" ] || { printf -v "$secret" '%s' ""; continue; }
    ask "$secret" "$name client secret" "" secret
    require "$secret" "the server refuses a $name client ID without its secret."
  done

  say "Client downloads (optional)"
  ask CLI_INSTALL_URL "HTTPS URL of your CLI installer, Enter to skip"
  ask DESKTOP_RELEASES_REPO "Desktop release repository (owner/repo), Enter to skip"
  [[ -z $CLI_INSTALL_URL || $CLI_INSTALL_URL == https://* ]] ||
    die "CLI_INSTALL_URL must start with https://."
  [[ -z $DESKTOP_RELEASES_REPO || $DESKTOP_RELEASES_REPO =~ ^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$ ]] ||
    die "DESKTOP_RELEASES_REPO must be a GitHub owner/repo."
}

# Before an update, while .env still names the running version: migrations only go forward, so going
# back means restoring this dump. A stopped stack is dumped too: its database is started for it.
backup() {
  local old; old=$(previous MOAT8_VERSION)
  [ -n "$old" ] && [ "$old" != "$MOAT8_VERSION" ] || return 0
  docker volume inspect moat8_postgres >/dev/null 2>&1 || return 0 # named after `name: moat8`
  mkdir -p "$DIR/backups"
  local file; file=$DIR/backups/moat8-$old-$(date +%Y%m%d-%H%M%S).sql.gz
  say "Saving the database before updating from $old to $MOAT8_VERSION"
  compose up -d --no-recreate --wait postgres &&
    compose exec -T postgres pg_dump -U moat8 moat8 | gzip >"$file" ||
    { rm -f "$file"; die "the database backup failed; nothing was updated."; }
  echo "$file"
}

# Store only the settings the installer manages. Extra API settings can live in .env.operator.
ENV_KEYS=(
  MOAT8_VERSION MOAT8_REGISTRY MOAT8_MINIO_IMAGE MOAT8_DOMAIN MOAT8_TLS MOAT8_ACME_EMAIL MOAT8_SIGN_IN
  CLI_INSTALL_URL DESKTOP_RELEASES_REPO
  POSTGRES_PASSWORD SESSION_SECRET CREDENTIAL_ENCRYPTION_KEY OBJECT_STORAGE_ACCESS_KEY_ID OBJECT_STORAGE_SECRET_ACCESS_KEY
  GOOGLE_OIDC_CLIENT_ID GOOGLE_OIDC_CLIENT_SECRET GOOGLE_SOURCE_CLIENT_ID GOOGLE_SOURCE_CLIENT_SECRET
  SMTP_HOST SMTP_PORT SMTP_USER SMTP_PASSWORD MAIL_FROM
  JIRA_SOURCE_CLIENT_ID JIRA_SOURCE_CLIENT_SECRET MICROSOFT_SOURCE_CLIENT_ID MICROSOFT_SOURCE_CLIENT_SECRET NOTION_SOURCE_CLIENT_ID NOTION_SOURCE_CLIENT_SECRET
  FATHOM_SOURCE_CLIENT_ID FATHOM_SOURCE_CLIENT_SECRET
)

write_env() {
  secret POSTGRES_PASSWORD 32
  secret SESSION_SECRET 32
  secret CREDENTIAL_ENCRYPTION_KEY 32
  secret OBJECT_STORAGE_ACCESS_KEY_ID 10 # MinIO caps an access key at 20 characters.
  secret OBJECT_STORAGE_SECRET_ACCESS_KEY 32
  local key value lines=""
  for key in "${ENV_KEYS[@]}"; do
    value=${!key:-} # ask() already offered .env's value; empty means cleared, or under a question answered "no"
    [ -n "$value" ] || continue
    case $value in
      *$'\n'*) die "$key must not contain a line break." ;;
      *"'"*) value=${value//\\/\\\\} value=${value//\"/\\\"} value=${value//\$/\\\$}
        lines+="$key=\"$value\""$'\n' ;;
      *) lines+="$key='$value'"$'\n' ;;
    esac
  done
  printf '%s\n%s\n%s' \
    "# Written by install.sh: run it again rather than editing this file. Keep a copy somewhere safe —" \
    "# without CREDENTIAL_ENCRYPTION_KEY no stored connection can be read again (README.md § Backup)." \
    "$lines" >"$ENV_FILE.new"
  mv -f "$ENV_FILE.new" "$ENV_FILE"
}

# Through the edge, the router and the API at once. A failed migration stops the wait at once.
wait_ready() {
  local code seconds=${MOAT8_WAIT_SECONDS:-300}
  say "Waiting for https://$MOAT8_DOMAIN to answer (up to $seconds seconds; MOAT8_WAIT_SECONDS sets more)"
  local deadline=$((SECONDS + seconds))
  while [ $SECONDS -lt $deadline ]; do
    code=$(curl -ks -o /dev/null -w '%{http_code}' --resolve "$MOAT8_DOMAIN:443:127.0.0.1" "https://$MOAT8_DOMAIN/api/auth/session" || true)
    case $code in 200 | 401) return 0 ;; esac
    [[ $(compose ps -a --format '{{.State}} {{.ExitCode}}' migrate) =~ ^exited\ [1-9] ]] && break
    sleep 5
  done
  compose ps -a
  compose logs --tail 40 migrate api edge
  die "Moat8 did not come up; the lines above say why (README.md § Troubleshooting)."
}

summary() {
  say "Moat8 Data Vault $MOAT8_VERSION is running: https://$MOAT8_DOMAIN/"
  [ "$MOAT8_SIGN_IN" != google ] || cat <<EOF
The Google OAuth client must list exactly these two redirect URIs:
  https://$MOAT8_DOMAIN/api/auth/google/callback
  https://$MOAT8_DOMAIN/api/oauth/callback
EOF
  [ "$MOAT8_SIGN_IN" != email ] ||
    warn "anyone who opens https://$MOAT8_DOMAIN can create an account with their email address (README.md § Sign in)."
  echo "Keep a copy of $ENV_FILE somewhere safe (README.md § Backup)."
  curl -fs -o /dev/null --resolve "$MOAT8_DOMAIN:443:127.0.0.1" "https://$MOAT8_DOMAIN/app/" ||
    warn "this server does not trust the certificate. With 'files', browsers need your company CA; with 'letsencrypt', see: docker compose -f $DIR/docker-compose.yml logs edge"
}

# Last, so its verdict is the last thing on screen. A sign-in request answers "sent" even when the
# SMTP server refuses, so a wrong port or password would otherwise show up as a link that never comes.
check_smtp() {
  [ -n "$SMTP_HOST" ] || return 0
  say "Checking the SMTP server"
  compose exec -T api node apps/api/dist/main.smtp-check.js ||
    warn "nobody can sign in by email until the SMTP server accepts Moat8. The line above is its answer; README.md § Troubleshooting says what to change, then run install.sh again."
}

build_images() {
  local registry=${MOAT8_REGISTRY:-moat8-local}
  docker build -t "$registry/moat8-api:$MOAT8_VERSION" "$SOURCE_DIR"
  docker build -t "$registry/moat8-web:$MOAT8_VERSION" -f "$SOURCE_DIR/apps/web/Dockerfile" "$SOURCE_DIR"
  docker build -t "$registry/moat8-converter:$MOAT8_VERSION" \
    -f "$SOURCE_DIR/apps/api/python/moat8_converter/Dockerfile" "$SOURCE_DIR"
  if [ -z "$MOAT8_MINIO_IMAGE" ]; then
    docker build -t moat8-local/moat8-minio:local -f "$SOURCE_DIR/deploy/minio.Dockerfile" "$SOURCE_DIR/deploy"
  else
    compose pull --quiet minio
  fi
}

main() {
  umask 077
  local from_source=0
  MOAT8_REGISTRY=${MOAT8_REGISTRY:-$(previous MOAT8_REGISTRY)}
  MOAT8_MINIO_IMAGE=${MOAT8_MINIO_IMAGE:-$(previous MOAT8_MINIO_IMAGE)}
  if [ -f "$DIR/VERSION" ]; then
    MOAT8_VERSION=$(cat "$DIR/VERSION")
    require MOAT8_REGISTRY "set the registry namespace that holds your application images."
    require MOAT8_MINIO_IMAGE "set the image containing both minio and mc."
  elif [ -f "$SOURCE_DIR/Dockerfile" ]; then
    from_source=1
    MOAT8_VERSION=${MOAT8_VERSION:-source-$(git -C "$SOURCE_DIR" rev-parse --short HEAD 2>/dev/null || echo local)}
  else
    die "run from a source checkout or provide a VERSION file and your registry configuration."
  fi
  [[ $MOAT8_VERSION =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$ ]] || die "MOAT8_VERSION must be a Docker image tag."
  export MOAT8_REGISTRY MOAT8_MINIO_IMAGE
  # Compose takes the new version from the environment; .env names it only once it answers, so an
  # update that fails before then still finds the old version there and dumps again on the next run.
  export MOAT8_VERSION
  preflight
  configure
  backup
  MOAT8_VERSION=$(previous MOAT8_VERSION "$MOAT8_VERSION") write_env
  if [ "$from_source" = 1 ]; then
    say "Building Moat8 Data Vault $MOAT8_VERSION"
    build_images
  else
    say "Downloading Moat8 Data Vault $MOAT8_VERSION"
    compose pull --quiet
  fi
  say "Starting"
  compose up -d --remove-orphans
  wait_ready
  write_env
  summary
  check_smtp
}

# Sourced (install.test.sh), `return` succeeds and nothing runs.
(return 0 2>/dev/null) || main "$@"
