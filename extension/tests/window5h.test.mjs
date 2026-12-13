import test from 'node:test';
import assert from 'node:assert/strict';
import { alarmNameForPlatform, MINUTE_MS } from '../core.js';

function mockChrome(initialTabs) {
    const local = {}, alarms = new Map(), histories = [], events = {};
    let badgeText = '';
    let nextTabId = 100;
    const tabSets = structuredClone(initialTabs || {
        101: [
            { id: 1, windowId: 101, title: 'ChatGPT Project', url: 'https://chatgpt.com/c/a', status: 'complete' },
            { id: 2, windowId: 101, title: 'Claude Code Session', url: 'https://claude.ai/code/s1', status: 'complete' },
            { id: 3, windowId: 101, title: 'Gemini Research', url: 'https://gemini.google.com/app/g1', status: 'complete' }
        ],
        202: [
            { id: 4, windowId: 202, title: 'Claude Chat Win2', url: 'https://claude.ai/chat/c2', status: 'complete' }
        ]
    });
    const scanReplies = new Map();
    const proceedReplies = new Map();
    const queuedReplies = new Map();
    const pingReplies = new Map();
    const tabsById = id => Object.values(tabSets).flat().find(t => t.id === id);
    const store = state => ({
        get: async keys => keys === null ? structuredClone(state) : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(k => k in state).map(k => [k, structuredClone(state[k])])),
        set: async values => Object.assign(state, structuredClone(values)),
        remove: async keys => { for (const k of Array.isArray(keys) ? keys : [keys]) delete state[k]; }
    });
    globalThis.chrome = {
        storage: { local: store(local) },
        alarms: {
            create: async (name, cfg) => { alarms.set(name, cfg); },
            get: async name => (alarms.has(name) ? { name, ...alarms.get(name) } : undefined),
            clear: async name => alarms.delete(name),
            getAll: async () => [...alarms].map(([name]) => ({ name })),
            onAlarm: { addListener: fn => { events.onAlarm = fn; } }
        },
        windows: {
            get: async id => { if (!tabSets[id]) throw Error('No window'); return { id, type: 'normal' }; }
        },
        tabs: {
            query: async (q = {}) => structuredClone(q.windowId !== undefined ? (tabSets[q.windowId] || []) : Object.values(tabSets).flat()),
            get: async id => { const tab = tabsById(id); if (!tab) throw Error('Tab closed'); return structuredClone(tab); },
            create: async ({ windowId, url, active }) => {
                const resolvedWin = windowId || Number(Object.keys(tabSets)[0]) || 101;
                const tab = { id: ++nextTabId, windowId: resolvedWin, title: 'New Chat', url, status: 'complete', active: !!active };
                tabSets[resolvedWin] = [...(tabSets[resolvedWin] || []), tab];
                histories.push({ type: 'create', tabId: tab.id, windowId: resolvedWin, url });
                return structuredClone(tab);
            },
            reload: async id => {
                const tab = tabsById(id);
                if (tab) tab.discarded = false;
                histories.push({ type: 'reload', tabId: id });
            }
        },
        scripting: {
            executeScript: async ({ target, args }) => {
                const [message, mode, platform] = args;
                histories.push({ type: mode, tabId: target.tabId, message, platform });
                if (mode === 'rate_limit_check') {
                    const r = scanReplies.get(target.tabId);
                    return [{ result: typeof r === 'function' ? r() : (r || { code: 'NOT_RATE_LIMITED', rateLimited: false, userMessageCount: 3 }) }];
                }
                if (mode === 'proceed') {
                    const r = proceedReplies.get(target.tabId);
                    return [{ result: typeof r === 'function' ? r() : (r || { code: 'SENT', detail: 'Proceed sent' }) }];
                }
                if (mode === 'queued') {
                    const r = queuedReplies.get(target.tabId);
                    return [{ result: typeof r === 'function' ? r() : (r || { code: 'SENT', detail: 'Queued sent' }) }];
                }
                if (mode === 'ping') {
                    const r = pingReplies.get(target.tabId);
                    return [{ result: typeof r === 'function' ? r() : (r || { code: 'SENT', detail: 'Ping sent' }) }];
                }
                return [{ result: { code: 'DELIVERY_CONFIRMED' } }];
            }
        },
        action: {
            setBadgeText: async ({ text }) => { badgeText = text; },
            setBadgeBackgroundColor: async () => {}
        },
        runtime: {
            onMessage: { addListener: fn => { events.onMessage = fn; } },
            onStartup: { addListener: fn => { events.onStartup = fn; } },
            onInstalled: { addListener: fn => { events.onInstalled = fn; } }
        }
    };
    return {
        local, alarms, histories, events, tabSets, scanReplies, proceedReplies, queuedReplies, pingReplies,
        getBadge: () => badgeText,
        send: message => new Promise(resolve => events.onMessage(message, {}, resolve)),
        alarm: async platform => {
            events.onAlarm({ name: alarmNameForPlatform(platform) });
            await new Promise(resolve => setTimeout(resolve, 30));
        }
    };
}

