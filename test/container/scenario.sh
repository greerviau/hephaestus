#!/bin/sh
# Install, log in and uninstall as the owner, checking each step.
set -eu

cli="node /opt/hephaestus/dist/cli.js"
port=7700
base="https://127.0.0.1:$port"
ca="$HOME/.hephaestus/tls/ca.pem"
password="correct horse battery"
unit="$HOME/.config/systemd/user/hephaestus.service"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# Runs a command and stores its exit code in $code without stopping the script.
run() {
  set +e
  "$@"
  code=$?
  set -e
}

hash_of() {
  echo "sha256:$(sha256sum "$1" | cut -d' ' -f1)"
}

# The dashboard serves HTTPS with a certificate from the CA install made, as a device that trusts it sees it.
web() {
  curl --silent --cacert "$ca" "$@"
}

wait_for_dashboard() {
  for _ in $(seq 1 30); do
    web --output /dev/null "$base/login" && return 0
    sleep 1
  done
  fail "dashboard did not start"
}

status() {
  web --output /dev/null --write-out '%{http_code}' "$@"
}

# Stand-in personal config that install must record and uninstall must check:
# one file per baseline group, a named Hermes profile, and a linked skill.
mkdir -p "$HOME/.hermes/profiles/work" "$HOME/.claude/skills" "$HOME/.codex" \
  "$HOME/.t3/userdata" "$HOME/skills-checkout/review"
echo "model: personal" > "$HOME/.hermes/config.yaml"
echo "model: work" > "$HOME/.hermes/profiles/work/config.yaml"
echo "# personal" > "$HOME/.claude/CLAUDE.md"
echo "# review v1" > "$HOME/skills-checkout/review/SKILL.md"
ln -s "$HOME/skills-checkout/review" "$HOME/.claude/skills/review"
echo "model = 'personal'" > "$HOME/.codex/config.toml"
echo "{}" > "$HOME/.t3/userdata/settings.json"

mkdir -p "$HOME/factory-skills/triage"
echo "# Triage" > "$HOME/factory-skills/triage/SKILL.md"

echo "== install"
printf '%s\n' "$password" | $cli install --port "$port" --skill "$HOME/factory-skills/triage"
test -d "$HOME/.hephaestus" || fail "~/.hephaestus missing"
test "$(stat -c %a "$HOME/.hephaestus")" = 700 || fail "~/.hephaestus is not mode 700"
ls -la "$HOME/.hephaestus"
for key in ca-key.pem server-key.pem; do
  test "$(stat -c %a "$HOME/.hephaestus/tls/$key")" = 600 || fail "$key is not mode 600"
done
cat "$unit"
for file in .hermes/config.yaml .hermes/profiles/work/config.yaml .claude/CLAUDE.md \
  .claude/skills/review/SKILL.md .codex/config.toml .t3/userdata/settings.json; do
  grep -q "\"$file\": \"$(hash_of "$HOME/$file")\"" "$HOME/.hephaestus/baseline.json" \
    || fail "baseline has no correct hash for $file"
done
if grep -q "$password" "$HOME/.hephaestus/state.db"; then fail "password stored in plain text"; fi
test "$(systemctl --user is-active hephaestus.service)" = active || fail "service not active"
test "$(systemctl --user is-enabled hephaestus.service)" = enabled || fail "service not enabled"
wait_for_dashboard

echo "== reinstall is refused"
run sh -c "printf '%s\n' '$password' | $cli install --port $port"
test "$code" != 0 || fail "second install succeeded"

echo "== HTTPS only"
if curl --silent --output /dev/null "http://127.0.0.1:$port/login"; then fail "plain HTTP answered"; fi
web "$base/ca.crt" | cmp -s - "$ca" || fail "the dashboard does not serve the CA certificate"

echo "== no session"
test "$(status "$base/")" = 303 || fail "/ without a session did not redirect"
test "$(status "$base/api/session")" = 401 || fail "/api/session without a session was not 401"
test "$(status --header 'cookie: hephaestus_session=forged' "$base/api/session")" = 401 \
  || fail "forged cookie accepted"

echo "== login"
test "$(status --data-urlencode 'password=wrong horse battery' "$base/login")" = 401 \
  || fail "wrong password accepted"
