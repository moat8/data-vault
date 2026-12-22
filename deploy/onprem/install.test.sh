#!/usr/bin/env bash
# Check .env generation, database backups and Compose settings with a stub Docker command.
# Run on Linux with Bash 4 or newer:
#   bash deploy/onprem/install.test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/pkg"
cat >"$T/bin/docker" <<'EOF'
#!/bin/sh
case "$*" in
  "volume inspect moat8_postgres") [ -z "$NO_VOLUME" ] ;;
  *" exec -T postgres pg_dump -U moat8 moat8") echo "-- dump" ;;
  *" pull --quiet") [ -z "$FAIL_PULL" ] ;;
  *" exec -T api node apps/api/dist/main.smtp-check.js") echo smtp-check >>"$HOME/calls" ;;
esac
EOF
chmod +x "$T/bin/docker"
cp "$HERE/install.sh" "$HERE/docker-compose.yml" "$T/pkg/"
fail=0
check() { if [ "$1" = "$2" ]; then echo "ok   $3"; else echo "FAIL $3: got [$1] want [$2]"; fail=1; fi; }
# configure + write_env with only the given presets, as main runs them; stdin is no terminal, so nothing is asked.
run() {
  env -i PATH="$T/bin:$PATH" HOME="$T" "$@" \
    bash -c 'umask 077; . "$0"; MOAT8_VERSION=v1.0.0; configure; write_env' "$T/pkg/install.sh" \
    </dev/null >/dev/null 2>"$T/err"
}
get() { sed -n "s/^$1='\(.*\)'\$/\1/p" "$T/pkg/.env"; }
# What the installer itself reads back, whichever way the value is quoted.
prev() { env -i PATH="$PATH" bash -c '. "$0"; previous "$1"' "$T/pkg/install.sh" "$1"; }
SECRETS='^(POSTGRES_PASSWORD|SESSION_SECRET|CREDENTIAL_ENCRYPTION_KEY|OBJECT_STORAGE_)'

# 1. first install: answers, generated secrets, nothing optional
run MOAT8_DOMAIN=Vault.Example.com MOAT8_TLS=letsencrypt MOAT8_ACME_EMAIL=ops@example.com \
  GOOGLE_OIDC_CLIENT_ID=gid GOOGLE_OIDC_CLIENT_SECRET=gsecret
check "$?" 0 "first install exit"
check "$(stat -c %a "$T/pkg/.env")" 600 "mode"
check "$(get MOAT8_DOMAIN)" vault.example.com "domain, lower-cased"
check "$(get MOAT8_VERSION)" v1.0.0 "version"
check "$(get MOAT8_SIGN_IN)" google "sign-in by google unless asked otherwise"
check "$(get GOOGLE_SOURCE_CLIENT_ID):$(get GOOGLE_SOURCE_CLIENT_SECRET)" gid:gsecret "sources share the sign-in client"
check "$(get CREDENTIAL_ENCRYPTION_KEY | grep -cE '^[0-9a-f]{64}$')" 1 "encryption key: 64 hex"
check "$(get OBJECT_STORAGE_ACCESS_KEY_ID | grep -cE '^[0-9a-f]{20}$')" 1 "access key: 20 hex"
check "$(grep -cE '^(SMTP_|MAIL_FROM|POSTHOG|OAUTH_JWKS|JIRA_|DESKTOP_)' "$T/pkg/.env")" 0 "nothing optional"
missing=""
for key in $(awk '/^const REQUIRED_OUTSIDE_DEVELOPMENT/ {f=1} f {print} f && /^\]/ {exit}' \
  "$REPO/apps/api/src/platform/config/config.schema.ts" | grep -oE '^\s+"[A-Z_]+"' | tr -d ' "'); do
  grep -qE "^$key=" "$T/pkg/.env" || grep -qE "^    $key: " "$T/pkg/docker-compose.yml" || missing+="$key "
done
check "$missing" "" "every key the server requires is in .env or the compose file"
first=$(grep -E "$SECRETS" "$T/pkg/.env")

# 2. a re-run with no presets keeps every answer and every secret
run
check "$?" 0 "re-run exit"
check "$(get MOAT8_DOMAIN):$(get MOAT8_ACME_EMAIL)" vault.example.com:ops@example.com "answers kept"
check "$(grep -E "$SECRETS" "$T/pkg/.env")" "$first" "secrets kept"

# 3. a new sign-in secret reaches the sources too
run GOOGLE_OIDC_CLIENT_SECRET=rotated
check "$(get GOOGLE_SOURCE_CLIENT_SECRET)" rotated "rotated secret shared"