async function withClock(f) {
    const original = Date.now;
    let now = 1_800_000_000_000;
    Date.now = () => now;
    try { return await f({ setMinutes: m => { now = 1_800_000_000_000 + m * MINUTE_MS; } }); }
    finally { Date.now = original; }
}

test('ChatGPT, Claude, and Gemini run independent 5h clocks, alarms, queues, and badge counts', () => withClock(async clock => {
    const stub = mockChrome();
    await import('../background.js?v3-multi');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    // Start ChatGPT (5h), Sync Claude (2h), Start Gemini (5h)
    await call({ type: 'START', platform: 'chatgpt', settings: { windowMinutes: 300 } });
    assert.equal(stub.getBadge(), '5h');
    await call({ type: 'SET_NEXT_RESET', platform: 'claude', remainingMinutes: 120 });
    assert.equal(stub.getBadge(), '2x5h');
    await call({ type: 'START', platform: 'gemini', settings: { windowMinutes: 300 } });
    assert.equal(stub.getBadge(), '3x5h');

    // Claude Code tab (id 2) is paused on 5h limit banner
    stub.scanReplies.set(2, { code: 'RATE_LIMITED', rateLimited: true, bannerText: '5-hour limit reached - resets in 2 hours', userMessageCount: 6 });

    // At t = 120m: Claude fires "proceed" ONLY into Claude tab 2; ChatGPT & Gemini untouched!
    clock.setMinutes(120);
    await stub.alarm('claude');
    assert.deepEqual(stub.histories.filter(h => h.type === 'proceed').map(x => [x.platform, x.tabId, x.message]), [['claude', 2, 'proceed']]);
    assert.equal(stub.histories.filter(h => h.platform === 'chatgpt').length, 0);
    assert.equal(stub.histories.filter(h => h.platform === 'gemini').length, 0);

    // Claude automatically rescheduled for +5h (t = 420m) and keeps cycling!
    const claudeStatus = await call({ type: 'GET_STATUS', platform: 'claude', windowId: 101 });
    assert.equal(claudeStatus.monitor.running, true);
    assert.equal(claudeStatus.monitor.nextResetAt, 1_800_000_000_000 + 420 * MINUTE_MS);

    // At t = 300m: Gemini fires "hi" reusing existing Gemini tab 3 (zero new tabs)
    clock.setMinutes(300);
    await stub.alarm('gemini');
    assert.deepEqual(stub.histories.filter(h => h.type === 'ping' && h.platform === 'gemini').map(x => [x.tabId, x.message]), [[3, 'hi']]);
    assert.equal(stub.histories.filter(h => h.type === 'create').length, 0);

    // At t = 420m: Claude Cycle 2 fires "hi" reusing existing Claude tab!
    stub.scanReplies.set(2, { code: 'NOT_RATE_LIMITED', rateLimited: false, userMessageCount: 7 });
    clock.setMinutes(420);
    await stub.alarm('claude');
    assert.equal(stub.histories.filter(h => h.type === 'ping' && h.platform === 'claude').length, 1);
    assert.equal((await call({ type: 'GET_STATUS', platform: 'claude', windowId: 101 })).monitor.nextResetAt, 1_800_000_000_000 + 720 * MINUTE_MS);
}));

