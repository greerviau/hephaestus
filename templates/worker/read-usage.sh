#!/usr/bin/env bash
# Reads the usage of the factory's Claude and Codex sign-ins on this worker, one line per provider,
# after a line of facts about the machine.
# It prints only usage percents and reset times, never a token.
# Usage: read-usage.sh <Claude model for the one-token request>
set -euo pipefail
# The machine's facts for the Machines page. A failed read never stops this script.
python3 - <<'PY' || true
# @facts.py
PY
settings=${T3CODE_HOME:-$HOME/.t3}/userdata/settings.json
python3 - "$settings" "$1" <<'PY'
import base64, json, os, queue, subprocess, sys, threading, time, urllib.error, urllib.request
path, model = sys.argv[1], sys.argv[2]
TIMEOUT = 30

def say(kind, provider, text):
    # A reason is cut short, but a payload stays whole so it still parses as JSON.
    text = str(text) if kind == "USAGE" else " ".join(str(text).split())[:300]
    print("%s %s %s" % (kind, provider, text), flush=True)

def compact(value):
    return json.dumps(value, separators=(",", ":"))

try:
    with open(path) as f:
        settings = json.load(f)
except FileNotFoundError:
    settings = {}
except ValueError:
    settings = {}
instances = settings.get("providerInstances") if isinstance(settings, dict) else None
instances = instances if isinstance(instances, dict) else {}

TOKEN = "CLAUDE_CODE_OAUTH_TOKEN"

def secret_name(instance, variable):
    encode = lambda text: base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")
    return "provider-env-%s-%s.bin" % (encode(instance), encode(variable))

def claude_token(entry):
    """The token the Factory Claude instance runs with, or None and what is missing."""
    variable = next((e for e in entry.get("environment") or []
                     if isinstance(e, dict) and e.get("name") == TOKEN), None)
    if variable is None:
        return None, ("T3's settings on this worker give the Factory Claude instance no %s; "
                      "sign in Claude on the Machines page to store one" % TOKEN)
    if "secret" in variable or isinstance(variable.get("value"), dict):
        return None, "the Factory Claude instance takes its %s from a secret provider, which this read cannot use" % TOKEN
    token = variable.get("value")
    # T3 moves a sensitive value into its secret store when it saves its settings, and marks it redacted.
    if variable.get("valueRedacted") is True:
        stored = os.path.join(os.path.dirname(path), "secrets", secret_name("hephaestus-claude", TOKEN))
        try:
            with open(stored, "rb") as f:
                token = f.read().decode("utf-8", "replace").strip()
        except FileNotFoundError:
            return None, "T3's secret store on this worker has no value for the Factory Claude instance's %s" % TOKEN
        except OSError as error:
            return None, "T3's secret store on this worker could not be read: %s" % (error.strerror or error)
    if not isinstance(token, str) or token == "":
        return None, "the Factory Claude instance's %s is empty in T3's settings on this worker" % TOKEN
    return token, None

def claude():
    entry = instances.get("hephaestus-claude")
    if not isinstance(entry, dict):
        return say("USAGE-FAILED", "claude", "Claude is not set up on this worker; deploy first")
    token, missing = claude_token(entry)
    if token is None:
        return say("USAGE-FAILED", "claude", missing)
    base = os.environ.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com").rstrip("/")
    auth = {"authorization": "Bearer " + token, "anthropic-beta": "oauth-2025-04-20"}
    try:
        request = urllib.request.Request(base + "/api/oauth/usage", headers=auth)
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            return say("USAGE", "claude-usage", compact(json.load(response)))
    except urllib.error.HTTPError as error:
        if error.code == 401:
            return say("USAGE-FAILED", "claude", "Claude answered 401: it does not accept the Factory Claude instance's token")
        refused = error.code
    except Exception as error:
        return say("USAGE-FAILED", "claude", "Claude could not be reached: %s" % getattr(error, "reason", error))
    # A setup token lacks the scope the usage endpoint needs, and the endpoint has a rate limit of
    # its own, but a one-token request reports the same windows in its rate-limit headers.
    body = compact({"model": model, "max_tokens": 1,
                    "system": "You are Claude Code, Anthropic's official CLI for Claude.",
                    "messages": [{"role": "user", "content": "hi"}]}).encode()
    request = urllib.request.Request(base + "/v1/messages", data=body, headers={
        **auth, "anthropic-version": "2023-06-01", "content-type": "application/json"})
    status = 200
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            headers = response.headers
    except urllib.error.HTTPError as error:
        status, headers = error.code, error.headers
    except Exception as error:
        return say("USAGE-FAILED", "claude", "Claude could not be reached: %s" % getattr(error, "reason", error))
    found = {k.lower(): v for k, v in headers.items() if k.lower().startswith("anthropic-ratelimit-unified-")}
    if not any(k.endswith("-utilization") for k in found):
        return say("USAGE-FAILED", "claude", "Claude answered %d to the usage request, and %d with no usage in its headers to the one-token request" % (refused, status))
    say("USAGE", "claude-headers", compact(found))

def codex():
    entry = instances.get("hephaestus-codex")
    if not isinstance(entry, dict):
        return say("USAGE-FAILED", "codex", "Codex is not set up on this worker; deploy first")
    config = entry.get("config") if isinstance(entry.get("config"), dict) else {}
    home = config.get("homePath") or os.path.join(os.environ["HOME"], ".hephaestus", "codex")
    if not os.path.exists(os.path.join(home, "auth.json")):
        return say("USAGE-FAILED", "codex", "Codex is not signed in on this worker")
    try:
        child = subprocess.Popen(["codex", "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, env={**os.environ, "CODEX_HOME": home}, text=True)
    except OSError:
        return say("USAGE-FAILED", "codex", "the codex command could not run on this worker")
    lines = queue.Queue()
    def pump():
        for line in child.stdout:
            lines.put(line)
        lines.put(None)
    threading.Thread(target=pump, daemon=True).start()
    def send(message):
        child.stdin.write(json.dumps(message) + "\n")
        child.stdin.flush()
    try:
        send({"id": 1, "method": "initialize", "params": {
            "clientInfo": {"name": "hephaestus", "title": "Hephaestus", "version": "1"}, "capabilities": None}})
        deadline = time.monotonic() + TIMEOUT
        while True:
            try:
                line = lines.get(timeout=max(deadline - time.monotonic(), 0.01))
            except queue.Empty:
                return say("USAGE-FAILED", "codex", "the Codex app server did not answer")
            if line is None:
                return say("USAGE-FAILED", "codex", "the Codex app server stopped before it answered")
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if not isinstance(message, dict) or message.get("id") not in (1, 2):
                continue
            error = message.get("error")
            if error is not None:
                text = error.get("message") if isinstance(error, dict) else None
                return say("USAGE-FAILED", "codex", text if isinstance(text, str) else "the Codex app server refused the read")
            if message["id"] == 1:
                send({"method": "initialized"})
                send({"id": 2, "method": "account/rateLimits/read"})
            else:
                return say("USAGE", "codex", compact(message.get("result")))
    except (BrokenPipeError, OSError):
        return say("USAGE-FAILED", "codex", "the Codex app server stopped before it answered")
    finally:
        child.kill()

claude()
codex()
PY
