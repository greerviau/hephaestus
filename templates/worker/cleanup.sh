#!/usr/bin/env bash
# Removes everything Hephaestus added to this worker: the factory Codex login,
# the two factory provider instances, and ~/.hephaestus. If the instances
# cannot be removed, ~/.hephaestus stays, so the cleanup can run again.
set -euo pipefail
# T3 gives its threads T3CODE_HOME, so a run under a scratch HOME would remove
# T3's real factory instances and leave the real ~/.hephaestus behind.
if [ -z "${HOME-}" ]; then
  echo "CLEANUP-FAILED HOME is unset"
  exit 1
fi
account_home=$(getent passwd "$(id -un)" | cut -d: -f6) || account_home=
if [ -z "$account_home" ] || [ "${HOME%/}" != "${account_home%/}" ]; then
  echo "CLEANUP-FAILED HOME is $HOME, not this account's home folder ${account_home:-(getent found none)}"
  exit 1
fi
settings=${T3CODE_HOME:-$HOME/.t3}/userdata/settings.json
if [ -f "$HOME/.hephaestus/codex/auth.json" ]; then
  if ! CODEX_HOME=$HOME/.hephaestus/codex codex logout >/dev/null 2>&1; then
    echo "CLEANUP-FAILED codex logout failed for the factory login; run the cleanup again"
    exit 1
  fi
fi
if [ -e "$settings" ]; then
  removed=$(python3 - "$settings" <<'PY'
import sys
# @settings.py
removed = []
def change(settings):
    instances = settings.get("providerInstances", {})
    for key in ("hephaestus-claude", "hephaestus-codex"):
        if instances.pop(key, None) is not None:
            removed.append(key)
    if not removed:
        return None
    if not instances:
        settings.pop("providerInstances", None)
    return "removed"
update_settings(sys.argv[1], change)
print(",".join(removed) or "none")
PY
  )
else
  removed=none
fi
rm -rf "$HOME/.hephaestus"
if [ -e "$HOME/.hephaestus" ]; then
  echo "CLEANUP-FAILED ~/.hephaestus could not be removed"
  exit 1
fi
echo "CLEANED instances=$removed hephaestus=removed"
