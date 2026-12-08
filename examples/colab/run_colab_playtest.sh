#!/usr/bin/env bash
# run_colab_playtest.sh — self-contained Linux VM driver for running @mcptoolshop/ai-playtest
# inside a colab-runner v0.3.0 window with local Ollama seats, monotonic progress heartbeats,
# and clean resume support.
set -euo pipefail

MODE="gpu"
CONFIG_PATH=""
SEATS_FILE=""
LABEL="colab"
AI_PLAYTEST_TAR=""
TARGET_GAME_TAR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --config) CONFIG_PATH="$2"; shift 2 ;;
    --seats-file) SEATS_FILE="$2"; shift 2 ;;
    --label) LABEL="$2"; shift 2 ;;
    --ai-playtest-tar) AI_PLAYTEST_TAR="$2"; shift 2 ;;
    --target-game-tar) TARGET_GAME_TAR="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

OUT_DIR="${CR_OUT_DIR:-$PWD/out}"
PROG_DIR="$OUT_DIR/progress"
RUNS_DIR="$OUT_DIR/playtest_runs"
mkdir -p "$PROG_DIR" "$RUNS_DIR"

ensure_node20() {
  if command -v node >/dev/null 2>&1; then
    local major
    major="$(node -p 'Number(process.versions.node.split(".")[0])')"
    if [[ "$major" -ge 20 ]]; then
      return 0
    fi
  fi
  echo "[playtest] Node >= 20 required (found: $(node -v 2>/dev/null || echo none))" >&2
  return 1
}

unpack_archives() {
  if [[ -n "$AI_PLAYTEST_TAR" && ! -d "$PWD/ai_playtest" ]]; then
    mkdir -p "$PWD/ai_playtest"
    tar -xzf "$AI_PLAYTEST_TAR" -C "$PWD/ai_playtest"
  fi
  if [[ -n "$TARGET_GAME_TAR" && ! -d "$PWD/target_game" ]]; then
    mkdir -p "$PWD/target_game"
    tar -xzf "$TARGET_GAME_TAR" -C "$PWD/target_game"
  fi
}

CLI_JS="$PWD/ai_playtest/dist/cli.js"
if [[ ! -f "$CLI_JS" && -f "$PWD/dist/cli.js" ]]; then
  CLI_JS="$PWD/dist/cli.js"
fi

build_common_args() {
  COMMON_ARGS=("$CONFIG_PATH" "--runs-dir" "$RUNS_DIR")
  if [[ -n "$SEATS_FILE" ]]; then
    COMMON_ARGS+=("--seats-file" "$SEATS_FILE")
  fi
  if [[ -n "${PLAYTEST_GAME_CMD:-}" ]]; then
    COMMON_ARGS+=("--game-cmd" "$PLAYTEST_GAME_CMD")
  fi
}

build_run_args() {
  RUN_ARGS=(
    "run" "${COMMON_ARGS[@]}"
    "--label" "$LABEL"
    "--serial"
    "--resume"
    "--progress-dir" "$PROG_DIR"
  )
  if [[ -n "${PLAYTEST_TURNS:-}" ]]; then
    RUN_ARGS+=("--turns" "$PLAYTEST_TURNS")
  fi
  if [[ -n "${PLAYTEST_RUNS:-}" ]]; then
    RUN_ARGS+=("--runs" "$PLAYTEST_RUNS")
  fi
  if [[ -n "${PLAYTEST_PROFILE:-}" ]]; then
    RUN_ARGS+=("--profile" "$PLAYTEST_PROFILE")
  fi
  if [[ -n "${PLAYTEST_PERSONAS:-}" ]]; then
    RUN_ARGS+=("--personas" "$PLAYTEST_PERSONAS")
  fi
  if [[ -n "${PLAYTEST_SEATS:-}" ]]; then
    RUN_ARGS+=("--seats" "$PLAYTEST_SEATS")
  fi
}

ensure_node20
unpack_archives

if [[ ! -f "$CLI_JS" ]]; then
  if [[ -f "$PWD/ai_playtest/dist/cli.js" ]]; then
    CLI_JS="$PWD/ai_playtest/dist/cli.js"
  else
    echo "[playtest] missing built dist/cli.js (expected $CLI_JS)" >&2
    exit 1
  fi
fi

if [[ -n "${PLAYTEST_SETUP_CMD:-}" && "$MODE" != "local-cpu" ]]; then
  echo "[playtest] running game setup hook"
  bash -lc "$PLAYTEST_SETUP_CMD"
fi

build_common_args

if [[ "$MODE" == "validate-setup" ]]; then
  node "$CLI_JS" check "${COMMON_ARGS[@]}"
  printf '{"mode":"validate-setup","status":"ok","label":"%s"}\n' "$LABEL" > "$OUT_DIR/playtest_setup.json"
  exit 0
fi

