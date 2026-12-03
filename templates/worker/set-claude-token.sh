#!/usr/bin/env bash
# Stores a Claude setup token in the factory's Claude instance (hephaestus-claude) on this worker.
# Usage: set-claude-token.sh <file that holds the token>
set -euo pipefail
secret_file=$1
settings=${T3CODE_HOME:-$HOME/.t3}/userdata/settings.json
trap 'rm -f "$secret_file"' EXIT
python3 - "$settings" "$secret_file" <<'PY'
import re, sys
# @settings.py
path, secret_file = sys.argv[1], sys.argv[2]
# A terminal wraps the long token, and a paste can carry the line breaks.
token = re.sub(r"\s+", "", open(secret_file).read())
if not re.fullmatch(r"[A-Za-z0-9_\-]+", token):
    print("TOKEN-FAILED the pasted value is not a Claude setup token")
    sys.exit(1)
def change(settings):
    entry = settings.get("providerInstances", {}).get("hephaestus-claude")
    if entry is None:
        print("TOKEN-FAILED Claude is not set up on this worker; deploy first")
        sys.exit(1)
    env = [e for e in entry.get("environment", []) if e.get("name") != "CLAUDE_CODE_OAUTH_TOKEN"]
    env.append({"name": "CLAUDE_CODE_OAUTH_TOKEN", "value": token, "sensitive": True})
    entry["environment"] = env
    return "set"
update_settings(path, change)
print("TOKEN-SET length=%d" % len(token))
PY