# 4. optional answers: SMTP with defaults, an optional Source pair carried over
run SMTP_HOST=smtp.example.com JIRA_SOURCE_CLIENT_ID=jid JIRA_SOURCE_CLIENT_SECRET=jsecret MICROSOFT_SOURCE_CLIENT_ID=mid MICROSOFT_SOURCE_CLIENT_SECRET=msecret
check "$(get SMTP_PORT):$(get MAIL_FROM)" "587:Moat8 <no-reply@vault.example.com>" "smtp defaults"
run
check "$(get JIRA_SOURCE_CLIENT_ID)" jid "source pair kept"
check "$(get MICROSOFT_SOURCE_CLIENT_ID):$(get MICROSOFT_SOURCE_CLIENT_SECRET)" mid:msecret "microsoft source pair kept"

# 5. refusals leave .env as it was
before=$(cat "$T/pkg/.env")
run MOAT8_DOMAIN=https://vault.example.com
check "$?" 1 "url is not a domain"
run SMTP_USER=u SMTP_PASSWORD=$'line\nbreak'
check "$?" 1 "line break refused"
run SMTP_USER=u
check "$?" 1 "an SMTP user without its password"
run MOAT8_TLS=files
check "$?" 1 "files without certificates"
run NOTION_SOURCE_CLIENT_ID=nid
check "$?" 1 "a source client ID without its secret"
check "$(cat "$T/pkg/.env")" "$before" ".env untouched by refusals"

# 6. own certificate files; the key is made root's only
mkdir -p "$T/pkg/certs" && echo c >"$T/pkg/certs/cert.pem" && echo k >"$T/pkg/certs/key.pem"
chmod 644 "$T/pkg/certs/key.pem"
run MOAT8_TLS=files
check "$?:$(get MOAT8_TLS)" 0:files "files with certificates"
check "$(stat -c %a "$T/pkg/certs/key.pem")" 600 "key mode"

# 7. "-" removes optional answers given earlier, with what hangs on them
run SMTP_HOST=- JIRA_SOURCE_CLIENT_ID=-
check "$?:$(grep -cE '^(SMTP_|MAIL_FROM|JIRA_)' "$T/pkg/.env")" 0:0 "optional answers removed"
check "$(get GOOGLE_OIDC_CLIENT_ID)" gid "the rest kept"

# 7a. an SMTP password with quotes, backslashes and dollars reads back as typed; the login goes as a pair
pw='it'"'"'s "a" $ecret\n\'
run SMTP_HOST=smtp.example.com SMTP_USER=u SMTP_PASSWORD="$pw"
check "$?:$(prev SMTP_PASSWORD)" "0:$pw" "password with a quote written and read back"
run
check "$(prev SMTP_PASSWORD)" "$pw" "password with a quote kept on a re-run"
run SMTP_USER=-
check "$?:$(grep -cE '^SMTP_(USER|PASSWORD)=' "$T/pkg/.env"):$(get SMTP_HOST)" 0:0:smtp.example.com "no user, no password"
run SMTP_HOST=- SMTP_USER=u2 SMTP_PASSWORD=p2
check "$?:$(grep -cE '^(SMTP_|MAIL_FROM)' "$T/pkg/.env")" 0:0 "presets under a removed SMTP server are not written"

# 7b. sign-in by email only: SMTP required, Google dropped — after a yes; and back to google
run MOAT8_SIGN_IN=email MOAT8_DROP_GOOGLE=yes
check "$?" 1 "email without an SMTP server"
run MOAT8_SIGN_IN=email SMTP_HOST=smtp.example.com SMTP_PORT=465 SMTP_USER=u SMTP_PASSWORD=p
check "$?:$(grep -c MOAT8_DROP_GOOGLE "$T/err"):$(get MOAT8_SIGN_IN)" 1:1:google "leaving Google needs a yes"
run MOAT8_SIGN_IN=email MOAT8_DROP_GOOGLE=yes SMTP_HOST=smtp.example.com SMTP_PORT=465 SMTP_USER=u SMTP_PASSWORD=p
check "$?:$(get MOAT8_SIGN_IN):$(get SMTP_PORT)" 0:email:465 "email with an SMTP server on 465"
check "$(grep -c '^GOOGLE_' "$T/pkg/.env")" 0 "no Google client left in .env"
run
check "$(get MOAT8_SIGN_IN):$(grep -c '^GOOGLE_' "$T/pkg/.env")" email:0 "email kept on a re-run"
run MOAT8_SIGN_IN=google
check "$?" 1 "google without a client"
run MOAT8_SIGN_IN=google GOOGLE_OIDC_CLIENT_ID=gid GOOGLE_OIDC_CLIENT_SECRET=gsecret
check "$?:$(get GOOGLE_SOURCE_CLIENT_ID):$(get SMTP_HOST)" 0:gid:smtp.example.com "back to google, email link kept"