if [[ "$MODE" == "local-cpu" ]]; then
  # Zero-spend rehearsal: spin up an ephemeral local Ollama HTTP stub on 127.0.0.1
  # and run 2 turns through the real dist/cli.js to prove archive, config, progress,
  # and output collection end-to-end without touching any GPU or paid API.
  STUB_LOG="$OUT_DIR/local_cpu_stub.log"
  PORT_FILE="$OUT_DIR/local_cpu_stub.port"
  node - "$PORT_FILE" "$CONFIG_PATH" >"$STUB_LOG" 2>&1 <<'NODE_STUB' &
const http = require('node:http');
const fs = require('node:fs');
const portFile = process.argv[2];
const cfgPath = process.argv[3];
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const criteria = (cfg.criteria || []).map((c) => ({ id: c.id, met: true, evidence: 'local-cpu dry-run stub' }));
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let wantJson = false;
    try { wantJson = JSON.parse(body).format === 'json'; } catch {}
    const content = wantJson
      ? JSON.stringify({
          alive: true,
          summary: 'Local CPU dry-run stub verification.',
          criteria,
          highlights: ['Dry-run contract verified'],
          deadSpots: [],
          confusions: [],
          wouldPlayAgain: true,
        })
      : 'look';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: { content }, done_reason: 'stop', prompt_eval_count: 64 }));
  });
});
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(portFile, String(server.address().port), 'utf8');
});
setInterval(() => {}, 10000);
NODE_STUB
  STUB_PID=$!
  trap 'kill "$STUB_PID" 2>/dev/null || true' EXIT
  for _ in $(seq 1 50); do
    [[ -s "$PORT_FILE" ]] && break
    sleep 0.1
  done
  STUB_PORT="$(cat "$PORT_FILE")"
  export OLLAMA_HOST="http://127.0.0.1:${STUB_PORT}"
  export PLAYTEST_TURNS="2"
  unset PLAYTEST_PROFILE PLAYTEST_PERSONAS PLAYTEST_RUNS
  build_run_args
  node "$CLI_JS" "${RUN_ARGS[@]}"
  exit 0
fi

# Live GPU mode: ensure local Ollama daemon is running on loopback, pull only required tags.
if ! command -v ollama >/dev/null 2>&1; then
  echo "[playtest] installing pinned ollama v0.40.21 on Linux VM"
  OLLAMA_ARCHIVE="/tmp/ollama-linux-amd64.tar.zst"
  OLLAMA_SHA256="cd138f8e33433ad7d5c227859e7dc04f6333e69fb1ad1729da5d972602064d7b"
  curl -fsSL "https://github.com/ollama/ollama/releases/download/v0.40.21/ollama-linux-amd64.tar.zst" -o "$OLLAMA_ARCHIVE"
  echo "${OLLAMA_SHA256}  ${OLLAMA_ARCHIVE}" | sha256sum -c -
  OLLAMA_PREFIX="${OLLAMA_INSTALL_PREFIX:-/usr/local}"
  mkdir -p "$OLLAMA_PREFIX"
  tar --zstd -xf "$OLLAMA_ARCHIVE" -C "$OLLAMA_PREFIX"
  rm -f "$OLLAMA_ARCHIVE"
  export PATH="${OLLAMA_PREFIX}/bin:${PATH}"
fi

OLLAMA_LOG="$OUT_DIR/ollama.log"
export OLLAMA_HOST="127.0.0.1:11434"
export OLLAMA_MAX_LOADED_MODELS="1"
ollama serve >"$OLLAMA_LOG" 2>&1 &
OLLAMA_PID=$!
trap 'kill "$OLLAMA_PID" 2>/dev/null || true' EXIT

for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

MODELS="$(node - "$CONFIG_PATH" "${SEATS_FILE:-}" <<'NODE_MODELS'
const fs = require('node:fs');
const cfgPath = process.argv[2];
const seatsPath = process.argv[3];
let seats;
if (seatsPath) {
  const raw = JSON.parse(fs.readFileSync(seatsPath, 'utf8'));
  seats = Array.isArray(raw) ? raw : raw.seats;
} else {
  seats = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).seats;
}
const seen = new Set();
for (const s of seats || []) {
  if ((s.provider || 'openrouter') === 'ollama' && s.model && !seen.has(s.model)) {
    seen.add(s.model);
    console.log(s.model);
  }
}
NODE_MODELS
)"

PULL_IDX=0
while IFS= read -r model; do
  [[ -z "$model" ]] && continue
  echo "[playtest] pulling local ollama model: $model"
  ollama pull "$model"
  printf '{"event":"model_pulled","model":"%s","index":%d}\n' "$model" "$PULL_IDX" > "$PROG_DIR/pull_$(printf '%03d' "$PULL_IDX").json"
  PULL_IDX=$((PULL_IDX + 1))
done <<< "$MODELS"

export OLLAMA_HOST="http://127.0.0.1:11434"
build_run_args
node "$CLI_JS" "${RUN_ARGS[@]}"
