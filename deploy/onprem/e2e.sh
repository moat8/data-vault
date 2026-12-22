#!/usr/bin/env bash
# The on-prem package end to end on one Linux host, nothing published: images built from this checkout →
# a local registry:2 → the package out of the moat8-onprem image → install.sh with a self-signed
# certificate ('files') → checks over HTTPS → a re-run → an update whose images are missing → an update
# with the stack stopped → going back by README.md § Restore → an update that switches to sign-in by email,
# against a local relay (Mailpit) → teardown. Not in the package image.
# Run on a disposable Linux host with Docker, sudo, and free ports 80, 443, 1025, 5000 and 8025.
# The test replaces /opt/moat8 and its Compose volumes.
set -uo pipefail
SRC=$(cd "$(dirname "$0")/../.." && pwd)
REG=localhost:5000/moat8
V1=e2e-1 V2=e2e-2 V3=e2e-3 V4=e2e-4 D=vault.example.test
CLI_URL=https://downloads.example.test/install.sh
arg() { sed -n "s/^ARG $1=//p" "$SRC/deploy/minio.Dockerfile"; }
MINIO=$REG/moat8-minio:$(arg MINIO_TAG)-mc-$(arg MC_TAG)
FAIL=0
step() { printf '\n== %s (%s)\n' "$*" "$(date +%T)"; }
check() { if [ "$1" = "$2" ]; then echo "ok   $3"; else echo "FAIL $3: got [$1] want [$2]"; FAIL=1; fi; }
dc() { sudo docker compose --project-directory /opt/moat8 -f /opt/moat8/docker-compose.yml "$@"; }
c() { curl -ks -o /dev/null -w '%{http_code} %{redirect_url}' --resolve "$D:443:127.0.0.1" "https://$D$1"; }
envkey() { sudo sed -n "s/^$1='\(.*\)'\$/\1/p" /opt/moat8/.env; }
dumps() { sudo sh -c 'ls /opt/moat8/backups 2>/dev/null' | wc -l; }
newest_dump() { sudo sh -c 'zcat "$(ls -t /opt/moat8/backups/*.sql.gz | head -1)"'; }
sql() { dc exec -T postgres psql -tA -U moat8 -d moat8 -c "$1"; }

step registry
docker rm -f onprem-registry >/dev/null 2>&1
docker run -d -p 127.0.0.1:5000:5000 --name onprem-registry registry:2 >/dev/null || exit 1

step build
cd "$SRC" || exit 1
docker build -q -t $REG/moat8-api:$V1 -f Dockerfile . >/dev/null || { echo "FAIL build api"; exit 1; }
docker build -q -t $REG/moat8-web:$V1 -f apps/web/Dockerfile . >/dev/null || { echo "FAIL build web"; exit 1; }
docker build -q -t $REG/moat8-converter:$V1 -f apps/api/python/moat8_converter/Dockerfile . >/dev/null || { echo "FAIL build converter"; exit 1; }
for v in $V1 $V2 $V3 $V4; do
  docker build -q -t $REG/moat8-onprem:$v --build-arg MOAT8_VERSION=$v -f deploy/onprem.Dockerfile deploy/onprem >/dev/null || { echo "FAIL build onprem"; exit 1; }
done
for i in api web converter; do docker tag $REG/moat8-$i:$V1 $REG/moat8-$i:$V2; done
# Add the test mail relay's self-signed certificate to the API image's trust store for V4.
RELAY=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}') M=$(mktemp -d)
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$RELAY" -addext "subjectAltName=IP:$RELAY" \
  -keyout "$M/key.pem" -out "$M/cert.pem" 2>/dev/null && chmod -R a+rX "$M"
printf 'FROM %s\nCOPY cert.pem /relay.pem\nENV NODE_EXTRA_CA_CERTS=/relay.pem\n' $REG/moat8-api:$V1 |
  docker build -q -t $REG/moat8-api:$V4 -f - "$M" >/dev/null || { echo "FAIL build api trusting the relay"; exit 1; }
