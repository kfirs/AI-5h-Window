import test from 'node:test';
import assert from 'node:assert/strict';
import { countdownView, countdownText } from '../timers.js';
import { PLATFORMS } from '../core.js';

test('countdownText formats HH:MM:SS and multi-day durations', () => {
    assert.equal(countdownText(null, 0), '—');
    assert.equal(countdownText(5 * 3600_000, 0), '05:00:00');
    assert.equal(countdownText(26 * 3600_000 + 65_000, 0), '1d 02:01:05');
});

test('countdownView renders platform-specific states for Claude, Gemini, and ChatGPT', () => {
    const off = countdownView({ platformMeta: PLATFORMS.claude, monitor: { running: false }, settings: {} }, 1000);
    assert.equal(off.kind, 'off');
    assert.match(off.note, /Claude/);

    const paused = countdownView({
        platformMeta: PLATFORMS.gemini,
        monitor: { running: true, nextResetAt: 10_000, rateLimitedTabs: [{ tabId: 5 }] },
        settings: { proceedMessage: 'proceed', pingMessage: 'hi' }
    }, 1000);
    assert.equal(paused.kind, 'countdown');
    assert.match(paused.note, /proceed/);

    const queued = countdownView({
        platformMeta: PLATFORMS.claude,
        monitor: { running: true, nextResetAt: 10_000, queueDraining: true },
        messageQueue: [{ id: '1' }, { id: '2' }],
        settings: {}
    }, 1000);
    assert.equal(queued.kind, 'active');
    assert.match(queued.note, /2 left/);
});
