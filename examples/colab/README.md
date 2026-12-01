# Running `ai-playtest` on Colab via `colab-runner`

This folder pairs `@mcptoolshop/ai-playtest` with `colab-runner` (`v0.3.0+`) so multi-family
open-weight playtests and persona profiles run unattended on Colab GPUs (`L4 24 GB` or `A100 40 GB`)
using a local Ollama daemon inside the VM (`$0` API spend, no `OPENROUTER_API_KEY`).

## Files

- `seats-l4.json` — 3 distinct families sized for `L4` (`qwen3:14b`, `mistral-nemo:12b`, `gemma3:12b`) under `--serial` (`OLLAMA_MAX_LOADED_MODELS=1`).
- `seats-a100.json` — 3 distinct families sized for `A100 40 GB` (`qwen3:32b`, `mistral-small:24b`, `gemma3:27b`).
- `run_colab_playtest.sh` — VM entrypoint supporting `--mode validate-setup`, `--mode local-cpu` (`$0` HTTP stub rehearsal), and `--mode gpu` (installs/starts Ollama, pulls only active tags, runs `dist/cli.js run --serial --resume --progress-dir`, cleans up).
- `colab-window.toml` — reference `colab-runner` window spec (`progress_glob = "progress/*"`).

## Per-game setup tiers

| Tier | Games / Runtimes | Driver | What to stage |
|---|---|---|---|
| **1 — Node / Python** | `mcp-arcade-cabinets` (Harrow Gate, Ghost), `portlight`, `claude-rpg` | `rpc` (`game.command`) / `stdio` | Repo tarball + portable `.playtest.json` |
| **2 — Rust TUI** | `saints-mile`, `escape-the-valley` | `pty` (`node-pty`) | Linux `x86_64` release binary + `--game-cmd ./<bin>` |
| **3 — Godot 4 headless** | `portlight-bounty`, `fractured-road`, `salt-road` | `rpc` (`godot --headless`) | Pinned Godot Linux binary via `PLAYTEST_SETUP_CMD` + `--game-cmd ./godot` |

Note on `A100` caps: `colab-runner` reserves `cleanup_bound_s * max_rate / 3600` before tripping;
set `cap >= 10.0` CU for `A100` (`max_rate = 9.5`) and `cap >= 4.0` CU for `L4` (`max_rate = 2.5`).
