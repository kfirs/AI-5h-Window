import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    MINUTE_MS,
    parseDurationMs, parseClockTargetMs, parseRateLimitResetAt,
    isRateLimitedOutput, isTmuxBusy, buildHeadlessCommand,
    enqueuePrompt, readQueue, executeResetCycle
} from '../lib.mjs';

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'ai5h-cli-'));
}

test('parses durations, 24h clock times, and Claude/Codex rate-limit reset strings', () => {
    assert.equal(parseDurationMs('2h'), 120 * MINUTE_MS);
    assert.equal(parseDurationMs('2h30m'), 150 * MINUTE_MS);
    assert.equal(parseDurationMs('45m'), 45 * MINUTE_MS);
    assert.equal(parseDurationMs('bad'), null);

    const noon = new Date(2026, 4, 10, 12, 0, 0, 0).getTime();
    assert.equal(parseClockTargetMs('15:30', noon), new Date(2026, 4, 10, 15, 30, 0, 0).getTime());
    assert.equal(parseClockTargetMs('06:30', noon), new Date(2026, 4, 11, 6, 30, 0, 0).getTime());

    assert.equal(isRateLimitedOutput("You've hit your session limit · resets 4:30 PM"), true);
    assert.equal(parseRateLimitResetAt("You've hit your session limit · resets 4:30 PM", noon), new Date(2026, 4, 10, 16, 30, 0, 0).getTime());
    assert.equal(parseRateLimitResetAt('Limit reached in this session. Try again in 45 minutes.', noon), noon + 45 * MINUTE_MS);
    assert.equal(isTmuxBusy('Thinking...\n(esc to interrupt)'), true);
    assert.equal(isTmuxBusy('Done!\n> '), false);

    assert.deepEqual(buildHeadlessCommand({ platform: 'claude', prompt: 'proceed', continueSession: true }), { bin: 'claude', args: ['-c', '-p', 'proceed'] });
    assert.deepEqual(buildHeadlessCommand({ platform: 'codex', prompt: 'hi', continueSession: false }), { bin: 'codex', args: ['exec', 'hi'] });
});

test('Option A (headless): drains queued prompts one by one and pauses cleanly if rate limit hits mid-queue', async () => {
    const dir = tempDir();
    enqueuePrompt({ text: 'Step 1', platform: 'claude', dir, continueSession: true, stateDir: dir });
    enqueuePrompt({ text: 'Step 2', platform: 'claude', dir, continueSession: true, stateDir: dir });

    const calls = [];
    let callIdx = 0;
    const res1 = await executeResetCycle({
        platform: 'claude',
        mode: 'headless',
        stateDir: dir,
        runCommand: async (bin, args) => {
            calls.push([bin, ...args]);
            if (++callIdx === 1) return { code: 0, stdout: 'Step 1 complete', stderr: '' };
            return { code: 1, stdout: '', stderr: "You've hit your session limit · resets in 5 hours" };
        }
    });

    assert.equal(res1.action, 'queued');
    assert.equal(res1.sentCount, 1);
    assert.equal(res1.remainingCount, 1);
    assert.equal(res1.hitRateLimit, true);
    assert.equal(readQueue('claude', dir).length, 1);
    assert.equal(readQueue('claude', dir)[0].text, 'Step 2');

    // Next 5h cycle finishes Step 2, and a third cycle with empty queue sends "hi"
    const res2 = await executeResetCycle({
        platform: 'claude',
        mode: 'headless',
        stateDir: dir,
        runCommand: async (bin, args) => { calls.push([bin, ...args]); return { code: 0, stdout: 'Step 2 done', stderr: '' }; }
    });
    assert.equal(res2.sentCount, 1);
    assert.equal(readQueue('claude', dir).length, 0);

    const res3 = await executeResetCycle({
        platform: 'claude',
        mode: 'headless',
        stateDir: dir,
        runCommand: async (bin, args) => { calls.push([bin, ...args]); return { code: 0, stdout: 'Hello!', stderr: '' }; }
    });
    assert.equal(res3.action, 'ping');
    assert.deepEqual(calls.at(-1), ['claude', '-p', 'hi']);
});

test('Option B (tmux): sends "proceed" when pane shows session limit and "hi" when idle', async () => {
    const dir = tempDir();
    const tmuxCalls = [];
    let paneOutput = "You've hit your session limit · resets 6:30 AM\n> ";

    const runCommand = async (bin, args) => {
        tmuxCalls.push([bin, ...args]);
        if (args[0] === 'capture-pane') return { code: 0, stdout: paneOutput, stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
    };

    const r1 = await executeResetCycle({
        platform: 'claude',
        mode: 'tmux',
        tmuxTarget: 'claude:0.0',
        stateDir: dir,
        runCommand,
        sleep: async () => {}
    });
    assert.equal(r1.action, 'proceed');
    assert.ok(tmuxCalls.some(c => c.includes('send-keys') && c.includes('proceed')));

    // Next cycle when idle -> sends "hi"
    paneOutput = 'Ready for next task.\n> ';
    const r2 = await executeResetCycle({
        platform: 'claude',
        mode: 'tmux',
        tmuxTarget: 'claude:0.0',
        stateDir: dir,
        runCommand,
        sleep: async () => {}
    });
    assert.equal(r2.action, 'ping');
    assert.ok(tmuxCalls.some(c => c.includes('send-keys') && c.includes('hi')));

    // Queued messages in tmux: old rate-limit banner still in scrollback BEFORE Task 1 must NOT abort Task 2!
    enqueuePrompt({ text: 'Task 1 refactor', platform: 'claude', dir, stateDir: dir });
    enqueuePrompt({ text: 'Task 2 tests', platform: 'claude', dir, stateDir: dir });
    paneOutput = "You've hit your session limit · resets 6:30 AM\n> ";
    const r3 = await executeResetCycle({
        platform: 'claude',
        mode: 'tmux',
        tmuxTarget: 'claude:0.0',
        stateDir: dir,
        runCommand: async (bin, args) => {
            tmuxCalls.push([bin, ...args]);
            if (args[0] === 'send-keys' && args.includes('-l')) {
                const sentTxt = args.at(-1);
                paneOutput += `${sentTxt}\nCompleted ${sentTxt}!\n> `;
            }
            if (args[0] === 'capture-pane') return { code: 0, stdout: paneOutput, stderr: '' };
            return { code: 0, stdout: '', stderr: '' };
        },
        sleep: async () => {}
    });
    assert.equal(r3.action, 'queued');
    assert.equal(r3.sentCount, 2);
    assert.equal(r3.remainingCount, 0);
});
