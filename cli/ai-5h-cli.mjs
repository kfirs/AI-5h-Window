#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import {
    MINUTE_MS, DEFAULT_WINDOW_MINUTES, DEFAULT_STATE_DIR,
    parseDurationMs, parseClockTargetMs,
    readQueue, writeQueue, enqueuePrompt, executeResetCycle
} from './lib.mjs';

function runCommand(bin, args, opts = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, {
            cwd: opts.cwd || process.cwd(),
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: process.platform === 'win32',
            windowsHide: true
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => { stdout += d.toString(); });
        child.stderr.on('data', d => { stderr += d.toString(); });
        child.on('error', reject);
        child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
    });
}

function parseArgs(argv) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
            const raw = a.slice(2);
            const eq = raw.indexOf('=');
            if (eq >= 0) {
                flags[raw.slice(0, eq)] = raw.slice(eq + 1);
                continue;
            }
            const next = argv[i + 1];
            if (!next || next.startsWith('--')) {
                flags[raw] = true;
            } else {
                flags[raw] = next;
                i++;
            }
        } else {
            positional.push(a);
        }
    }
    return { positional, flags };
}

function printHelp() {
    console.log(`AI 5h CLI — Continuous 5-hour window runner for Claude Code CLI & Codex CLI

USAGE:
  Option A (Headless — runs claude -p / claude -c -p or codex exec):
    node ai-5h-cli.mjs run --platform claude [--in 2h30m | --at 06:30] [--continue-dir /path/to/repo]
    node ai-5h-cli.mjs run --platform codex  [--in 2h | --at 06:30] [--continue-dir /path/to/repo]

  Option B (Live interactive tmux pane — detects paused limit & injects proceed/hi/queue):
    node ai-5h-cli.mjs run --mode tmux --tmux main:0.0 [--platform claude] [--in 2h | --at 06:30]

  Future Messages Queue (drained automatically on 5h reset):
    node ai-5h-cli.mjs queue add "Finish unit tests" [--platform claude] [--dir /path/to/repo] [--fresh]
    node ai-5h-cli.mjs queue list [--platform claude]
    node ai-5h-cli.mjs queue clear [--platform claude]

OPTIONS:
  --platform <claude|codex>   CLI platform (default: claude)
  --mode <headless|tmux>      Execution mode (default: headless)
  --tmux <target>             tmux session/window/pane target (e.g. dev:0.0)
  --in <duration>             First reset delay (e.g. 2h, 2h30m, 45m, 7h)
  --at <HH:MM>                First reset clock time in 24h format (e.g. 06:30)
  --window <minutes>          Repeating cycle length in minutes (default: 300 = 5h)
  --continue-dir <path>       Resume paused session in this folder with "proceed"
  --proceed <text>            Message for paused sessions (default: proceed)
  --ping <text>               Kickoff message when idle (default: hi)
  --once                      Run a single check immediately (great for cron/Task Scheduler)
  --dry-run                   Print what would be executed without sending anything
`);
}

