import test from 'node:test';
import assert from 'node:assert/strict';
import {
    PLATFORMS, PLATFORM_IDS, DEFAULT_SETTINGS, MINUTE_MS,
    normalizePlatform, detectPlatformFromUrl, isPlatformUrl,
    isNonChatPlatformUrl, isChatPlatformUrl,
    alarmNameForPlatform, platformFromAlarmName,
    normalizeSettings, isWindowResetDue, parseRateLimitResetAt,
    applySettings, tabInjectionArgs
} from '../core.js';

test('supports ChatGPT, Claude (including Claude Code web), and Gemini URLs accurately and excludes non-chat pages', () => {
    assert.deepEqual(PLATFORM_IDS, ['chatgpt', 'claude', 'gemini']);
    assert.equal(detectPlatformFromUrl('https://chatgpt.com/c/123'), 'chatgpt');
    assert.equal(detectPlatformFromUrl('https://chat.openai.com/'), 'chatgpt');
    assert.equal(detectPlatformFromUrl('https://claude.ai/chat/abc'), 'claude');
    assert.equal(detectPlatformFromUrl('https://claude.ai/code/session-1'), 'claude');
    assert.equal(detectPlatformFromUrl('https://gemini.google.com/app/xyz'), 'gemini');
    assert.equal(detectPlatformFromUrl('https://antigravity.google.com/remote/8445b243-38dd-4afe-9cea-db27a0b27929'), 'gemini');

    assert.equal(detectPlatformFromUrl('http://claude.ai/chat/abc'), null);
    assert.equal(detectPlatformFromUrl('https://evil-claude.ai/'), null);
    assert.equal(detectPlatformFromUrl('https://example.com/'), null);

    assert.equal(isPlatformUrl('https://claude.ai/code', 'claude'), true);
    assert.equal(isPlatformUrl('https://claude.ai/code', 'chatgpt'), false);
    assert.equal(isPlatformUrl('https://antigravity.google.com/remote/abc', 'gemini'), true);
    assert.equal(normalizePlatform('CLAUDE'), 'claude');
    assert.equal(normalizePlatform('unknown'), 'chatgpt');

    // Non-chat directory/settings/plugins pages must NOT be treated as chat targets
    assert.equal(isNonChatPlatformUrl('https://chatgpt.com/plugins'), true);
    assert.equal(isNonChatPlatformUrl('https://chatgpt.com/gpts'), true);
    assert.equal(isNonChatPlatformUrl('https://chatgpt.com/settings'), true);
    assert.equal(isNonChatPlatformUrl('https://claude.ai/settings/billing'), true);
    assert.equal(isNonChatPlatformUrl('https://claude.ai/projects'), true);
    assert.equal(isNonChatPlatformUrl('https://claude.ai/recents'), true);
    assert.equal(isNonChatPlatformUrl('https://gemini.google.com/extensions'), true);
    assert.equal(isNonChatPlatformUrl('https://gemini.google.com/apps'), true);
    assert.equal(isNonChatPlatformUrl('https://gemini.google.com/gems/view'), true);

    assert.equal(isChatPlatformUrl('https://chatgpt.com/plugins', 'chatgpt'), false);
    assert.equal(isChatPlatformUrl('https://chatgpt.com/', 'chatgpt'), true);
    assert.equal(isChatPlatformUrl('https://chatgpt.com/c/123', 'chatgpt'), true);
    assert.equal(isChatPlatformUrl('https://chatgpt.com/g/g-123-helper', 'chatgpt'), true);
    assert.equal(isChatPlatformUrl('https://claude.ai/project/p-123', 'claude'), true);
    assert.equal(isChatPlatformUrl('https://gemini.google.com/app/abc', 'gemini'), true);
    assert.equal(isChatPlatformUrl('https://gemini.google.com/gem/my-gem', 'gemini'), true);
});