# 8. a database dump before a version change — the stack running or not — none on a re-run of the
# same version, none without a database
dump() { env -i PATH="$T/bin:$PATH" "${@:2}" bash -c '. "$0"; MOAT8_VERSION=$1; backup' "$T/pkg/install.sh" "$1" >/dev/null 2>&1; }
dump v1.0.0
check "$(ls "$T/pkg/backups" 2>/dev/null | wc -l | tr -d ' ')" 0 "same version: no dump"
dump v1.1.0 NO_VOLUME=1
check "$(ls "$T/pkg/backups" 2>/dev/null | wc -l | tr -d ' ')" 0 "no database: no dump"
dump v1.1.0
check "$(zcat "$T"/pkg/backups/moat8-v1.0.0-*.sql.gz 2>/dev/null)" "-- dump" "dump before update"

# 9. an update whose download fails leaves .env on the running version, so the next attempt dumps again
echo v1.1.0 >"$T/pkg/VERSION"
update() {
  env -i PATH="$T/bin:$PATH" HOME="$T" MOAT8_REGISTRY=registry.example.com/example MOAT8_MINIO_IMAGE=example/minio:test "$@" \
    bash -c '. "$0"; preflight() { :; }; wait_ready() { :; }; summary() { :; }; main' "$T/pkg/install.sh" </dev/null >/dev/null 2>&1
}
rm -rf "$T/pkg/backups"
update FAIL_PULL=1
check "$?:$(get MOAT8_VERSION)" 1:v1.0.0 "failed download: .env keeps the running version"
rm -rf "$T/pkg/backups"
update
check "$?:$(get MOAT8_VERSION)" 0:v1.1.0 "update done: .env names the new version"
check "$(ls "$T/pkg/backups" | wc -l | tr -d ' ')" 1 "dumped again after the failed attempt"
check "$(cat "$T/calls")" smtp-check "the SMTP server is checked last, once"
update SMTP_HOST=-
check "$?:$(cat "$T/calls")" 0:smtp-check "no SMTP server, no check"

# 9b. a server without Google says, last, who can create an account
summary_of() { env -i PATH="$PATH" MOAT8_DOMAIN=vault.example.com MOAT8_VERSION=v1 "$@" bash -c '. "$0"; summary' "$T/pkg/install.sh" 2>&1; }
check "$(summary_of MOAT8_SIGN_IN=email | grep -c 'anyone who opens')" 1 "email: open registration said out loud"
check "$(summary_of MOAT8_SIGN_IN=google | grep -c 'anyone who opens')" 0 "google: the Workspace decides"

# 10. compose uses local images and accepts operator download settings
converter() {
  awk '/^  converter:$/ {f=1; next} f && /^  [a-z]/ {exit} f' "$1" |
    grep -vE '^\s*(#|build:|context:|dockerfile:|image:|container_name:|logging:)'
}
converter_settings=$(converter "$HERE/docker-compose.yml")
for setting in 'network_mode: none' 'read_only: true' 'cap_drop: [ALL]' 'security_opt: ["no-new-privileges:true"]'; do
  check "$(grep -Fc "    $setting" <<<"$converter_settings")" 1 "converter sandbox: $setting"
done
check "$(grep -c 'ghcr.io/' "$HERE/docker-compose.yml")" 0 "no default remote registry"
check "$(grep -c 'CLI_INSTALL_URL: \${CLI_INSTALL_URL:-}' "$HERE/docker-compose.yml")" 1 "optional CLI installer"
run CLI_INSTALL_URL=https://downloads.example.com/install.sh DESKTOP_RELEASES_REPO=example/desktop
check "$?:$(get CLI_INSTALL_URL):$(get DESKTOP_RELEASES_REPO)" 0:https://downloads.example.com/install.sh:example/desktop "operator downloads"
run CLI_INSTALL_URL=-
check "$?:$(get CLI_INSTALL_URL):$(get DESKTOP_RELEASES_REPO)" 0::example/desktop "operator downloads can be cleared"

exit $fail