test('Claude and Gemini future queues drain independently and open platform-specific New chat URLs', () => withClock(async clock => {
    const stub = mockChrome();
    await import('../background.js?v3-queues');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    await call({ type: 'START', platform: 'claude', settings: { windowMinutes: 300 } });
    await call({ type: 'ADD_QUEUED_MESSAGE', platform: 'claude', windowId: 101, targetTabId: 4, text: 'Claude Win2 task 1' });
    await call({ type: 'ADD_QUEUED_MESSAGE', platform: 'claude', windowId: 101, targetTabId: null, text: 'Claude brand new chat' });

    clock.setMinutes(300);
    await stub.alarm('claude');

    assert.equal(stub.histories.filter(h => h.type === 'create' && h.url === 'https://claude.ai/new').length, 1);
    assert.ok(stub.histories.some(h => h.platform === 'claude' && h.tabId === 4 && h.message === 'Claude Win2 task 1'));
    assert.equal((await call({ type: 'GET_STATUS', platform: 'claude', windowId: 101 })).messageQueue.length, 0);
}));

test('onStartup and onInstalled preserve running timers across all platforms', () => withClock(async () => {
    const stub = mockChrome();
    await import('../background.js?v3-persist');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    await call({ type: 'SET_NEXT_RESET', platform: 'chatgpt', remainingMinutes: 240 });
    await call({ type: 'SET_NEXT_RESET', platform: 'claude', remainingMinutes: 420 });

    stub.alarms.clear();
    stub.events.onStartup();
    await new Promise(resolve => setTimeout(resolve, 30));

    assert.equal(stub.alarms.has(alarmNameForPlatform('chatgpt')), true);
    assert.equal(stub.alarms.has(alarmNameForPlatform('claude')), true);
    assert.equal(stub.alarms.has(alarmNameForPlatform('gemini')), false);
    assert.equal(stub.getBadge(), '2x5h');
    assert.equal((await call({ type: 'GET_STATUS', platform: 'claude', windowId: 202 })).monitor.running, true);
}));

test('Antigravity tabs are grouped under Gemini and can be targeted as the Gemini ping tab', () => withClock(async clock => {
    const stub = mockChrome({
        101: [
            { id: 30, windowId: 101, title: 'Antigravity Session', url: 'https://antigravity.google.com/remote/8445b243', status: 'complete' }
        ]
    });
    await import('../background.js?v3-antigravity');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    const status = await call({ type: 'GET_STATUS', platform: 'gemini', windowId: 101 });
    assert.equal(status.tabs.length, 1);
    assert.equal(status.tabs[0].id, 30);

    await call({ type: 'SET_PING_TAB', platform: 'gemini', tabId: 30 });
    await call({ type: 'START', platform: 'gemini', settings: { windowMinutes: 300 } });
    clock.setMinutes(300);
    await stub.alarm('gemini');

    assert.deepEqual(stub.histories.filter(h => h.type === 'ping' && h.platform === 'gemini').map(x => [x.tabId, x.message]), [[30, 'hi']]);
}));

test('Auto ping tab selection skips tabs without a composer (composerDisabled: true)', () => withClock(async clock => {
    const stub = mockChrome({
        101: [
            { id: 40, windowId: 101, title: 'ChatGPT Settings', url: 'https://chatgpt.com/#settings', status: 'complete' },
            { id: 41, windowId: 101, title: 'ChatGPT Active Chat', url: 'https://chatgpt.com/c/live', status: 'complete' }
        ]
    });
    await import('../background.js?v3-composer-pref');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    stub.scanReplies.set(40, { code: 'NOT_RATE_LIMITED', rateLimited: false, composerDisabled: true, hasComposer: false, userMessageCount: 0 });
    stub.scanReplies.set(41, { code: 'NOT_RATE_LIMITED', rateLimited: false, composerDisabled: false, hasComposer: true, userMessageCount: 2 });

    await call({ type: 'START', platform: 'chatgpt', settings: { windowMinutes: 300 } });
    clock.setMinutes(300);
    await stub.alarm('chatgpt');

    assert.deepEqual(stub.histories.filter(h => h.type === 'ping' && h.platform === 'chatgpt').map(x => [x.tabId, x.message]), [[41, 'hi']]);
}));

