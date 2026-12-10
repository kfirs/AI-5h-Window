import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const MINUTE_MS = 60_000;
export const DEFAULT_WINDOW_MINUTES = 300;
export const DEFAULT_STATE_DIR = path.join(os.homedir(), '.ai-5h-cli');

const RATE_LIMIT_PATTERNS = [
    /you(?:'ve|\s+have)\s+hit\s+(?:your|the)\s+(?:session|usage|message|rate|5[- ]?hour)\s+limit/i,
    /you(?:'ve|\s+have)\s+reached\s+(?:your|our|the)\s+[^.\n]{0,60}(?:limit|quota|cap)/i,
    /5[- ]?h(?:our)?\s+(?:limit|quota|cap)\s+(?:reached|exceeded|exhausted|hit)/i,
    /(?:usage|rate|session|message|quota)\s+(?:cap|limit)\s+(?:reached|exceeded|exhausted|hit)|quota\s+(?:reached|exceeded|exhausted)/i,
    /\b(?:no|0)\s+(?:free\s+|pro\s+|plus\s+)?(?:messages|requests|prompts)\s+(?:remaining|left)\b/i,
    /resource\s+has\s+been\s+exhausted|resource[-_ ]exhausted\b/i,
    /(?:limit|quota|cap)\s+(?:will\s+)?(?:resets?|refresh(?:es)?)\s+(?:after|at|in|today|tomorrow|\d)/i,
    /too\s+many\s+(?:requests|messages)\b/i
];

const TMUX_BUSY_PATTERNS = [
    /esc\s+to\s+interrupt/i,
    /ctrl\+c\s+to\s+interrupt/i,
    /\b(?:thinking|streaming|generating|working)\.{3}/i,
    /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/
];

export function isRateLimitedOutput(text) {
    if (typeof text !== 'string' || !text.trim()) return false;
    return RATE_LIMIT_PATTERNS.some(re => re.test(text));
}

export function isTmuxBusy(paneText) {
    if (typeof paneText !== 'string' || !paneText.trim()) return false;
    const tail = paneText.split('\n').slice(-12).join('\n');
    return TMUX_BUSY_PATTERNS.some(re => re.test(tail));
}

export function parseDurationMs(spec) {
    if (!spec) return null;
    const raw = String(spec).trim().toLowerCase();
    if (/^\d+$/.test(raw)) return Number(raw) * MINUTE_MS;
    const match = raw.match(/^(?:(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?)?\s*(?:(\d+(?:\.\d+)?)\s*m(?:ins?|inutes?)?)?\s*(?:(\d+(?:\.\d+)?)\s*s(?:ecs?)?)?$/);
    if (!match || (!match[1] && !match[2] && !match[3])) return null;
    const ms = Math.round(
        (Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)) * 1000
    );
    return ms > 0 ? ms : null;
}

export function parseClockTargetMs(clockStr, now = Date.now()) {
    const match = String(clockStr || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const h = Number(match[1]);
    const m = Number(match[2]);
    if (h < 0 || h > 23 || m < 0 || m > 59) return null;
    const target = new Date(now);
    target.setSeconds(0, 0);
    target.setHours(h, m, 0, 0);
    if (target.getTime() <= now) target.setDate(target.getDate() + 1);
    return target.getTime();
}

export function parseRateLimitResetAt(text, now = Date.now()) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const cleaned = text.replace(/\s+/g, ' ').trim();
    const rel = cleaned.match(/\bin\s+(?:(\d{1,2})\s*(?:hours?|hrs?|h)(?:\s*(?:and|,)?\s*(\d{1,3})\s*(?:minutes?|mins?|m))?|(\d{1,3})\s*(?:minutes?|mins?|m))\b/i);
    if (rel) {
        const deltaMs = (Number(rel[1] || 0) * 60 + Number(rel[2] || rel[3] || 0)) * MINUTE_MS;
        if (deltaMs > 0 && deltaMs <= 12 * 60 * MINUTE_MS) return now + deltaMs;
    }
    for (const clock of cleaned.matchAll(/(?:(?:resets?|refresh(?:es)?)(?:\s+(?:today|tomorrow))?(?:[,\s]+(?:at|after))?|after|at|until)[,\s]+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/gi)) {
        let hour = Number(clock[1]);
        const minute = Number(clock[2] || 0);
        const meridiem = clock[3]?.toLowerCase() || '';
        if (!clock[2] && !meridiem) continue;
        if (minute < 0 || minute > 59) continue;
        if (meridiem) {
            if (hour < 1 || hour > 12) continue;
            if (meridiem === 'pm' && hour < 12) hour += 12;
            if (meridiem === 'am' && hour === 12) hour = 0;
        } else if (hour < 0 || hour > 23) {
            continue;
        }
        const candidate = new Date(now);
        candidate.setSeconds(0, 0);
        candidate.setHours(hour, minute, 0, 0);
        if (candidate.getTime() <= now - MINUTE_MS) candidate.setDate(candidate.getDate() + 1);
        const deltaMs = candidate.getTime() - now;
        if (deltaMs > 0 && deltaMs <= 12 * 60 * MINUTE_MS) return candidate.getTime();
    }
    return null;
}

export function buildHeadlessCommand({ platform = 'claude', prompt, continueSession = false, extraArgs = [] }) {
    const p = String(platform || 'claude').toLowerCase();
    if (p === 'codex') {
        const args = continueSession
            ? ['exec', 'resume', '--last', ...extraArgs, prompt]
            : ['exec', ...extraArgs, prompt];
        return { bin: 'codex', args };
    }
    // Default: Claude Code CLI (`claude -p` or `claude -c -p`)
    const args = continueSession
        ? ['-c', '-p', prompt, ...extraArgs]
        : ['-p', prompt, ...extraArgs];
    return { bin: 'claude', args };
}

export function queueFilePath(platform = 'claude', stateDir = DEFAULT_STATE_DIR) {
    const safe = String(platform || 'claude').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    return path.join(stateDir, `queue-${safe}.json`);
}

export function readQueue(platform = 'claude', stateDir = DEFAULT_STATE_DIR) {
    const file = queueFilePath(platform, stateDir);
    if (!fs.existsSync(file)) return [];
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export function writeQueue(items, platform = 'claude', stateDir = DEFAULT_STATE_DIR) {
    fs.mkdirSync(stateDir, { recursive: true });
    const file = queueFilePath(platform, stateDir);
    fs.writeFileSync(file, JSON.stringify(items, null, 2));
    return file;
}

export function enqueuePrompt({ text, platform = 'claude', dir = process.cwd(), continueSession = true, stateDir = DEFAULT_STATE_DIR }) {
    const cleaned = String(text || '').trim();
    if (!cleaned) throw new Error('Prompt text cannot be empty.');
    const queue = readQueue(platform, stateDir);
    const item = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        text: cleaned,
        dir: path.resolve(dir),
        continueSession: !!continueSession,
        createdAt: Date.now()
    };
    queue.push(item);
    writeQueue(queue, platform, stateDir);
    return { item, count: queue.length };
}

// Runs ONE complete 5-hour reset check for either:
//   - mode: 'headless' (Option A: `claude -p` / `claude -c -p` / `codex exec`)
//   - mode: 'tmux'     (Option B: live interactive `tmux` pane injection)
export async function executeResetCycle({
    platform = 'claude',
    mode = 'headless',
    tmuxTarget = null,
    continueDir = null,
    pingDir = process.cwd(),
    proceedMessage = 'proceed',
    pingMessage = 'hi',
    extraArgs = [],
    stateDir = DEFAULT_STATE_DIR,
    dryRun = false,
    runCommand,
    sleep = ms => new Promise(r => setTimeout(r, ms)),
    now = () => Date.now(),
    log = () => {}
}) {
    const queue = readQueue(platform, stateDir);

    if (mode === 'tmux') {
        if (!tmuxTarget) throw new Error('--tmux <session:pane> is required in tmux mode.');
        const capture = await runCommand('tmux', ['capture-pane', '-p', '-S', '-80', '-t', tmuxTarget], {});
        const paneText = `${capture.stdout || ''}\n${capture.stderr || ''}`;
        const recentTail = (txt, lineCount = 20) => String(txt || '').split('\n').filter(l => l.trim()).slice(-lineCount).join('\n');
        const outputAfterPrompt = (txt, promptText) => {
            const lines = String(txt || '').split('\n');
            const needle = String(promptText || '').split('\n')[0].trim().slice(0, 32);
            if (needle) {
                for (let i = lines.length - 1; i >= 0; i--) {
                    if (lines[i].includes(needle)) return lines.slice(i + 1).join('\n');
                }
            }
            return recentTail(txt, 12);
        };
        const pausedOnLimit = !isTmuxBusy(paneText) && isRateLimitedOutput(recentTail(paneText, 20));

        const waitUntilIdle = async (lastSentPrompt = null, maxPolls = 40) => {
            for (let i = 0; i < maxPolls; i++) {
                const snap = await runCommand('tmux', ['capture-pane', '-p', '-S', '-40', '-t', tmuxTarget], {});
                const txt = `${snap.stdout || ''}\n${snap.stderr || ''}`;
                if (isTmuxBusy(txt)) {
                    await sleep(3000);
                    continue;
                }
                const postText = lastSentPrompt ? outputAfterPrompt(txt, lastSentPrompt) : recentTail(txt, 16);
                if (isRateLimitedOutput(postText)) return { rateLimited: true, text: postText };
                return { rateLimited: false, text: txt };
            }
            return { rateLimited: false, timedOut: true };
        };

        const sendToTmux = async text => {
            if (dryRun) {
                log(`[dry-run] tmux send-keys -t ${tmuxTarget} ${JSON.stringify(text)}`);
                return { ok: true };
            }
            await runCommand('tmux', ['send-keys', '-l', '-t', tmuxTarget, text], {});
            await runCommand('tmux', ['send-keys', '-t', tmuxTarget, 'Enter'], {});
            return { ok: true };
        };

        if (queue.length > 0) {
            let sent = 0;
            let lastSentPrompt = null;
            const remaining = [...queue];
            while (remaining.length > 0) {
                const item = remaining[0];
                const state = await waitUntilIdle(lastSentPrompt);
                if (state.timedOut) {
                    log(`tmux pane ${tmuxTarget} stayed busy; keeping ${remaining.length} message(s) in queue.`);
                    writeQueue(remaining, platform, stateDir);
                    return { action: 'queued', sentCount: sent, remainingCount: remaining.length, busyTimeout: true };
                }
                if (state.rateLimited && sent > 0) {
                    const resetAt = parseRateLimitResetAt(state.text, now());
                    log(`Hit rate limit mid-queue; ${remaining.length} message(s) saved for next 5h reset.`);
                    writeQueue(remaining, platform, stateDir);
                    return { action: 'queued', sentCount: sent, remainingCount: remaining.length, hitRateLimit: true, suggestedResetAt: resetAt };
                }
                await sendToTmux(item.text);
                lastSentPrompt = item.text;
                remaining.shift();
                sent++;
                writeQueue(remaining, platform, stateDir);
                log(`Sent queued message to tmux ${tmuxTarget}: "${item.text.slice(0, 60)}"`);
                if (remaining.length > 0) await sleep(5000);
            }
            return { action: 'queued', sentCount: sent, remainingCount: 0 };
        }

        if (pausedOnLimit) {
            await sendToTmux(proceedMessage);
            log(`Paused rate-limit detected in tmux ${tmuxTarget} — sent "${proceedMessage}".`);
            return { action: 'proceed', sentCount: 1 };
        }

        if (isTmuxBusy(paneText)) {
            log(`tmux pane ${tmuxTarget} is currently busy — skipping "${pingMessage}" to avoid interrupting.`);
            return { action: 'busy', sentCount: 0 };
        }

        await sendToTmux(pingMessage);
        log(`No paused limit in tmux ${tmuxTarget} — sent "${pingMessage}" to start next 5h window.`);
        return { action: 'ping', sentCount: 1 };
    }

    // Option A: Headless mode (`claude -p` / `claude -c -p` or `codex exec`)
    const execPrompt = async (prompt, { dir, continueSession }) => {
        const cmd = buildHeadlessCommand({ platform, prompt, continueSession, extraArgs });
        if (dryRun) {
            log(`[dry-run] (cwd=${dir}) ${cmd.bin} ${cmd.args.map(a => JSON.stringify(a)).join(' ')}`);
            return { code: 0, stdout: 'dry-run ok', stderr: '' };
        }
        return runCommand(cmd.bin, cmd.args, { cwd: dir });
    };

    if (queue.length > 0) {
        let sent = 0;
        const remaining = [...queue];
        while (remaining.length > 0) {
            const item = remaining[0];
            const res = await execPrompt(item.text, { dir: item.dir || pingDir, continueSession: item.continueSession });
            const output = `${res.stdout || ''}\n${res.stderr || ''}`;
            if (isRateLimitedOutput(output)) {
                const resetAt = parseRateLimitResetAt(output, now());
                writeQueue(remaining, platform, stateDir);
                log(`Rate limit hit while sending queued message; ${remaining.length} saved for next reset.`);
                return { action: 'queued', sentCount: sent, remainingCount: remaining.length, hitRateLimit: true, suggestedResetAt: resetAt };
            }
            if (res.code !== 0) {
                writeQueue(remaining, platform, stateDir);
                log(`Command exited with code ${res.code}; keeping message in queue.`);
                return { action: 'queued', sentCount: sent, remainingCount: remaining.length, error: output.trim().slice(0, 200) };
            }
            remaining.shift();
            sent++;
            writeQueue(remaining, platform, stateDir);
            log(`Sent queued prompt (${platform}) in ${item.dir}: "${item.text.slice(0, 60)}"`);
        }
        return { action: 'queued', sentCount: sent, remainingCount: 0 };
    }

    if (continueDir) {
        const res = await execPrompt(proceedMessage, { dir: path.resolve(continueDir), continueSession: true });
        const output = `${res.stdout || ''}\n${res.stderr || ''}`;
        if (isRateLimitedOutput(output)) {
            return { action: 'proceed', sentCount: 0, hitRateLimit: true, suggestedResetAt: parseRateLimitResetAt(output, now()) };
        }
        log(`Resumed session in ${continueDir} with "${proceedMessage}".`);
        return { action: 'proceed', sentCount: res.code === 0 ? 1 : 0, exitCode: res.code };
    }

    const res = await execPrompt(pingMessage, { dir: path.resolve(pingDir), continueSession: false });
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    if (isRateLimitedOutput(output)) {
        return { action: 'ping', sentCount: 0, hitRateLimit: true, suggestedResetAt: parseRateLimitResetAt(output, now()) };
    }
    log(`Sent "${pingMessage}" via ${platform} CLI to start next 5h window.`);
    return { action: 'ping', sentCount: res.code === 0 ? 1 : 0, exitCode: res.code };
}