headers=$(web --output /dev/null --dump-header - --data-urlencode "password=$password" "$base/login")
echo "$headers" | sed -n 's/^\([Ss]et-[Cc]ookie: hephaestus_session=\)[^;]*/\1<redacted>/p'
cookie=$(echo "$headers" | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*\);.*/\1/p')
test -n "$cookie" || fail "login set no cookie"
echo "$headers" | grep -qi '^set-cookie: hephaestus_session=[^;]*; Secure; HttpOnly; SameSite=Strict;' \
  || fail "the session cookie lacks Secure, HttpOnly, or SameSite=Strict"
test "$(status --header "cookie: $cookie" "$base/")" = 200 || fail "/ with a session was not 200"
test "$(status --header "cookie: $cookie" "$base/api/session")" = 200 \
  || fail "/api/session with a session was not 200"

echo "== config"
versions=$(web --header "cookie: $cookie" "$base/settings/versions")
echo "$versions" | grep -q 'href="/settings/versions/1"' || fail "settings do not list version 1"
web --header "cookie: $cookie" "$base/settings/versions/1" | grep -q '&quot;triage&quot;' \
  || fail "first version lacks the imported skill"
test "$(status "$base/settings")" = 303 || fail "/settings without a session did not redirect"
moved=$(web --output /dev/null --write-out '%{redirect_url}' --header "cookie: $cookie" "$base/config/versions")
test "$moved" = "$base/settings/versions" || fail "/config/versions did not redirect to /settings/versions"

echo "== machines (no T3 in this container)"
test "$(status --header "cookie: $cookie" "$base/machines")" = 502 || fail "/machines did not report T3 unreachable"
web --header "cookie: $cookie" "$base/" | grep -q "Name the config repo" || fail "Home did not show the setup steps"
test "$(status "$base/api/environments")" = 401 || fail "/api/environments without a session was not 401"

echo "== the session survives a service restart"
systemctl --user restart hephaestus.service
wait_for_dashboard
test "$(status --header "cookie: $cookie" "$base/api/session")" = 200 || fail "session lost on restart"

echo "== uninstall reports changed owner files, including inside a linked skill"
echo "# edited" > "$HOME/.claude/CLAUDE.md"
echo "# review v2" > "$HOME/skills-checkout/review/SKILL.md"
set +e
report=$($cli uninstall)
code=$?
set -e
echo "$report"
test "$code" = 2 || fail "uninstall exit code was $code, expected 2"
echo "$report" | grep -q '\.claude/CLAUDE\.md' || fail "uninstall did not report CLAUDE.md"
echo "$report" | grep -q '\.claude/skills/review/SKILL\.md' || fail "uninstall did not report the linked skill"
report=$($cli uninstall 2>&1 || true)
echo "$report" | grep -q "No Hephaestus install found" || fail "second uninstall did not say nothing is installed"
test ! -e "$HOME/.hephaestus" || fail "~/.hephaestus still exists"
test ! -e "$unit" || fail "unit file still exists"
if systemctl --user is-active hephaestus.service >/dev/null 2>&1; then fail "service still active"; fi
if curl --silent --insecure --output /dev/null "$base/login"; then fail "dashboard still answers"; fi

echo "== the drift report names exactly the changed files"
printf '%s\n' "$password" | $cli install --port "$port"
wait_for_dashboard
echo "# edited again" > "$HOME/.claude/CLAUDE.md"
report=$($cli uninstall || true)
echo "$report"
echo "$report" | grep -q '\.claude/CLAUDE\.md' || fail "uninstall did not report the changed file"
for file in .hermes/config.yaml .hermes/profiles/work/config.yaml .codex/config.toml .t3/userdata/settings.json; do
  if echo "$report" | grep -qF "$file"; then fail "uninstall reported unchanged $file"; fi
done

echo "== install and uninstall with no changes"
printf '%s\n' "$password" | $cli install --port "$port"
wait_for_dashboard
run $cli uninstall
test "$code" = 0 || fail "clean uninstall exit code was $code, expected 0"
test ! -e "$HOME/.hephaestus" || fail "~/.hephaestus still exists"

echo "== uninstall removes the recorded unit even when XDG_CONFIG_HOME changed"
printf '%s\n' "$password" | $cli install --port "$port"
wait_for_dashboard
run env XDG_CONFIG_HOME="$HOME/elsewhere" $cli uninstall
test "$code" = 0 || fail "uninstall with another XDG_CONFIG_HOME exited $code"
test ! -e "$unit" || fail "recorded unit file still exists"
if systemctl --user is-active hephaestus.service >/dev/null 2>&1; then fail "service still active"; fi