test('Manual RUN_NOW failure preserves future manual_sync schedule, and stuck ping tab falls back to healthy tab', () => withClock(async clock => {
    const stub = mockChrome({ 101: [] });
    await import('../background.js?v3-audit-fixes');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    // 1. User syncs timer to +4h (manual_sync), then clicks Run Check Now with no open tabs -> fails BLOCKED but keeps +4h schedule!
    const synced = await call({ type: 'SET_NEXT_RESET', platform: 'chatgpt', remainingMinutes: 240 });
    const manualFail = await call({ type: 'RUN_NOW', platform: 'chatgpt' });
    assert.equal(manualFail.status, 'blocked');
    const afterFail = await call({ type: 'GET_STATUS', platform: 'chatgpt', windowId: 101 });
    assert.equal(afterFail.monitor.nextResetAt, synced.nextResetAt);
    assert.equal(afterFail.monitor.scheduleReason, 'manual_sync');

    // 2. Open two tabs: tab 50 is broken (NO_COMPOSER), tab 51 is healthy -> immediately falls back to tab 51 in the SAME check!
    stub.tabSets[101] = [
        { id: 50, windowId: 101, title: 'Broken Tab', url: 'https://chatgpt.com/c/broken', status: 'complete' },
        { id: 51, windowId: 101, title: 'Healthy Tab', url: 'https://chatgpt.com/c/good', status: 'complete' }
    ];
    stub.scanReplies.set(50, { code: 'NOT_RATE_LIMITED', rateLimited: false, composerDisabled: true, hasComposer: false, userMessageCount: 0 });
    stub.scanReplies.set(51, { code: 'NOT_RATE_LIMITED', rateLimited: false, composerDisabled: false, hasComposer: true, userMessageCount: 1 });
    stub.pingReplies.set(50, { code: 'NO_COMPOSER', detail: 'No box' });
    stub.pingReplies.set(51, { code: 'SENT', detail: 'OK' });

    await call({ type: 'SET_PING_TAB', platform: 'chatgpt', tabId: 50 });
    clock.setMinutes(240);
    await stub.alarm('chatgpt');

    assert.deepEqual(stub.histories.filter(h => h.type === 'ping').map(h => h.tabId), [50, 51]);
}));

test('Repeated "hi" in verifying mode does not falsely confirm without userMessageCount increase', () => withClock(async clock => {
    const stub = mockChrome({
        101: [{ id: 60, windowId: 101, title: 'Ping Chat', url: 'https://chatgpt.com/c/ping', status: 'complete' }]
    });
    // Override executeScript verify reply to return same userMessageCount (1) as beforeUserMessages (1)
    let verifyCount = 0;
    const origExec = globalThis.chrome.scripting.executeScript;
    globalThis.chrome.scripting.executeScript = async opts => {
        if (opts.args[1] === 'verify') {
            verifyCount++;
            return [{ result: { code: 'DELIVERY_CONFIRMED', userMessageCount: 1 } }];
        }
        return origExec(opts);
    };
    stub.pingReplies.set(60, { code: 'SEND_NOT_ACCEPTED', sendClicked: true, beforeUserMessages: 1, repeatedSameMessage: true });

    await import('../background.js?v3-verify-repeat');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    await call({ type: 'START', platform: 'chatgpt', settings: { windowMinutes: 300 } });
    clock.setMinutes(300);
    await stub.alarm('chatgpt');
    clock.setMinutes(301);
    await stub.alarm('chatgpt');

    const st = await call({ type: 'GET_STATUS', platform: 'chatgpt', windowId: 101 });
    assert.equal(verifyCount, 1);
    assert.equal(st.monitor.cycle.status, 'verifying');
}));

