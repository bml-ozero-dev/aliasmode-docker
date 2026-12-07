#!/bin/sh
set -eu

APP_ROOT="/app"
DATA_ROOT="${ACCOUNT_BROWSER_DATA:-/data/account-browser}"
PERSONAL_ROOT="${PERSONAL_DIR:-$DATA_ROOT/remote-personal}"
IDLE_ROOT="${REMOTE_IDLE_ROOT:-$PERSONAL_ROOT/native-idle}"

export ACCOUNT_BROWSER_DATA="$DATA_ROOT"
export PERSONAL_REMOTE="${PERSONAL_REMOTE:-1}"
export PERSONAL_DIR="$PERSONAL_ROOT"
export REMOTE_IDLE_ROOT="$IDLE_ROOT"
export BUN_BIN="${BUN_BIN:-/usr/local/bin/bun}"

mkdir -p "$DATA_ROOT/logs" "$DATA_ROOT/mihomo" "$IDLE_ROOT" /var/lib/account-browser-remote /tmp/.X11-unix
chmod 700 /var/lib/account-browser-remote
chmod 1777 /tmp/.X11-unix
chmod -R a+rX "$IDLE_ROOT" 2>/dev/null || true

export MIHOMO_BIN="${MIHOMO_BIN:-/usr/local/bin/mihomo}"
export MIHOMO_DATA_DIR="${MIHOMO_DATA_DIR:-$DATA_ROOT/mihomo}"
export MIHOMO_CONFIG_FILE="${MIHOMO_CONFIG_FILE:-$MIHOMO_DATA_DIR/config.yaml}"
mkdir -p "$(dirname "$MIHOMO_CONFIG_FILE")"
if [ ! -f "$MIHOMO_CONFIG_FILE" ] && [ -f "$APP_ROOT/packaging/mihomo-template.yaml" ]; then
  cp "$APP_ROOT/packaging/mihomo-template.yaml" "$MIHOMO_CONFIG_FILE"
  chmod 600 "$MIHOMO_CONFIG_FILE"
fi

# Ensure persisted browser worker users exist after container recreation
if [ -f /var/lib/account-browser-remote/registry.json ]; then
  node -e '
    const fs = require("fs");
    const cp = require("child_process");
    const reg = JSON.parse(fs.readFileSync("/var/lib/account-browser-remote/registry.json", "utf8"));
    for (const info of Object.values(reg)) {
      if (!info || !/^ar-[a-f0-9]+$/.test(info.user || "")) continue;
      const check = cp.spawnSync("id", [info.user], { stdio: "ignore" });
      if (check.status !== 0) {
        cp.execFileSync("useradd", ["-m", "-s", "/bin/bash", info.user], { stdio: "ignore" });
      }
      if (fs.existsSync("/home/" + info.user)) {
        cp.execFileSync("chown", ["-R", info.user + ":" + info.user, "/home/" + info.user], { stdio: "ignore" });
      }
    }
  '
fi
rm -f /home/ar-*/browser-profile/SingletonLock /home/ar-*/browser-profile/SingletonCookie /home/ar-*/browser-profile/SingletonSocket

if [ ! -f "$DATA_ROOT/basic-privacy.json" ]; then
  cp "$APP_ROOT/packaging/basic-privacy-template.json" "$DATA_ROOT/basic-privacy.json"
fi

if [ ! -f "$DATA_ROOT/runtime-config.json" ]; then
  cp "$APP_ROOT/packaging/runtime-template.json" "$DATA_ROOT/runtime-config.json"
fi

if [ ! -f "$DATA_ROOT/wps-sync.json" ] || [ ! -f "$DATA_ROOT/wps-sync.secret.dpapi" ]; then
  CONNECTION_FILE="${PERSONAL_CONNECTION_FILE:-}"
  if [ -z "$CONNECTION_FILE" ]; then
    CONNECTION_FILE="$DATA_ROOT/personal-connection.json"
    if [ ! -f "$CONNECTION_FILE" ]; then
      CONNECTION_FILE="$APP_ROOT/personal-connection.json"
    fi
  fi
  if [ -f "$CONNECTION_FILE" ]; then
    "$BUN_BIN" "$APP_ROOT/packaging/import-personal-connection.ts" "$DATA_ROOT" "$CONNECTION_FILE"
  else
    echo "WPS personal connection file is absent. Skipping import and continuing startup."
  fi
fi