for i in web converter; do docker tag $REG/moat8-$i:$V1 $REG/moat8-$i:$V4; done
docker build -q -t "$MINIO" -f deploy/minio.Dockerfile deploy >/dev/null || { echo "FAIL build minio"; exit 1; }
# V3 is a package only: its images are in no registry, so updating to it fails at the download.
for i in api web converter onprem; do for v in $V1 $V2 $V4; do docker push -q $REG/moat8-$i:$v >/dev/null || { echo "FAIL push $i:$v"; exit 1; }; done; done
docker push -q "$MINIO" >/dev/null || exit 1
# The installer must download the images itself, not find them left over from the build.
for i in api web converter; do docker rmi -f $REG/moat8-$i:$V1 $REG/moat8-$i:$V2 $REG/moat8-$i:$V4 >/dev/null; done
docker rmi -f "$MINIO" >/dev/null

step "install $V1"
sudo rm -rf /opt/moat8 && sudo mkdir -p /opt/moat8/certs
docker run --rm $REG/moat8-onprem:$V1 | sudo tar -x -C /opt/moat8
check "$(cat /opt/moat8/VERSION):$(ls /opt/moat8 | tr '\n' ' ')" "$V1:Caddyfile README.md VERSION certs docker-compose.yml install.sh " "package unpacked"
sudo openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$D" -addext "subjectAltName=DNS:$D" \
  -keyout /opt/moat8/certs/key.pem -out /opt/moat8/certs/cert.pem 2>/dev/null
sudo chmod 644 /opt/moat8/certs/key.pem
I=(MOAT8_REGISTRY=$REG MOAT8_MINIO_IMAGE=$MINIO)
P=(MOAT8_DOMAIN=$D MOAT8_TLS=files GOOGLE_OIDC_CLIENT_ID=e2e.apps.googleusercontent.com
  GOOGLE_OIDC_CLIENT_SECRET=e2e-secret CLI_INSTALL_URL=$CLI_URL)
sudo env "${I[@]}" "${P[@]}" /opt/moat8/install.sh </dev/null
check "$?" 0 "install exit"

step checks
check "$(c /)" "302 https://$D/app/" "/ redirects to /app/"
check "$(c /app/ | cut -d' ' -f1)" 200 "/app/ serves the dashboard"
check "$(c /api/auth/session | cut -d' ' -f1)" 401 "/api reaches the API"
check "$(c /nothing | cut -d' ' -f1)" 404 "other paths are the router's 404"
check "$(c /cli/install)" "302 $CLI_URL" "/cli/install"
check "$(curl -ksI --resolve "$D:443:127.0.0.1" "https://$D/app/" | grep -ci strict-transport)" 0 "no HSTS with own certificate"
check "$(echo | openssl s_client -connect 127.0.0.1:443 -servername $D 2>/dev/null | openssl x509 -noout -subject)" "subject=CN = $D" "own certificate served"
check "$(sudo stat -c %a /opt/moat8/certs/key.pem)" 600 "certificate key readable by root only"
check "$(dc ps -a --format '{{.State}} {{.ExitCode}}' migrate)" "exited 0" "migrate"
check "$(dc ps -a --format '{{.State}} {{.ExitCode}}' minio-init)" "exited 0" "bucket created"
check "$(dc exec -T minio minio --version | grep -o 'RELEASE[^ ]*' | head -1)" "$(arg MINIO_TAG)" "MinIO reports the pinned release"
unhealthy() { dc ps --format '{{.Service}} {{.Health}}' | grep -v -e ' healthy$' -e '^edge ' -e '^worker ' -e '^cron ' | tr '\n' ';'; }
for _ in $(seq 18); do [ -z "$(unhealthy)" ] && break; sleep 5; done
check "$(unhealthy)" "" "every service with a healthcheck is healthy within 90 s"
check "$(sudo stat -c %a /opt/moat8/.env)" 600 ".env mode"
check "$(dc exec -T api printenv PUBLIC_ORIGIN NODE_ENV OBJECT_STORAGE_BUCKET | tr '\n' ' ')" "https://$D production moat8-vault " "derived values reach the api"
check "$(dc exec -T api printenv DATABASE_URL | grep -c "$(envkey POSTGRES_PASSWORD)@postgres")" 1 "database url carries the generated password"
check "$(sudo docker inspect --format '{{.HostConfig.LogConfig.Config}}' "$(dc ps -q api)")" "map[max-file:3 max-size:100m]" "logs rotate"
check "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/app/ -H "Host: $D")" 308 "http redirects to https"
secrets=$(sudo grep -E '^(POSTGRES_PASSWORD|SESSION_SECRET|CREDENTIAL_ENCRYPTION_KEY|OBJECT_STORAGE_)' /opt/moat8/.env)
# Data of this install, to find again after going back from a dump.
sql 'CREATE TABLE e2e_marker ()' >/dev/null