test('Queued messages for 2 tabs survive browser restart (new tab IDs matched by URL) and handle stale lock on Tab 2', () => withClock(async clock => {
    const stub = mockChrome({
        101: [
            { id: 70, windowId: 101, title: 'Chat A', url: 'https://chatgpt.com/c/alpha', status: 'complete' },
            { id: 71, windowId: 101, title: 'Chat B', url: 'https://chatgpt.com/c/beta', status: 'complete' }
        ]
    });
    await import('../background.js?v3-two-tab-queue');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    await call({ type: 'START', platform: 'chatgpt', settings: { windowMinutes: 300 } });
    await call({ type: 'ADD_QUEUED_MESSAGE', platform: 'chatgpt', windowId: 101, targetTabId: 70, text: 'Task for Tab A' });
    await call({ type: 'ADD_QUEUED_MESSAGE', platform: 'chatgpt', windowId: 101, targetTabId: 71, text: 'Task for Tab B' });

    // Simulate browser restart: Chrome restores the exact same 2 URLs with brand-new tab IDs 700 & 701!
    stub.tabSets[101] = [
        { id: 700, windowId: 101, title: 'Chat A', url: 'https://chatgpt.com/c/alpha', status: 'complete' },
        { id: 701, windowId: 101, title: 'Chat B', url: 'https://chatgpt.com/c/beta', status: 'complete' }
    ];

    // On reset: Tab A (700) sends immediately, while Tab B (701) still has a stale rate-limit banner for 2 tries (reloads on try 2, succeeds on try 3)
    let tabBAttempts = 0;
    stub.proceedReplies.set(700, { code: 'SENT', detail: 'Sent to A' });
    stub.proceedReplies.set(701, () => {
        tabBAttempts++;
        if (tabBAttempts <= 2) return { code: 'RATE_LIMITED', bannerText: '5-hour limit reached' };
        return { code: 'SENT', detail: 'Sent to B after unlock' };
    });

    // Reset fires at t = 300m: Tab A sends, Tab B enters awaitingUnlock + queueDraining = true
    clock.setMinutes(300);
    await stub.alarm('chatgpt');
    assert.ok(stub.histories.some(h => h.tabId === 700 && h.message === 'Task for Tab A'));
    assert.equal((await call({ type: 'GET_STATUS', platform: 'chatgpt', windowId: 101 })).messageQueue.length, 1);

    // Follow-up drain ticks at t = 301m (try 2 -> reloads Tab B!) and t = 302m (try 3 -> sends to Tab B!)
    clock.setMinutes(301);
    await stub.alarm('chatgpt');
    assert.ok(stub.histories.some(h => h.type === 'reload' && h.tabId === 701));

    clock.setMinutes(302);
    await stub.alarm('chatgpt');
    assert.ok(stub.histories.some(h => h.tabId === 701 && h.message === 'Task for Tab B'));
    assert.equal((await call({ type: 'GET_STATUS', platform: 'chatgpt', windowId: 101 })).messageQueue.length, 0);
}));

test('Paused rate-limited session survives browser restart (new tab ID + cleared banner) and sends "proceed" instead of "hi"', () => withClock(async clock => {
    const stub = mockChrome({
        101: [
            { id: 80, windowId: 101, title: 'Mid-Session Work', url: 'https://chatgpt.com/c/mid-work', status: 'complete' }
        ]
    });
    await import('../background.js?v3-rl-restart-rebind');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    await call({ type: 'START', platform: 'chatgpt', settings: { windowMinutes: 300, autoSyncFromBanner: false } });
    stub.scanReplies.set(80, { code: 'RATE_LIMITED', rateLimited: true, bannerText: '5-hour limit reached', userMessageCount: 4 });
    await call({ type: 'SCAN_NOW', platform: 'chatgpt' });

    // Browser restarts: Chrome restores the tab with new tabId 800, and the ephemeral error banner is gone after reload!
    stub.tabSets[101] = [
        { id: 800, windowId: 101, title: 'Mid-Session Work', url: 'https://chatgpt.com/c/mid-work', status: 'complete' }
    ];
    stub.scanReplies.set(800, { code: 'NOT_RATE_LIMITED', rateLimited: false, userMessageCount: 4 });

    // GET_STATUS immediately rebinds the paused state to tab 800
    const statusAfterRestart = await call({ type: 'GET_STATUS', platform: 'chatgpt', windowId: 101 });
    assert.equal(statusAfterRestart.monitor.rateLimitedTabs.length, 1);
    assert.equal(statusAfterRestart.monitor.rateLimitedTabs[0].tabId, 800);

    // Passive scan before reset preserves the paused session because userMessageCount (4) did not advance
    await call({ type: 'SCAN_NOW', platform: 'chatgpt' });

    // At 5h reset, sends "proceed" (NOT "hi"!) to tab 800
    clock.setMinutes(300);
    await stub.alarm('chatgpt');
    assert.deepEqual(stub.histories.filter(h => h.type === 'proceed').map(x => [x.tabId, x.message]), [[800, 'proceed']]);
    assert.equal(stub.histories.filter(h => h.type === 'ping').length, 0);
}));

