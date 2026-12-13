# AI 5h Window

Automated 5-hour rolling quota scheduler for **ChatGPT**, **Claude** (including **Claude Code**), and **Gemini** — available as both a Chrome/Edge extension and a zero-dependency Node.js CLI companion.

![AI 5h Window — How It Works](assets/how-it-works.gif)

On every 5-hour reset (cycling continuously until stopped):
1. **Queued future messages** → sends them one by one (waiting for each reply to finish; pauses if a new rate limit hits mid-queue).
2. **Paused chats on a rate-limit banner** → injects and submits `"proceed"` to resume automatically.
3. **No paused chats waiting** → sends `"hi"` in an **existing** open tab (or CLI session) to kick off the next 5-hour window immediately.

---

## Repository Layout

- `extension/` — Chrome / Edge Manifest V3 extension (**AI 5h Window v3.1.10**)
- `cli/` — Zero-dependency Node.js CLI companion (**AI 5h CLI v1.0.0**) for **Claude Code CLI** and **OpenAI Codex CLI**

---

## 1. Browser Extension (`extension/`)

### Features
- **Independent 5-hour timers** for **ChatGPT** (`chatgpt.com`), **Claude / Claude Code Web** (`claude.ai`, `claude.ai/code`), and **Gemini / Antigravity** (`gemini.google.com`, `antigravity.google.com`).
- **Account-wide & persistent:** Shared across all browser windows and survives browser restarts & extension reloads — only stops when you click **Stop**.
- **Flexible sync:** Set `Reset in` (`2h 0m`) or `Reset at` (`06:30`) to align with an active window or skip overnight hours. Clicking **Sync** starts the timer immediately and protects your manual schedule from banner overwrites.
- **Future Messages Queue:** Queue prompts for specific tabs across any browser window or `+ New chat`; messages to the same tab drain strictly one by one after each reply finishes.
- **Shared Claude Code clock:** Pinging `"hi"` on `claude.ai` starts the shared 5-hour session window for Claude Code CLI & IDE as well.

### Install (Chrome / Edge)
1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder.

### Run Extension Tests
```bash
npm test --prefix extension
```

---

## 2. Local CLI Companion (`cli/`)

For terminal **Claude Code CLI** and **OpenAI Codex CLI** sessions. See [`cli/README.md`](cli/README.md) for full options.

### Option A — Headless CLI (`claude -p` / `claude -c -p` / `codex exec`)
```bash
# Start at 06:30, then cycle every 5 hours automatically
node cli/ai-5h-cli.mjs run --platform claude --at 06:30

# Start in 2 hours and resume a paused project with "proceed"
node cli/ai-5h-cli.mjs run --platform claude --in 2h --continue-dir /path/to/repo

# Queue future prompts (drained one by one on reset)
node cli/ai-5h-cli.mjs queue add "Finish auth tests" --dir /path/to/repo
```

### Option B — Live Interactive `tmux` Pane (`--mode tmux`)
```bash
# Injects queued prompts, "proceed" if rate-limited, or "hi" if idle
node cli/ai-5h-cli.mjs run --mode tmux --tmux claude:0.0 --at 06:30
```

### Run CLI Tests
```bash
npm test --prefix cli
```