node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const cfg = JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
  cfg.originalRuntimeDescriptor = process.argv[2] + "/agent-runtime.json";
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
' "$APP_ROOT/remote-entry/config.json" "$DATA_ROOT"

PRIVATE_JSON="$DATA_ROOT/server-private.json"
if [ -n "${COMPANY_PASSWORD:-}" ]; then
  node -e '
    const fs = require("fs");
    fs.writeFileSync(process.argv[1], JSON.stringify({ password: process.env.COMPANY_PASSWORD }), { mode: 0o600 });
  ' "$PRIVATE_JSON"
else
  if [ ! -f "$PRIVATE_JSON" ]; then
    node -e '
      const fs = require("fs");
      const crypto = require("crypto");
      const password = crypto.randomBytes(24).toString("base64url");
      fs.writeFileSync(process.argv[1], JSON.stringify({ password }), { mode: 0o600 });
    ' "$PRIVATE_JSON"
  fi
  COMPANY_PASSWORD="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).password)' "$PRIVATE_JSON")"
  export COMPANY_PASSWORD
fi
chmod 600 "$PRIVATE_JSON"

if [ -z "${DISPLAY:-}" ]; then
  export DISPLAY=:99
  Xvfb "$DISPLAY" -screen 0 1920x1080x24 -nolisten tcp > "$DATA_ROOT/logs/xvfb.log" 2>&1 &
  XVFB_PID=$!
  i=0
  until xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; do
    if [ "$i" -ge 20 ] || ! kill -0 "$XVFB_PID" 2>/dev/null; then
      echo "Local browser display failed to start; see $DATA_ROOT/logs/xvfb.log" >&2
      exit 1
    fi
    i=$((i + 1))
    sleep 0.25
  done
fi

cd "$APP_ROOT"
"$BUN_BIN" "$APP_ROOT/local-service.ts" >> "$DATA_ROOT/logs/service-console.log" 2>> "$DATA_ROOT/logs/service-errors.log" &
LOCAL_PID=$!

cleanup() {
  if [ -n "${REMOTE_PID:-}" ] && kill -0 "$REMOTE_PID" 2>/dev/null; then
    kill -TERM "$REMOTE_PID" 2>/dev/null || true
    wait "$REMOTE_PID" 2>/dev/null || true
  fi
  if [ -f "$DATA_ROOT/agent-runtime.json" ]; then
    NONCE="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).nonce || "")' "$DATA_ROOT/agent-runtime.json" 2>/dev/null || true)"
    if [ -n "$NONCE" ]; then
      curl -fsS -X POST "http://127.0.0.1:50420/local/shutdown" -H "Authorization: Bearer $NONCE" >/dev/null 2>&1 || true
    fi
  fi
  if kill -0 "$LOCAL_PID" 2>/dev/null; then
    kill -TERM "$LOCAL_PID" 2>/dev/null || true
    wait "$LOCAL_PID" 2>/dev/null || true
  fi
  if [ -n "${XVFB_PID:-}" ]; then
    kill -TERM "$XVFB_PID" 2>/dev/null || true
    wait "$XVFB_PID" 2>/dev/null || true
  fi
  exit 0
}
trap cleanup TERM INT

READY=0
i=0
while [ "$i" -lt 60 ]; do
  if ! kill -0 "$LOCAL_PID" 2>/dev/null; then
    echo "local-service exited unexpectedly; check $DATA_ROOT/logs/service-errors.log" >&2
    cat "$DATA_ROOT/logs/service-errors.log" >&2 || true
    exit 1
  fi
  if curl -fsS "http://127.0.0.1:50420/ui/api/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  i=$((i + 1))
  sleep 0.5
done

if [ "$READY" -ne 1 ]; then
  echo "local-service did not become ready in time" >&2
  exit 1
fi

export COMPANY_HOST="${COMPANY_HOST:-0.0.0.0}"
export COMPANY_PORT="${COMPANY_PORT:-14800}"
export PERSONAL_IDLE_MS="${PERSONAL_IDLE_MS:-180000}"
export COMPANY_MAX_CONTEXTS="${COMPANY_MAX_CONTEXTS:-8}"
export COMPANY_MAX_PER_OWNER="${COMPANY_MAX_PER_OWNER:-2}"
export COMPANY_RESERVE_GB="${COMPANY_RESERVE_GB:-1}"

node "$APP_ROOT/remote-entry/service.mjs" &
REMOTE_PID=$!
wait "$REMOTE_PID"