test('"+ New chat" queued message preserves createdTabId across NO_COMPOSER retries and verifying without spawning duplicate tabs', () => withClock(async clock => {
    const stub = mockChrome({ 101: [] });
    await import('../background.js?v3-newchat-created-id');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    await call({ type: 'START', platform: 'claude', settings: { windowMinutes: 300 } });
    await call({ type: 'ADD_QUEUED_MESSAGE', platform: 'claude', windowId: 101, targetTabId: null, text: 'Fresh Claude task' });

    // Newly created tab (id 101) takes 1 retry to hydrate (NO_COMPOSER first, then SEND_NOT_ACCEPTED -> verifying, then DELIVERY_CONFIRMED)
    let attempts = 0;
    stub.pingReplies.set(101, () => {
        attempts++;
        if (attempts === 1) return { code: 'NO_COMPOSER', detail: 'Hydrating SPA' };
        return { code: 'SEND_NOT_ACCEPTED', sendClicked: true, beforeUserMessages: 0, repeatedSameMessage: false };
    });

    clock.setMinutes(300);
    await stub.alarm('claude');
    clock.setMinutes(301);
    await stub.alarm('claude');
    clock.setMinutes(302);
    await stub.alarm('claude');

    // Only ONE new tab was created across retry + verify, and queue drained cleanly!
    assert.equal(stub.histories.filter(h => h.type === 'create').length, 1);
    assert.equal((await call({ type: 'GET_STATUS', platform: 'claude', windowId: 101 })).messageQueue.length, 0);
}));

test('Skips chatgpt.com/plugins (even if previously pinned) and wakes a sleeping/discarded chat tab, or fast-fails with clear message if only /plugins is open', () => withClock(async clock => {
    const stub = mockChrome({
        101: [
            { id: 90, windowId: 101, title: 'Former Chat Tab', url: 'https://chatgpt.com/c/old', status: 'complete' },
            { id: 91, windowId: 101, title: 'Sleeping Chat Tab', url: 'https://chatgpt.com/c/sleeping', status: 'complete', discarded: true }
        ]
    });
    await import('../background.js?v3-plugins-skip');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    // User pins Tab 90 while it is a chat, then later navigates Tab 90 to chatgpt.com/plugins!
    await call({ type: 'SET_PING_TAB', platform: 'chatgpt', tabId: 90 });
    stub.tabSets[101][0] = { id: 90, windowId: 101, title: 'Plugins | ChatGPT', url: 'https://chatgpt.com/plugins', status: 'complete' };

    // GET_STATUS hides chatgpt.com/plugins from Open Tabs and clears stale pingTabId display
    const st = await call({ type: 'GET_STATUS', platform: 'chatgpt', windowId: 101 });
    assert.deepEqual(st.tabs.map(t => t.id), [91]);
    assert.equal(st.monitor.pingTabId, null);

    // At 5h reset: completely skips chatgpt.com/plugins (0 touches on tab 90), wakes discarded tab 91, and sends "hi"!
    await call({ type: 'START', platform: 'chatgpt', settings: { windowMinutes: 300 } });
    clock.setMinutes(300);
    await stub.alarm('chatgpt');

    assert.equal(stub.histories.filter(h => h.tabId === 90).length, 0);
    assert.ok(stub.histories.some(h => h.type === 'reload' && h.tabId === 91));
    assert.deepEqual(stub.histories.filter(h => h.type === 'ping').map(x => [x.tabId, x.message]), [[91, 'hi']]);

    // If ONLY chatgpt.com/plugins is open (tab 91 closed), fails immediately on Try 1 with clear "skipped non-chat page" log (no 10-try retry loop!)
    stub.tabSets[101] = [
        { id: 90, windowId: 101, title: 'Plugins | ChatGPT', url: 'https://chatgpt.com/plugins', status: 'complete' }
    ];
    const onlyPlugins = await call({ type: 'RUN_NOW', platform: 'chatgpt' });
    assert.equal(onlyPlugins.status, 'blocked');
    assert.equal(onlyPlugins.code, 'NO_OPEN_TAB');
    const logs = await call({ type: 'GET_LOGS', platform: 'chatgpt', limit: 5 });
    assert.match(logs[0].detail, /skipped non-chat page: chatgpt\.com\/plugins/);
}));