function formatTime(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

async function sleepUntil(targetAt) {
    while (Date.now() < targetAt) {
        const remaining = targetAt - Date.now();
        await new Promise(r => setTimeout(r, Math.min(remaining, 15_000)));
    }
}

async function main() {
    const { positional, flags } = parseArgs(process.argv.slice(2));
    const cmd = positional[0];
    const platform = String(flags.platform || 'claude').toLowerCase();
    const stateDir = flags['state-dir'] ? path.resolve(flags['state-dir']) : DEFAULT_STATE_DIR;

    if (!cmd || cmd === 'help' || flags.help) {
        printHelp();
        return;
    }

    if (cmd === 'queue') {
        const sub = positional[1] || 'list';
        if (sub === 'add') {
            const text = positional.slice(2).join(' ').trim();
            if (!text) {
                console.error('Usage: node ai-5h-cli.mjs queue add "Your prompt" [--dir /path] [--platform claude]');
                process.exit(1);
            }
            const res = enqueuePrompt({
                text,
                platform,
                dir: flags.dir || process.cwd(),
                continueSession: !flags.fresh,
                stateDir
            });
            console.log(`Queued #${res.count} (${platform}, ${res.item.continueSession ? 'continue' : 'fresh'}, dir=${res.item.dir}): "${res.item.text}"`);
            return;
        }
        if (sub === 'list') {
            const items = readQueue(platform, stateDir);
            if (!items.length) {
                console.log(`No queued messages for ${platform}.`);
                return;
            }
            items.forEach((it, idx) => {
                console.log(`${idx + 1}. [${it.continueSession ? 'continue' : 'fresh'}] (${it.dir}) ${it.text}`);
            });
            return;
        }
        if (sub === 'clear') {
            writeQueue([], platform, stateDir);
            console.log(`Cleared queue for ${platform}.`);
            return;
        }
        console.error(`Unknown queue subcommand: ${sub}`);
        process.exit(1);
    }

    if (cmd !== 'run') {
        console.error(`Unknown command: ${cmd}`);
        printHelp();
        process.exit(1);
    }

    const mode = flags.tmux ? 'tmux' : String(flags.mode || 'headless').toLowerCase();
    const windowMinutes = Math.max(1, Number(flags.window) || DEFAULT_WINDOW_MINUTES);
    const windowMs = windowMinutes * MINUTE_MS;
    const log = msg => console.log(`[${formatTime(Date.now())}] ${msg}`);

    const runOne = () => executeResetCycle({
        platform,
        mode,
        tmuxTarget: flags.tmux || null,
        continueDir: flags['continue-dir'] || null,
        pingDir: flags.dir || process.cwd(),
        proceedMessage: typeof flags.proceed === 'string' ? flags.proceed : 'proceed',
        pingMessage: typeof flags.ping === 'string' ? flags.ping : 'hi',
        stateDir,
        dryRun: !!flags['dry-run'],
        runCommand,
        log
    });

    if (flags.once) {
        const res = await runOne();
        log(`Done (${res.action}, sent=${res.sentCount ?? 0}).`);
        return;
    }

    let nextResetAt;
    if (flags.at) {
        nextResetAt = parseClockTargetMs(flags.at);
        if (!nextResetAt) throw new Error('Invalid --at time. Use 24h HH:MM (e.g. --at 06:30).');
    } else if (flags.in) {
        const delta = parseDurationMs(flags.in);
        if (!delta) throw new Error('Invalid --in duration. Examples: --in 2h, --in 2h30m, --in 45m.');
        nextResetAt = Date.now() + delta;
    } else {
        nextResetAt = Date.now() + windowMs;
    }

    log(`AI 5h CLI started (${platform}, mode=${mode}, cycle=${windowMinutes}m). First reset at ${formatTime(nextResetAt)}. Press Ctrl+C to stop.`);

    while (true) {
        await sleepUntil(nextResetAt);
        try {
            const res = await runOne();
            if (res.hitRateLimit && res.sentCount === 0) {
                nextResetAt = res.suggestedResetAt ? res.suggestedResetAt + 30_000 : Date.now() + 60_000;
                log(`Still rate-limited — retrying at ${formatTime(nextResetAt)}.`);
            } else if (res.hitRateLimit && res.suggestedResetAt) {
                nextResetAt = res.suggestedResetAt + 30_000;
                log(`Next 5h cycle synced to ${formatTime(nextResetAt)}.`);
            } else {
                nextResetAt = Date.now() + windowMs;
                log(`Cycle complete (${res.action}) — next 5h reset at ${formatTime(nextResetAt)}.`);
            }
        } catch (err) {
            log(`Error: ${err?.message || err}. Retrying in 60s.`);
            nextResetAt = Date.now() + 60_000;
        }
    }
}

main().catch(err => {
    console.error(err?.message || err);
    process.exit(1);
});
