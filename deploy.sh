#!/usr/bin/env bash
# streammm end-to-end deployer.
#
# One command from a fresh clone to a live stream:
#   ./deploy.sh              full run: config, Worker deploy, origin build+start
#   ./deploy.sh --worker     only deploy the Cloudflare Worker
#   ./deploy.sh --origin     only build and start the origin
#   ./deploy.sh --dry-run    print what would happen, change nothing
#
# Env overrides:
#   STREAM_PASSWORD   permanent viewer password (default: keep existing, else 8858)
#   STREAM_TOKEN      publisher stream key (default: keep existing, else generate)
#   WORKER_NAME       Cloudflare Worker name (default: from wrangler.jsonc)
#
# The stream key lives in config.json (mode 600, gitignored) and is passed
# to the Worker as a var on every deploy, so redeploys never drop it.
# The viewer password is stored only as a SHA-256 hash in config.json.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"

MODE="all"
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --worker) MODE="worker" ;;
    --origin) MODE="origin" ;;
    --dry-run) DRY_RUN=1 ;;
    *) echo "unknown arg: $arg" >&2; exit 2 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
run() {
  if [ "$DRY_RUN" = 1 ]; then printf '  [dry-run] %s\n' "$*"; else "$@"; fi
}

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "missing dependency: $1 ($2)" >&2
    exit 1
  }
}

sha256_hex() {
  if command -v shasum >/dev/null 2>&1; then
    printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1
  else
    printf '%s' "$1" | sha256sum | cut -d' ' -f1
  fi
}

# --- config.json: create or reuse, never clobber an existing token --------
ensure_config() {
  need python3 "install python3"
  STREAM_PASSWORD="${STREAM_PASSWORD:-}" STREAM_TOKEN="${STREAM_TOKEN:-}" \
  DRY_RUN="$DRY_RUN" python3 - <<'PY'
import hashlib, json, os, secrets, sys

path = "config.json"
cfg = {}
if os.path.exists(path):
    with open(path) as f:
        cfg = json.load(f)

token = os.environ.get("STREAM_TOKEN") or cfg.get("token") or secrets.token_hex(24)
cfg["host"] = cfg.get("host") or "127.0.0.1"
cfg["port"] = cfg.get("port") or 8080
cfg["token"] = token

access = cfg.get("access") or {}
password = os.environ.get("STREAM_PASSWORD")
if password:
    access["password_hash"] = hashlib.sha256(password.encode()).hexdigest()
elif not access.get("password_hash"):
    access["password_hash"] = hashlib.sha256(b"8858").hexdigest()
    print("viewer password: 8858 (set STREAM_PASSWORD to change it)")
access["unattended"] = True
cfg["access"] = access

if os.environ.get("DRY_RUN") == "1":
    print("  [dry-run] would write config.json (token kept or generated, password hash set)")
else:
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(cfg, f, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    print("config.json ready (mode 600)")

# Hand the token back to the shell without printing it to the terminal log
# more than necessary: it is already in config.json.
with open(".deploy-token", "w") as f:
    f.write(token)
os.chmod(".deploy-token", 0o600)
PY
  TOKEN="$(cat .deploy-token)"
  rm -f .deploy-token
}

# --- Cloudflare Worker ------------------------------------------------------
deploy_worker() {
  need node "install Node.js 20+"
  say "Cloudflare Worker"
  cd cloudflare
  if [ ! -d node_modules ]; then
    run npm install --ignore-scripts
  fi
  if ! npx wrangler whoami >/dev/null 2>&1; then
    if [ "$DRY_RUN" = 1 ]; then
      echo "  [dry-run] would run: npx wrangler login"
    else
      echo "Not logged in to Cloudflare. Opening login..."
      npx wrangler login
    fi
  fi
  # STREAM_TOKEN goes as a var: secret put fails when the binding already
  # exists as a var, and a plain deploy would drop vars not in wrangler.jsonc.
  if [ "$DRY_RUN" = 1 ]; then
    echo "  [dry-run] npx wrangler deploy --var EDGE_PUBLIC:on --var STREAM_TOKEN:<from config.json>"
  else
    npx wrangler deploy --var EDGE_PUBLIC:on --var "STREAM_TOKEN:$TOKEN"
  fi
  cd ..
}

worker_url() {
  # Best effort: derive from the last deploy output is fragile, so ask the
  # config the origin already has, else print the generic form.
  python3 - <<'PY'
import json, os
url = ""
if os.path.exists("config.json"):
    cfg = json.load(open("config.json"))
    url = (cfg.get("cloudflare") or {}).get("watch_url", "")
print(url.replace("wss://", "https://").replace("ws://", "http://").removesuffix("/watch") if url else "")
PY
}

set_publish_url() {
  # After a first deploy the workers.dev URL is known only from wrangler
  # output; if config has no publish_url yet, ask once and save it.
  local current
  current=""
  if [ -f config.json ]; then
    current="$(python3 -c "import json;print((json.load(open('config.json')).get('cloudflare') or {}).get('publish_url',''))")"
  fi
  if [ -n "$current" ]; then
    echo "publish_url already set: $current"
    return
  fi
  if [ "$DRY_RUN" = 1 ]; then
    echo "  [dry-run] would prompt for the workers.dev URL and save publish/watch URLs"
    return
  fi
  printf 'Paste the deployed Worker URL (https://...workers.dev): '
  read -r base
  base="${base%/}"
  python3 - "$base" <<'PY'
import json, sys
base = sys.argv[1]
ws = base.replace("https://", "wss://").replace("http://", "ws://")
cfg = json.load(open("config.json"))
cfg["cloudflare"] = {"publish_url": ws + "/publish", "watch_url": ws + "/watch"}
with open("config.json", "w") as f:
    json.dump(cfg, f, indent=2)
    f.write("\n")
print("saved publish/watch URLs")
PY
}

# --- Origin -----------------------------------------------------------------
start_origin() {
  need cargo "install Rust via rustup"
  need ffmpeg "brew install ffmpeg (macOS) or your package manager"
  say "Origin (build + start)"
  run cargo build --release
  local url
  url="$(worker_url)"
  say "Live"
  echo "  host UI : http://127.0.0.1:8080  (host token is in config.json)"
  if [ -n "$url" ]; then
    echo "  watch   : $url  (viewer password, default 8858)"
  fi
  echo "  Ctrl+C stops the origin. macOS: grant Screen Recording to your"
  echo "  terminal app or the stream will be black."
  if [ "$DRY_RUN" = 1 ]; then
    echo "  [dry-run] would run: ./target/release/streamaid -c config.json"
    return
  fi
  exec ./target/release/streamaid -c config.json
}

say "streammm deploy (mode=$MODE dry_run=$DRY_RUN)"
ensure_config
case "$MODE" in
  worker) deploy_worker; set_publish_url ;;
  origin) start_origin ;;
  all) deploy_worker; set_publish_url; start_origin ;;
esac