test('Ping cascades across every open chat tab until one succeeds, or stops cleanly after trying and reloading all chats', () => withClock(async clock => {
    const stub = mockChrome({
        101: [
            { id: 95, windowId: 101, title: 'Chat 1 NoBox', url: 'https://chatgpt.com/c/one', status: 'complete' },
            { id: 96, windowId: 101, title: 'Chat 2 Modal', url: 'https://chatgpt.com/c/two', status: 'complete' },
            { id: 97, windowId: 101, title: 'Chat 3 Busy', url: 'https://chatgpt.com/c/three', status: 'complete' },
            { id: 98, windowId: 202, title: 'Chat 4 Ready', url: 'https://chatgpt.com/c/four', status: 'complete' }
        ]
    });
    await import('../background.js?v3-ping-cascade-all');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    stub.pingReplies.set(95, { code: 'NO_COMPOSER', detail: 'Missing composer' });
    stub.pingReplies.set(96, { code: 'MODAL', detail: 'Dialog open' });
    stub.pingReplies.set(97, { code: 'BUSY', detail: 'Generating' });
    stub.pingReplies.set(98, { code: 'SENT', detail: 'Delivered' });

    // Cycle 1: walks 95 -> 96 -> 97 -> 98 in a single check and succeeds on 98!
    const res1 = await call({ type: 'RUN_NOW', platform: 'chatgpt' });
    assert.equal(res1.action, 'ping');
    assert.equal(res1.sentCount, 1);
    assert.deepEqual(res1.tabIds, [98]);
    assert.equal(res1.triedCount, 4);
    assert.deepEqual(stub.histories.filter(h => h.type === 'ping').map(h => h.tabId), [95, 96, 97, 98]);

    // Cycle 2: when ALL open chats fail with NO_COMPOSER even after reload, tries every chat, reloads them once on try 2, and stops cleanly on try 3!
    stub.tabSets[101] = [
        { id: 95, windowId: 101, title: 'Broken A', url: 'https://chatgpt.com/c/one', status: 'complete' },
        { id: 96, windowId: 101, title: 'Broken B', url: 'https://chatgpt.com/c/two', status: 'complete' }
    ];
    stub.pingReplies.set(95, { code: 'NO_COMPOSER', detail: 'Still missing' });
    stub.pingReplies.set(96, { code: 'NO_COMPOSER', detail: 'Still missing' });

    await call({ type: 'START', platform: 'chatgpt', settings: { windowMinutes: 300 } });
    clock.setMinutes(300);
    await stub.alarm('chatgpt'); // Try 1: tries 95 & 96 -> retrying
    clock.setMinutes(301);
    await stub.alarm('chatgpt'); // Try 2: tries 95 & 96 -> reloads both 95 & 96 -> retrying
    clock.setMinutes(302);
    await stub.alarm('chatgpt'); // Try 3: tries 95 & 96 after reload -> all exhausted -> blocked!

    assert.ok(stub.histories.some(h => h.type === 'reload' && h.tabId === 95));
    assert.ok(stub.histories.some(h => h.type === 'reload' && h.tabId === 96));
    const st = await call({ type: 'GET_STATUS', platform: 'chatgpt', windowId: 101 });
    assert.equal(st.monitor.cycle.status, 'completed');
    assert.equal(st.monitor.cycle.action, 'blocked');
    const logs = await call({ type: 'GET_LOGS', platform: 'chatgpt', limit: 3 });
    assert.match(logs[0].detail, /trying all 2 open ChatGPT tabs/);
}));