echo "== install fails and rolls back when another program holds the port"
node -e 'require("node:http").createServer((q, s) => s.end("other")).listen(7701, "0.0.0.0")' &
other=$!
sleep 1
run sh -c "printf '%s\n' '$password' | $cli install --port 7701"
kill "$other"
test "$code" != 0 || fail "install succeeded on a busy port"
test ! -e "$HOME/.hephaestus" || fail "~/.hephaestus left behind after a failed install"
test ! -e "$unit" || fail "unit file left behind after a failed install"

echo "== an existing unit file is refused and kept"
mkdir -p "$(dirname "$unit")"
printf '[Unit]\nDescription=the owner'"'"'s own unit\n' > "$unit"
run sh -c "printf '%s\n' '$password' | $cli install --port $port"
test "$code" != 0 || fail "install replaced an existing unit"
grep -q "the owner's own unit" "$unit" || fail "existing unit was changed"
test ! -e "$HOME/.hephaestus" || fail "~/.hephaestus left behind"
rm "$unit"

echo "== install works from a path with spaces"
cp -r /opt/hephaestus "$HOME/Factory Tools"
printf '%s\n' "$password" | node "$HOME/Factory Tools/dist/cli.js" install --port "$port"
wait_for_dashboard
test "$(systemctl --user is-active hephaestus.service)" = active || fail "service not active"
run node "$HOME/Factory Tools/dist/cli.js" uninstall
test "$code" = 0 || fail "uninstall from a path with spaces exited $code"

echo "== update: a checkout with an origin, installed from"
co="$HOME/checkout"
origin="$HOME/origin.git"
work="$HOME/work"
mkdir -p "$co"
for part in package.json package-lock.json tsconfig.json tsconfig.build.json src templates assets; do
  cp -r "/opt/hephaestus/$part" "$co/"
done
printf 'node_modules/\ndist/\n' > "$co/.gitignore"
commit() {
  git -C "$1" add -A
  git -C "$1" -c user.name=test -c user.email=test@example.com commit --quiet --allow-empty -m "$2"
}
git -C "$co" init --quiet --initial-branch=main
commit "$co" "first"
git clone --quiet --bare "$co" "$origin"
git -C "$co" remote add origin "$origin"
git -C "$co" fetch --quiet origin
(cd "$co" && npm ci --silent && npm run build --silent)
git clone --quiet "$origin" "$work"
# Pushes a commit to origin from another clone, as a merged PR would arrive.
push() {
  sh -c "$2" "$work"
  commit "$work" "$1"
  git -C "$work" push --quiet origin main
}
main_pid() {
  systemctl --user show -P MainPID hephaestus.service
}
update() {
  set +e
  out=$(node "$co/dist/cli.js" update 2>&1)
  code=$?
  set -e
  echo "$out"
}
printf '%s\n' "$password" | node "$co/dist/cli.js" install --port "$port"
wait_for_dashboard
first=$(git -C "$co" rev-parse HEAD)
push "add a marker" 'echo "export const MARK = 1;" > "$0/src/mark.ts"'

echo "== update refuses uncommitted changes and changes nothing"
pid=$(main_pid)
echo "// edited" >> "$co/src/update.ts"
update
test "$code" != 0 || fail "update ran with uncommitted changes"
echo "$out" | grep -q "uncommitted changes" || fail "update did not name the uncommitted changes"
test "$(git -C "$co" rev-parse HEAD)" = "$first" || fail "update moved a dirty checkout"
test "$(main_pid)" = "$pid" || fail "update restarted the service after refusing"
git -C "$co" checkout -- src/update.ts

echo "== update refuses a checkout that cannot fast-forward"
commit "$co" "a local commit"
update
test "$code" != 0 || fail "update ran on a diverged checkout"
echo "$out" | grep -q "cannot fast-forward" || fail "update did not say it cannot fast-forward"
test "$(main_pid)" = "$pid" || fail "update restarted the service after refusing"
git -C "$co" reset --quiet --hard "$first"

echo "== update fast-forwards, installs, builds, and restarts the service"
update
test "$code" = 0 || fail "update exited $code"
test "$(git -C "$co" rev-parse HEAD)" = "$(git -C "$origin" rev-parse main)" \
  || fail "the checkout is not at origin/main"
test -f "$co/dist/mark.js" || fail "the new commit was not built"
test "$(main_pid)" != "$pid" || fail "the service was not restarted"
test "$(systemctl --user is-active hephaestus.service)" = active || fail "service not active"
wait_for_dashboard