step "re-run $V1"
sudo env "${I[@]}" /opt/moat8/install.sh </dev/null >/dev/null 2>&1
check "$?" 0 "re-run exit"
check "$(sudo grep -E '^(POSTGRES_PASSWORD|SESSION_SECRET|CREDENTIAL_ENCRYPTION_KEY|OBJECT_STORAGE_)' /opt/moat8/.env)" "$secrets" "secrets kept"
check "$(dumps)" 0 "no dump without a version change"

step "update to $V3, whose images are missing"
docker run --rm $REG/moat8-onprem:$V3 | sudo tar -x -C /opt/moat8
sudo env "${I[@]}" /opt/moat8/install.sh </dev/null >/dev/null 2>&1
check "$([ $? -ne 0 ] && echo failed)" failed "update fails at the download"
check "$(envkey MOAT8_VERSION)" $V1 ".env keeps the running version"
check "$(dumps)" 1 "dump before the failed update"

step "update to $V2 with the stack stopped"
dc stop >/dev/null 2>&1
docker run --rm $REG/moat8-onprem:$V2 | sudo tar -x -C /opt/moat8
sudo env "${I[@]}" /opt/moat8/install.sh </dev/null >/dev/null 2>&1
check "$?" 0 "update exit"
check "$(dumps)" 2 "dumped again: the failed update left the old version in .env"
check "$(newest_dump | grep -c '^CREATE TABLE' | awk '{print ($1 > 20)}')" 1 "dump of the stopped stack holds the schema"
check "$(newest_dump | grep -c 'CREATE TABLE public.e2e_marker')" 1 "dump of the stopped stack holds the data"
check "$(envkey MOAT8_VERSION)" $V2 "version in .env"
check "$(dc ps --format '{{.Image}}' api)" "$REG/moat8-api:$V2" "api runs the new version"
check "$(c /api/auth/session | cut -d' ' -f1)" 401 "API answers after update"

step "back to $V1 from its dump (README.md § Restore, same server)"
dump=$(sudo sh -c 'ls -t /opt/moat8/backups/moat8-e2e-1-*.sql.gz | head -1')
dc down >/dev/null 2>&1
sudo docker volume rm moat8_postgres >/dev/null
dc up -d --wait postgres >/dev/null 2>&1
sudo gunzip -c "$dump" | dc exec -T postgres psql -q -U moat8 -d moat8 -v ON_ERROR_STOP=1 --single-transaction >/dev/null
check "$?" 0 "dump restored into a new database"
docker run --rm $REG/moat8-onprem:$V1 | sudo tar -x -C /opt/moat8
sudo env "${I[@]}" /opt/moat8/install.sh </dev/null >/dev/null 2>&1
check "$?" 0 "install of the previous package"
check "$(envkey MOAT8_VERSION):$(dc ps --format '{{.Image}}' api)" "$V1:$REG/moat8-api:$V1" "back on the previous version"
check "$(sql "SELECT to_regclass('public.e2e_marker') IS NOT NULL")" t "data from the dump is there"
check "$(c /api/auth/session | cut -d' ' -f1)" 401 "API answers after going back"