test('alarm names round-trip per platform cleanly', () => {
    for (const id of PLATFORM_IDS) {
        assert.equal(platformFromAlarmName(alarmNameForPlatform(id)), id);
    }
    assert.equal(platformFromAlarmName('other:chatgpt'), null);
    assert.equal(platformFromAlarmName('ai-5h-window-cycle:bogus'), null);
});

test('parseRateLimitResetAt parses ChatGPT, Claude, and Gemini banner formats', () => {
    const base = new Date(2026, 4, 10, 12, 0, 0, 0).getTime();
    assert.equal(parseRateLimitResetAt('Your limit resets in 2 hours and 15 minutes.', base), base + 135 * MINUTE_MS);
    assert.equal(parseRateLimitResetAt('5-hour limit reached - resets 3:45 PM', base), new Date(2026, 4, 10, 15, 45, 0, 0).getTime());
    assert.equal(parseRateLimitResetAt("You've hit your session limit · resets 2pm", base), new Date(2026, 4, 10, 14, 0, 0, 0).getTime());
    assert.equal(parseRateLimitResetAt('Quota refreshes at 5:15 PM', base), new Date(2026, 4, 10, 17, 15, 0, 0).getTime());
    assert.equal(parseRateLimitResetAt("You've reached the limit in this conversation. Try again in 2 hours and 15 minutes.", base), base + 135 * MINUTE_MS);
    assert.equal(parseRateLimitResetAt('Look at 2 models. Limit resets at 4:30 PM.', base), new Date(2026, 4, 10, 16, 30, 0, 0).getTime());
    assert.equal(parseRateLimitResetAt('5-hour limit reached · resets today 4:30 PM', base), new Date(2026, 4, 10, 16, 30, 0, 0).getTime());
    const lateEvening = new Date(2026, 4, 10, 21, 0, 0, 0).getTime();
    assert.equal(parseRateLimitResetAt('You hit your limit — resets tomorrow, 12:30 AM', lateEvening), new Date(2026, 4, 11, 0, 30, 0, 0).getTime());
    assert.equal(parseRateLimitResetAt('Please try again after 15:30', base), new Date(2026, 4, 10, 15, 30, 0, 0).getTime());
    assert.equal(parseRateLimitResetAt('No time mentioned here', base), null);
});

test('settings normalization, reset due check, stale cycle expiry, applySettings, and injection args work safely', () => {
    assert.deepEqual(normalizeSettings(), DEFAULT_SETTINGS);
    assert.equal(isWindowResetDue({ running: true, nextResetAt: 1000 }, 1000), true);
    assert.equal(isWindowResetDue({ running: false, nextResetAt: 1000 }, 2000), false);
    assert.equal(isWindowResetDue({ running: false, cycle: { status: 'verifying', retryAt: 1500 } }, 1500), true);
    // Stale manual retry (>15m old after sleep) must NOT fire when monitor is stopped
    assert.equal(isWindowResetDue({
        running: false,
        cycle: { status: 'verifying', startedAt: 1000, retryAt: 2000 }
    }, 1000 + 20 * MINUTE_MS), false);

    const unchanged = applySettings({ running: true, nextResetAt: 5000, settings: DEFAULT_SETTINGS }, { ...DEFAULT_SETTINGS, pingMessage: 'ping' }, 1000);
    assert.equal(unchanged.timerUpdated, false);
    assert.equal(unchanged.monitor.nextResetAt, 5000);

    const changed = applySettings({ running: true, nextResetAt: 5000, settings: DEFAULT_SETTINGS }, { ...DEFAULT_SETTINGS, windowMinutes: 180 }, 1000);
    assert.equal(changed.timerUpdated, true);
    assert.equal(changed.monitor.nextResetAt, 1000 + 180 * MINUTE_MS);

    assert.deepEqual(tabInjectionArgs('hi', 'ping', 'claude'), ['hi', 'ping', 'claude']);
    assert.deepEqual(tabInjectionArgs(null, 'invalid', 'gemini'), ['', 'rate_limit_check', 'gemini']);
    assert.equal(PLATFORMS.claude.newChatUrl, 'https://claude.ai/new');
});