echo "== the dashboard runs an update that outlives the service's restart"
pid=$(main_pid)
push "add a second marker" 'echo "export const MARK2 = 2;" > "$0/src/mark2.ts"'
cookie=$(web --output /dev/null --dump-header - --data-urlencode "password=$password" "$base/login" \
  | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*\);.*/\1/p')
test -n "$cookie" || fail "login set no cookie"
test "$(status --header "cookie: $cookie" --data '' "$base/update")" = 303 || fail "the update did not start"
for _ in $(seq 1 300); do
  grep -q "Update finished with exit code" "$HOME/.hephaestus/update.log" 2>/dev/null && break
  sleep 1
done
cat "$HOME/.hephaestus/update.log" || true
grep -q "Update finished with exit code 0" "$HOME/.hephaestus/update.log" \
  || fail "the dashboard's update did not finish"
test -f "$co/dist/mark2.js" || fail "the dashboard's update did not build the new commit"
test "$(main_pid)" != "$pid" || fail "the dashboard's update did not restart the service"
wait_for_dashboard
web --header "cookie: $cookie" "$base/update" | grep -q ">Finished</span>" \
  || fail "the update page does not show the finished update"

echo "== a build that fails is rolled back, and the old build keeps running"
pid=$(main_pid)
built=$(git -C "$co" rev-parse HEAD)
push "break the build" 'echo "export const BROKEN: number = \"text\";" > "$0/src/broken.ts"'
update
test "$code" != 0 || fail "update succeeded on a broken build"
echo "$out" | grep -q "did not restart" || fail "update did not say it left the service running"
echo "$out" | grep -q "rolled back" || fail "update did not say it rolled back"
test "$(git -C "$co" rev-parse HEAD)" = "$built" || fail "the checkout was not rolled back"
test "$(main_pid)" = "$pid" || fail "update restarted the service on a broken build"
test "$(systemctl --user is-active hephaestus.service)" = active || fail "service not active"
# The old build on disk still starts, so a restart or reboot is safe.
systemctl --user restart hephaestus.service
wait_for_dashboard
run node "$co/dist/cli.js" uninstall
test ! -e "$HOME/.hephaestus" || fail "~/.hephaestus still exists"

echo "== an install of a plain HTTP build reaches this build by the steps in docs/install.md"
old="$HOME/plain-checkout"
old_origin="$HOME/plain-origin.git"
old_work="$HOME/plain-work"
mkdir -p "$old"
cp -r /opt/pre-https/. "$old/"
printf 'node_modules/\ndist/\n' > "$old/.gitignore"
git -C "$old" init --quiet --initial-branch=main
commit "$old" "a build that serves plain HTTP"
git clone --quiet --bare "$old" "$old_origin"
git -C "$old" remote add origin "$old_origin"
git -C "$old" fetch --quiet origin
(cd "$old" && npm ci --silent && npm run build --silent)
printf '%s\n' "$password" | node "$old/dist/cli.js" install --port "$port"
curl --silent --output /dev/null "http://127.0.0.1:$port/login" || fail "the plain HTTP build did not answer"
git clone --quiet "$old_origin" "$old_work"
for part in package.json package-lock.json tsconfig.json tsconfig.build.json src templates assets; do
  rm -rf "${old_work:?}/$part"
  cp -r "/opt/hephaestus/$part" "$old_work/"
done
commit "$old_work" "serve the dashboard over HTTPS"
git -C "$old_work" push --quiet origin main
plain=$(git -C "$old" rev-parse HEAD)
set +e
out=$(node "$old/dist/cli.js" update 2>&1)
code=$?
set -e
echo "$out"
test "$code" != 0 || fail "the plain HTTP build's update reported success"
echo "$out" | grep -q "rolled back" || fail "the plain HTTP build's update did not roll back"
test "$(git -C "$old" rev-parse HEAD)" = "$plain" || fail "the checkout was not rolled back"
(cd "$old" && git pull --quiet --ff-only origin main && npm ci --silent && npm run build --silent)
systemctl --user restart hephaestus.service
wait_for_dashboard
if curl --silent --output /dev/null "http://127.0.0.1:$port/login"; then fail "plain HTTP answered after the update"; fi
test "$(status --data-urlencode "password=$password" "$base/login")" = 303 || fail "sign-in failed after the update"
run node "$old/dist/cli.js" uninstall
test ! -e "$HOME/.hephaestus" || fail "~/.hephaestus still exists"

echo "PASS"