step "update to $V4, switching to sign-in by email"
docker run -d --name onprem-relay --network host -v "$M:/certs:ro" axllent/mailpit:latest --smtp-tls-cert /certs/cert.pem \
  --smtp-tls-key /certs/key.pem --smtp-require-starttls --smtp-auth-accept-any >/dev/null || exit 1
docker run --rm $REG/moat8-onprem:$V4 | sudo tar -x -C /opt/moat8
E=(MOAT8_SIGN_IN=email SMTP_HOST=$RELAY SMTP_PORT=1025 SMTP_USER=e2e "SMTP_PASSWORD=it's e2e" MAIL_FROM=vault@example.test)
sudo env "${I[@]}" "${E[@]}" /opt/moat8/install.sh </dev/null >/dev/null 2>&1
check "$([ $? -ne 0 ] && echo refused):$(envkey MOAT8_VERSION)" "refused:$V1" "dropping Google refused without MOAT8_DROP_GOOGLE"
out=$(sudo env "${I[@]}" "${E[@]}" MOAT8_DROP_GOOGLE=yes /opt/moat8/install.sh </dev/null 2>&1)
check "$?" 0 "switch exit"
check "$(grep -c "smtp-check: $RELAY:1025 accepted the connection and the login" <<<"$out")" 1 "installer's SMTP check passes"
check "$(grep -c 'anyone who opens' <<<"$out")" 1 "installer warns that anyone can sign up"
check "$(sudo grep -c '^GOOGLE_' /opt/moat8/.env)" 0 "Google gone from .env"
check "$(curl -ks --resolve "$D:443:127.0.0.1" "https://$D/api/auth/methods")" '{"google":false,"email":true}' "the server offers email only"
post() { curl -ks -b "$M/jar" -c "$M/jar" --resolve "$D:443:127.0.0.1" -H "Origin: https://$D" -H 'Content-Type: application/json' -d "$2" "${@:3}" "https://$D$1"; }
check "$(post /api/auth/email/request '{"email":"e2e@example.test"}')" '{"sent":true}' "sign-in link requested"
for _ in $(seq 10); do
  token=$(curl -s http://127.0.0.1:8025/api/v1/message/latest | grep -o "$D/app/sign-in/email?token=[A-Za-z0-9._-]*" | head -1 | cut -d= -f2)
  [ -n "$token" ] && break; sleep 1
done
check "$(post /api/auth/email/confirm "{\"token\":\"$token\"}")" '{"signed_in":true}' "the emailed link signs in"
check "$(curl -ks -o /dev/null -w '%{http_code}' -b "$M/jar" --resolve "$D:443:127.0.0.1" "https://$D/api/auth/session")" 200 "a session after the link"
session=$(curl -ks -b "$M/jar" --resolve "$D:443:127.0.0.1" "https://$D/api/auth/session")
check "$(grep -o '"billing_enabled":[a-z]*' <<<"$session")" '"billing_enabled":false' "billing off: no plan to choose, no plan limits"
# A write after sign-in carries what the web app sends: the CSRF cookie's echo and the Vault the tab shows.
csrf=$(awk -F'\t' '$6 == "__Host-session_csrf" {print $7}' "$M/jar") vault=$(grep -o '"vault_id":"[^"]*' <<<"$session" | cut -d'"' -f4)
check "$(post /api/dashboard/vaults '{"name":"Second"}' -H "x-moat8-csrf: $csrf" -H "x-moat8-vault: $vault" | grep -o '"name":"Second"')" \
  '"name":"Second"' "a second vault without a plan"

step teardown
dc down -v --remove-orphans >/dev/null 2>&1
docker rm -f onprem-registry onprem-relay >/dev/null
sudo rm -rf /opt/moat8 "$M"
for i in api web converter onprem; do docker rmi -f $REG/moat8-$i:$V1 $REG/moat8-$i:$V2 $REG/moat8-$i:$V3 $REG/moat8-$i:$V4 >/dev/null 2>&1; done
check "$(docker volume ls -q | grep -c '^moat8_')" 0 "volumes removed"
echo; [ $FAIL = 0 ] && echo "E2E PASS" || echo "E2E FAIL"
exit $FAIL
