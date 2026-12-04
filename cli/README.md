# AI 5h CLI Companion (Claude Code CLI & Codex CLI)

Zero-dependency Node.js companion for terminal-based **Claude Code CLI** and **OpenAI Codex CLI** 5-hour windows.
Cycles continuously every 5 hours (never stops after one ping).

## Option A — Headless CLI Mode (`claude -p` / `claude -c -p` / `codex exec`)

Best when you want to kick off the shared 5-hour window automatically, resume a paused project with `"proceed"`, or drain queued future prompts one by one.

```bash
# Start at 06:30 tomorrow (skip overnight), then cycle every 5 hours automatically
node ai-5h-cli.mjs run --platform claude --at 06:30

# Or start in 2 hours and resume your paused project directory with "proceed"
node ai-5h-cli.mjs run --platform claude --in 2h --continue-dir /path/to/my-project

# Same for OpenAI Codex CLI
node ai-5h-cli.mjs run --platform codex --in 2h30m --continue-dir /path/to/my-project
```

### Queue future prompts (sent one by one on reset)
```bash
node ai-5h-cli.mjs queue add "Finish the auth refactor and run tests" --dir /path/to/my-project
node ai-5h-cli.mjs queue add "Summarize all changed files" --dir /path/to/my-project
node ai-5h-cli.mjs queue list
```

## Option B — Live Interactive `tmux` Mode (`--mode tmux`)

Best when you already have an interactive `claude` (or `codex`) session open inside `tmux`:
- Inspects the pane for `"You've hit your session limit"` / `"5-hour limit reached"`
- Injects queued prompts one by one (waiting while Claude is streaming)
- Sends `"proceed"` if paused on a limit, or `"hi"` if idle

```bash
# 1. Run Claude Code inside tmux
tmux new -s claude
claude

# 2. In another terminal, attach the 5h scheduler to that pane
node ai-5h-cli.mjs run --mode tmux --tmux claude:0.0 --at 06:30
```

## Dry-Run / Cron One-Shot
```bash
# Test safely without sending anything
node ai-5h-cli.mjs run --platform claude --once --dry-run

# Single check (for cron or Windows Task Scheduler)
node ai-5h-cli.mjs run --platform claude --once
```