test('Ad-hoc queued messages ("any_chat" & specific tabs) replace "hi", cascade across open chats, and never fall through to "hi" while queued items remain', () => withClock(async clock => {
    const stub = mockChrome({
        101: [
            { id: 110, windowId: 101, title: 'Broken Tab', url: 'https://chatgpt.com/c/broken-q', status: 'complete' },
            { id: 111, windowId: 101, title: 'Working Tab', url: 'https://chatgpt.com/c/work-q', status: 'complete' }
        ]
    });
    await import('../background.js?v3-adhoc-replaces-hi');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    await call({ type: 'START', platform: 'chatgpt', settings: { windowMinutes: 300 } });
    // Queue two ad-hoc messages targeting "Any open chat (replaces hi)"
    await call({ type: 'ADD_QUEUED_MESSAGE', platform: 'chatgpt', windowId: 101, targetTabId: 'any_chat', targetMode: 'any_chat', text: 'Ad-hoc task 1' });
    await call({ type: 'ADD_QUEUED_MESSAGE', platform: 'chatgpt', windowId: 101, targetTabId: 'any_chat', targetMode: 'any_chat', text: 'Ad-hoc task 2' });

    stub.proceedReplies.set(110, { code: 'NO_COMPOSER', detail: 'No box' });
    stub.proceedReplies.set(111, { code: 'SENT', detail: 'Sent task 1' });
    stub.queuedReplies.set(110, { code: 'NO_COMPOSER', detail: 'No box' });
    stub.queuedReplies.set(111, { code: 'SENT', detail: 'Sent task 2' });

    // On 5h reset: cascades 110 -> 111, sends "Ad-hoc task 1", ZERO "hi" sent, next reset advances +5h!
    clock.setMinutes(300);
    await stub.alarm('chatgpt');
    assert.ok(stub.histories.some(h => h.tabId === 111 && h.message === 'Ad-hoc task 1'));
    assert.equal(stub.histories.filter(h => h.message === 'hi').length, 0);
    assert.equal((await call({ type: 'GET_STATUS', platform: 'chatgpt', windowId: 101 })).messageQueue.length, 1);

    // Next drain tick sends "Ad-hoc task 2" (still zero "hi" sent!)
    clock.setMinutes(301);
    await stub.alarm('chatgpt');
    assert.ok(stub.histories.some(h => h.tabId === 111 && h.message === 'Ad-hoc task 2'));
    assert.equal(stub.histories.filter(h => h.message === 'hi').length, 0);
    assert.equal((await call({ type: 'GET_STATUS', platform: 'chatgpt', windowId: 101 })).messageQueue.length, 0);

    // Edge case: 2 items queued for same closed tab vs another item — if item 1 is skipped on reset while item 2 remains, MUST NOT send "hi"
    stub.tabSets[101] = [
        { id: 111, windowId: 101, title: 'Working Tab', url: 'https://chatgpt.com/c/work-q', status: 'complete' },
        { id: 112, windowId: 101, title: 'Temp Tab', url: 'https://chatgpt.com/c/temp', status: 'complete' }
    ];
    await call({ type: 'ADD_QUEUED_MESSAGE', platform: 'chatgpt', windowId: 101, targetTabId: 112, text: 'Old tab msg 1' });
    await call({ type: 'ADD_QUEUED_MESSAGE', platform: 'chatgpt', windowId: 101, targetTabId: 112, text: 'Old tab msg 2' });
    // Close tab 112 before reset; on reset msg 1 is skipped while msg 2 is still in queue -> schedules retry instead of sending "hi"!
    stub.tabSets[101] = [
        { id: 111, windowId: 101, title: 'Working Tab', url: 'https://chatgpt.com/c/work-q', status: 'complete' }
    ];
    clock.setMinutes(600);
    await stub.alarm('chatgpt');
    assert.equal(stub.histories.filter(h => h.message === 'hi').length, 0);
}));

test('Specific-tab queued message does NOT inject into a different conversation if the user navigates that SPA tab elsewhere', () => withClock(async clock => {
    const stub = mockChrome({
        101: [
            { id: 120, windowId: 101, title: 'bagrutus cursor - Antigravity', url: 'https://antigravity.google.com/remote/97c55ca1-repoA', status: 'complete' }
        ]
    });
    await import('../background.js?v3-spa-nav-guard');
    const call = async msg => { const res = await stub.send(msg); assert.equal(res.ok, true, res.error); return res.data; };

    await call({ type: 'START', platform: 'gemini', settings: { windowMinutes: 300 } });
    await call({ type: 'ADD_QUEUED_MESSAGE', platform: 'gemini', windowId: 101, targetTabId: 120, text: 'fix PR 75 in mathBagrut' });

    // Before reset, user switches that same Chrome tab (id 120) to a DIFFERENT conversation (AI-5h-Window)!
    stub.tabSets[101] = [
        { id: 120, windowId: 101, title: 'AI 5h window - Antigravity', url: 'https://antigravity.google.com/remote/8445b243-repoB', status: 'complete' }
    ];

    clock.setMinutes(300);
    await stub.alarm('gemini');

    // Must NOT have sent the mathBagrut queued message into the AI-5h-Window conversation!
    assert.equal(stub.histories.filter(h => h.message === 'fix PR 75 in mathBagrut').length, 0);
    const logs = await call({ type: 'GET_LOGS', platform: 'gemini', limit: 10 });
    assert.ok(logs.some(l => l.code === 'QUEUED_SKIPPED' && /navigated away/i.test(l.detail)));
}));
