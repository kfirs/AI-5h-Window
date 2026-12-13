import {
    ALARM_NAME, MINUTE_MS, PLATFORMS, PLATFORM_IDS, DEFAULT_SETTINGS,
    normalizePlatform, getPlatform, alarmNameForPlatform, platformFromAlarmName,
    isPlatformUrl, isNonChatPlatformUrl, isChatPlatformUrl,
    normalizeSettings, isCycleActive, isWindowResetDue, parseRateLimitResetAt,
    applySettings, tabInjectionArgs, runWithConcurrency, withTimeout
} from './core.js';
import { MAX_LOGS_PER_SCOPE, DISPLAY_LOG_LIMIT, logIndexKey, logEntryKey } from './logs.js';

const busyPlatforms = new Set();
let writeQueue = Promise.resolve();
const SCAN_PARALLELISM = 4;
const TAB_TIMEOUT_MS = 25_000;
const RETRY_MS = 30_000;
const MAX_RETRIES = 10;
const MAX_VERIFY_RETRIES = 8;
const PASSIVE_SCAN_MS = 5 * MINUTE_MS;
const QUEUE_TAB_COOLDOWN_MS = 15_000;

function serializeWrite(callback) {
    const task = writeQueue.catch(() => {}).then(callback);
    writeQueue = task.catch(() => {});
    return task;
}

async function readPlatformLogs(platformId, limit = DISPLAY_LOG_LIMIT) {
    const p = normalizePlatform(platformId);
    const indexKey = logIndexKey(p);
    const indexData = await chrome.storage.local.get(indexKey);
    const keys = Array.isArray(indexData[indexKey]) ? indexData[indexKey].slice(0, limit) : [];
    if (!keys.length) return [];
    const records = await chrome.storage.local.get(keys);
    return keys.map(key => records[key]).filter(entry => entry && typeof entry === 'object');
}

async function appendPlatformLogs(platformId, entries) {
    const p = normalizePlatform(platformId);
    const indexKey = logIndexKey(p);
    const indexData = await chrome.storage.local.get(indexKey);
    const existingKeys = Array.isArray(indexData[indexKey]) ? indexData[indexKey] : [];
    const validEntries = (Array.isArray(entries) ? entries : []).filter(e => e && typeof e === 'object').slice(0, MAX_LOGS_PER_SCOPE);
    if (!validEntries.length) return;
    const newKeys = validEntries.map(entry => logEntryKey(p, entry.timestamp || Date.now(), crypto.randomUUID()));
    const nextKeys = [...newKeys, ...existingKeys].slice(0, MAX_LOGS_PER_SCOPE);
    const evicted = existingKeys.slice(Math.max(0, MAX_LOGS_PER_SCOPE - newKeys.length));
    const writes = { [indexKey]: nextKeys };
    validEntries.forEach((entry, index) => { writes[newKeys[index]] = entry; });
    await chrome.storage.local.set(writes);
    if (evicted.length) await chrome.storage.local.remove(evicted);
}

async function clearPlatformLogs(platformId) {
    const p = normalizePlatform(platformId);
    const indexKey = logIndexKey(p);
    const indexData = await chrome.storage.local.get(indexKey);
    const keys = Array.isArray(indexData[indexKey]) ? indexData[indexKey] : [];
    await chrome.storage.local.remove([indexKey, ...keys]);
}

async function logEvent(platformId, event) {
    const p = normalizePlatform(platformId);
    await serializeWrite(async () => {
        await appendPlatformLogs(p, [{ timestamp: Date.now(), platform: p, ...event }]);
    });
}

function emptyMonitor(settings = DEFAULT_SETTINGS) {
    return { running: false, settings: normalizeSettings(settings) };
}

async function readAllState() {
    const stored = await chrome.storage.local.get(['platformMonitors', 'platformQueues', 'platformSettings', 'monitor', 'messageQueue', 'settings', 'activePlatform']);
    const legacySettings = normalizeSettings(stored.settings || DEFAULT_SETTINGS);
    const rawMonitors = stored.platformMonitors && typeof stored.platformMonitors === 'object' ? stored.platformMonitors : {};
    const rawQueues = stored.platformQueues && typeof stored.platformQueues === 'object' ? stored.platformQueues : {};
    const rawSettings = stored.platformSettings && typeof stored.platformSettings === 'object' ? stored.platformSettings : {};

    const platformMonitors = {};
    const platformQueues = {};
    const platformSettings = {};

    for (const id of PLATFORM_IDS) {
        const s = normalizeSettings(rawSettings[id] || (id === 'chatgpt' ? legacySettings : DEFAULT_SETTINGS));
        platformSettings[id] = s;
        const legacyMon = id === 'chatgpt' && !rawMonitors[id] && stored.monitor && typeof stored.monitor === 'object' ? stored.monitor : null;
        const rawMon = rawMonitors[id] || legacyMon;
        platformMonitors[id] = rawMon
            ? { ...rawMon, settings: normalizeSettings(rawMon.settings || s) }
            : emptyMonitor(s);
        const legacyQueue = id === 'chatgpt' && !Array.isArray(rawQueues[id]) && Array.isArray(stored.messageQueue) ? stored.messageQueue : [];
        platformQueues[id] = Array.isArray(rawQueues[id]) ? rawQueues[id] : legacyQueue;
    }

    const activePlatform = typeof stored.activePlatform === 'string' && stored.activePlatform in PLATFORMS
        ? stored.activePlatform
        : null;

    return { platformMonitors, platformQueues, platformSettings, activePlatform };
}

async function savePlatformMonitor(platformId, updater) {
    const p = normalizePlatform(platformId);
    return serializeWrite(async () => {
        const state = await readAllState();
        const current = state.platformMonitors[p];
        const updated = updater(current, state);
        if (!updated) return null;
        const nextMonitors = { ...state.platformMonitors, [p]: updated };
        await chrome.storage.local.set({ platformMonitors: nextMonitors });
        return updated;
    });
}

async function savePlatformQueue(platformId, updater) {
    const p = normalizePlatform(platformId);
    return serializeWrite(async () => {
        const state = await readAllState();
        const next = updater(state.platformQueues[p], state);
        if (!Array.isArray(next)) return state.platformQueues[p];
        await chrome.storage.local.set({ platformQueues: { ...state.platformQueues, [p]: next } });
        return next;
    });
}

const platformTabs = async (platformId, { includeNonChat = false } = {}) => {
    const p = normalizePlatform(platformId);
    return (await chrome.tabs.query({})).filter(tab =>
        includeNonChat ? isPlatformUrl(tab.url, p) : isChatPlatformUrl(tab.url, p)
    );
};

async function updateBadge(platformMonitors) {
    const runningCount = PLATFORM_IDS.filter(id => platformMonitors?.[id]?.running).length;
    const text = runningCount === 0 ? '' : runningCount === 1 ? '5h' : `${runningCount}x5h`;
    await chrome.action.setBadgeText({ text });
    if (runningCount > 0) await chrome.action.setBadgeBackgroundColor({ color: '#1b8a5a' });
}

async function ensurePlatformAlarm(platformId) {
    const name = alarmNameForPlatform(platformId);
    if (typeof chrome.alarms.get === 'function') {
        const existing = await chrome.alarms.get(name);
        if (existing) return;
    }
    await chrome.alarms.create(name, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
}

async function cleanupPlatformAlarmIfIdle(platformId) {
    const p = normalizePlatform(platformId);
    await serializeWrite(async () => {
        const state = await readAllState();
        const monitor = state.platformMonitors[p];
        const manualPending = monitor?.cycle?.manual && ['retrying', 'verifying'].includes(monitor.cycle.status) && isCycleActive(monitor.cycle);
        if (monitor?.running || monitor?.queueDraining || manualPending) return;
        await chrome.alarms.clear(alarmNameForPlatform(p));
    });
}

async function startMonitor(platformId, rawSettings) {
    const p = normalizePlatform(platformId);
    return serializeWrite(async () => {
        const settings = normalizeSettings(rawSettings);
        const state = await readAllState();
        const prev = state.platformMonitors[p];
        const now = Date.now();
        const keepExistingDue = Number.isFinite(prev?.nextResetAt) && prev.nextResetAt > now && prev.scheduleReason === 'manual_sync';
        const monitor = {
            running: true,
            startedAt: now,
            nextResetAt: keepExistingDue ? prev.nextResetAt : now + settings.windowMinutes * MINUTE_MS,
            scheduleReason: keepExistingDue ? 'manual_sync' : 'started',
            cycle: null,
            queueDraining: false,
            queueTabLastSentAt: {},
            pingTabId: Number.isInteger(prev?.pingTabId) ? prev.pingTabId : null,
            pingTabUrl: prev?.pingTabUrl || null,
            rateLimitedTabs: prev?.rateLimitedTabs && typeof prev.rateLimitedTabs === 'object' ? prev.rateLimitedTabs : {},
            lastScanAt: 0,
            settings
        };
        const platformMonitors = { ...state.platformMonitors, [p]: monitor };
        const platformSettings = { ...state.platformSettings, [p]: settings };
        await chrome.storage.local.set({ platformMonitors, platformSettings });
        await chrome.alarms.create(alarmNameForPlatform(p), { delayInMinutes: 0.5, periodInMinutes: 0.5 });
        await updateBadge(platformMonitors);
        return { monitor };
    });
}

async function stopMonitor(platformId) {
    const p = normalizePlatform(platformId);
    return serializeWrite(async () => {
        const state = await readAllState();
        const monitor = { ...state.platformMonitors[p], running: false, cycle: null, queueDraining: false };
        const platformMonitors = { ...state.platformMonitors, [p]: monitor };
        const prevQueue = state.platformQueues[p] || [];
        const resetQueue = prevQueue.map(item => (
            item.status === 'verifying'
                ? item
                : { ...item, tries: 0, busyTries: 0, awaitingUnlock: false }
        ));
        await chrome.alarms.clear(alarmNameForPlatform(p));
        await chrome.storage.local.set({
            platformMonitors,
            platformQueues: { ...state.platformQueues, [p]: resetQueue }
        });
        await updateBadge(platformMonitors);
        return { monitor };
    });
}

async function saveSettings(platformId, rawSettings) {
    const p = normalizePlatform(platformId);
    return serializeWrite(async () => {
        const state = await readAllState();
        const settings = normalizeSettings(rawSettings);
        const { monitor, timerUpdated } = applySettings(state.platformMonitors[p], settings, Date.now());
        await chrome.storage.local.set({
            platformMonitors: { ...state.platformMonitors, [p]: monitor },
            platformSettings: { ...state.platformSettings, [p]: settings }
        });
        return { settings, timerUpdated, nextResetAt: monitor.nextResetAt || null };
    });
}

function normalizeTabUrlKey(url) {
    try {
        const u = new URL(url);
        return `${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
    } catch {
        return '';
    }
}

function isConversationUrl(url, platformId) {
    try {
        const u = new URL(url);
        const host = u.hostname.toLowerCase();
        const pathname = u.pathname.replace(/\/+$/, '');
        if (platformId === 'claude') return /(?:^|\/)(?:chat|code)\/[^/]+/.test(pathname);
        if (platformId === 'gemini') {
            if (host === 'antigravity.google.com') return pathname.split('/').filter(Boolean).length >= 2;
            return /(?:^|\/)(?:app|remote)\/[^/]+/.test(pathname) || /(?:^|\/)gem\/[^/]+\/[^/]+/.test(pathname);
        }
        return /(?:^|\/)c\/[^/]+/.test(pathname);
    } catch {
        return false;
    }
}

function reconcileRateLimitedTabs(rawMap, liveTabs, platformId) {
    const p = normalizePlatform(platformId);
    const entries = Object.values(rawMap || {}).filter(entry => entry && typeof entry === 'object');
    if (!entries.length || !liveTabs.length) return {};
    const liveById = new Map(liveTabs.map(t => [t.id, t]));
    const usedIds = new Set();
    const next = {};
    const unmatched = [];
    for (const entry of entries) {
        const direct = liveById.get(entry.tabId);
        const sameConv = direct && (!isConversationUrl(entry.url, p) || normalizeTabUrlKey(direct.url) === normalizeTabUrlKey(entry.url));
        if (sameConv) {
            usedIds.add(direct.id);
            next[String(direct.id)] = {
                ...entry,
                tabId: direct.id,
                title: direct.title || entry.title,
                url: direct.url || entry.url
            };
        } else {
            unmatched.push(entry);
        }
    }
    for (const entry of unmatched) {
        if (!entry.url || !isConversationUrl(entry.url, p)) continue;
        const wantedKey = normalizeTabUrlKey(entry.url);
        if (!wantedKey) continue;
        const byUrl = liveTabs.find(t => !usedIds.has(t.id) && normalizeTabUrlKey(t.url) === wantedKey);
        if (byUrl) {
            usedIds.add(byUrl.id);
            next[String(byUrl.id)] = {
                ...entry,
                tabId: byUrl.id,
                title: byUrl.title || entry.title,
                url: byUrl.url || entry.url
            };
        }
    }
    return next;
}

async function resolveLiveTab(platformId, tabId, fallbackUrl = null, excludedIds = null, { matchConversationUrl = false } = {}) {
    const p = normalizePlatform(platformId);
    const wantedKey = isChatPlatformUrl(fallbackUrl, p) ? normalizeTabUrlKey(fallbackUrl) : '';
    const mustMatchUrl = matchConversationUrl && !!wantedKey && isConversationUrl(fallbackUrl, p);
    if (Number.isInteger(tabId)) {
        const direct = await chrome.tabs.get(tabId).catch(() => null);
        if (direct && isChatPlatformUrl(direct.url, p)) {
            if (!mustMatchUrl || normalizeTabUrlKey(direct.url) === wantedKey) return direct;
        }
    }
    if (wantedKey) {
        const tabs = await platformTabs(p);
        const byUrl = tabs.find(t => (!excludedIds || !excludedIds.has(t.id)) && normalizeTabUrlKey(t.url) === wantedKey);
        if (byUrl) return byUrl;
    }
    return null;
}

async function setPingTab(platformId, tabId) {
    const p = normalizePlatform(platformId);
    const meta = getPlatform(p);
    let normalized = null;
    let pingTabUrl = null;
    if (tabId !== null && tabId !== undefined && tabId !== '') {
        const id = Number(tabId);
        if (!Number.isInteger(id)) throw new Error('Invalid tab ID.');
        const tab = await chrome.tabs.get(id);
        if (!isPlatformUrl(tab.url, p)) throw new Error(`Selected tab is not a ${meta.name} tab.`);
        if (isNonChatPlatformUrl(tab.url, p)) throw new Error(`Selected ${meta.name} page has no chat input box.`);
        normalized = id;
        pingTabUrl = tab.url || null;
    }
    await savePlatformMonitor(p, current => ({ ...current, pingTabId: normalized, pingTabUrl }));
    return { pingTabId: normalized };
}

async function setNextReset(platformId, { dueAt = null, remainingMinutes = null } = {}) {
    const p = normalizePlatform(platformId);
    const now = Date.now();
    let targetAt = null;
    if (Number.isFinite(Number(dueAt)) && Number(dueAt) > now) targetAt = Math.round(Number(dueAt));
    else if (Number.isFinite(Number(remainingMinutes)) && Number(remainingMinutes) > 0) targetAt = now + Math.round(Number(remainingMinutes) * MINUTE_MS);
    if (!targetAt) throw new Error('Please enter a valid future reset time.');
    await serializeWrite(async () => {
        const state = await readAllState();
        const prev = state.platformMonitors[p];
        const settings = normalizeSettings(prev.settings || state.platformSettings[p]);
        const monitor = {
            ...prev,
            running: true,
            startedAt: prev.startedAt || now,
            nextResetAt: targetAt,
            scheduleReason: 'manual_sync',
            cycle: null,
            queueDraining: false,
            pingTabId: Number.isInteger(prev.pingTabId) ? prev.pingTabId : null,
            pingTabUrl: prev.pingTabUrl || null,
            rateLimitedTabs: prev.rateLimitedTabs && typeof prev.rateLimitedTabs === 'object' ? prev.rateLimitedTabs : {},
            settings
        };
        const platformMonitors = { ...state.platformMonitors, [p]: monitor };
        await chrome.storage.local.set({ platformMonitors });
        await chrome.alarms.create(alarmNameForPlatform(p), { delayInMinutes: 0.5, periodInMinutes: 0.5 });
        await updateBadge(platformMonitors);
    });
    await logEvent(p, { code: 'SYNCED', title: '5h Timer', detail: `Timer started — next reset synced to ${new Date(targetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` });
    return { nextResetAt: targetAt, running: true };
}

function queueItemMode(item) {
    if (item?.targetMode === 'any_chat' || item?.targetMode === 'new_chat' || item?.targetMode === 'tab') {
        return item.targetMode;
    }
    return item?.targetTabId !== null && item?.targetTabId !== undefined ? 'tab' : 'new_chat';
}

async function addQueuedMessage(platformId, windowId, { text, targetTabId = null, targetMode = null, targetWindowId = null } = {}) {
    const p = normalizePlatform(platformId);
    const meta = getPlatform(p);
    const cleaned = String(text || '').trim();
    if (!cleaned) throw new Error('Please enter a message to queue.');
    if (cleaned.length > 20000) throw new Error('Message is too long (max 20,000 characters).');
    let resolvedTabId = null;
    let resolvedMode = 'new_chat';
    let resolvedWindowId = Number.isInteger(Number(targetWindowId)) ? Number(targetWindowId) : (Number.isInteger(windowId) ? windowId : null);
    let targetTitle = 'New chat';
    let targetUrl = null;
    if (targetMode === 'any_chat' || targetTabId === 'any_chat') {
        resolvedMode = 'any_chat';
        targetTitle = 'Any open chat';
    } else if (targetTabId !== null && targetTabId !== undefined && targetTabId !== '' && targetTabId !== 'new_chat') {
        const id = Number(targetTabId);
        if (!Number.isInteger(id)) throw new Error('Invalid target tab.');
        const tab = await chrome.tabs.get(id);
        if (!isPlatformUrl(tab.url, p)) throw new Error(`Target tab must be a ${meta.name} tab.`);
        if (isNonChatPlatformUrl(tab.url, p)) throw new Error(`Target ${meta.name} page is not a chat page.`);
        resolvedMode = 'tab';
        resolvedTabId = tab.id;
        resolvedWindowId = tab.windowId;
        targetTitle = tab.title || meta.name;
        targetUrl = tab.url || null;
    }
    const item = {
        id: crypto.randomUUID(),
        platform: p,
        text: cleaned,
        targetMode: resolvedMode,
        targetTabId: resolvedTabId,
        targetWindowId: resolvedWindowId,
        targetTitle,
        targetUrl,
        createdAt: Date.now(),
        status: 'queued',
        tries: 0,
        verifyTries: 0,
        createdTabId: null,
        reloadedOnce: false,
        awaitingUnlock: false
    };
    const queue = await savePlatformQueue(p, current => [...current, item]);
    const preview = cleaned.length > 50 ? `${cleaned.slice(0, 50)}…` : cleaned;
    await logEvent(p, { tabId: resolvedTabId, title: targetTitle, url: targetUrl, code: 'QUEUED_ADDED', detail: `Queued for 5h reset: "${preview}"` });
    return { item, count: queue.length };
}

async function removeQueuedMessage(platformId, id) {
    const p = normalizePlatform(platformId);
    const queue = await savePlatformQueue(p, current => current.filter(item => item.id !== id));
    if (!queue.length) {
        await savePlatformMonitor(p, current => ({ ...current, queueDraining: false }));
        await cleanupPlatformAlarmIfIdle(p);
    }
    return { count: queue.length };
}

async function moveQueuedMessage(platformId, id, direction) {
    const p = normalizePlatform(platformId);
    const queue = await savePlatformQueue(p, current => {
        const idx = current.findIndex(item => item.id === id);
        if (idx < 0) return current;
        const swapWith = direction === 'up' ? idx - 1 : idx + 1;
        if (swapWith < 0 || swapWith >= current.length) return current;
        const next = [...current];
        [next[idx], next[swapWith]] = [next[swapWith], next[idx]];
        return next;
    });
    return { count: queue.length };
}

async function clearQueue(platformId) {
    const p = normalizePlatform(platformId);
    await savePlatformQueue(p, () => []);
    await savePlatformMonitor(p, current => ({ ...current, queueDraining: false }));
    await cleanupPlatformAlarmIfIdle(p);
    return { count: 0 };
}

async function getStatus(platformId, windowId, { includeLogs = true } = {}) {
    const p = normalizePlatform(platformId);
    const meta = getPlatform(p);
    const state = await readAllState();
    const monitor = state.platformMonitors[p];
    if (monitor.running) {
        await ensurePlatformAlarm(p);
        await updateBadge(state.platformMonitors);
    }
    const everyTab = await platformTabs(p);
    const currentWinId = Number.isInteger(windowId) ? windowId : null;
    const windowOrder = [
        ...(currentWinId !== null ? [currentWinId] : []),
        ...new Set(everyTab.map(t => t.windowId).filter(id => id !== currentWinId))
    ];
    const windowNumbers = new Map(windowOrder.map((id, i) => [id, i + 1]));
    const allTabs = everyTab
        .map(t => ({
            id: t.id,
            windowId: t.windowId,
            title: t.title || meta.name,
            url: t.url,
            isCurrentWindow: currentWinId === null ? true : t.windowId === currentWinId,
            windowNumber: windowNumbers.get(t.windowId) || 1
        }))
        .sort((a, b) => (a.isCurrentWindow === b.isCurrentWindow ? 0 : a.isCurrentWindow ? -1 : 1) || (a.windowNumber - b.windowNumber) || (a.id - b.id));
    const liveIds = new Set(allTabs.map(t => t.id));
    const reconciledRl = reconcileRateLimitedTabs(monitor.rateLimitedTabs, allTabs, p);
    const rateLimitedTabs = Object.values(reconciledRl)
        .sort((a, b) => (a.detectedAt || 0) - (b.detectedAt || 0));
    const pingByUrl = !liveIds.has(monitor.pingTabId) && monitor.pingTabUrl
        ? allTabs.find(t => normalizeTabUrlKey(t.url) === normalizeTabUrlKey(monitor.pingTabUrl))
        : null;
    const pingTabId = Number.isInteger(monitor.pingTabId) && liveIds.has(monitor.pingTabId)
        ? monitor.pingTabId
        : (pingByUrl ? pingByUrl.id : null);

    const now = Date.now();
    const platformSummaries = Object.fromEntries(PLATFORM_IDS.map(id => {
        const m = state.platformMonitors[id];
        const active = isCycleActive(m.cycle, now) || (!!m.queueDraining && (state.platformQueues[id] || []).length > 0);
        return [id, {
            running: !!m.running,
            active,
            nextResetAt: m.nextResetAt || null,
            queueCount: (state.platformQueues[id] || []).length
        }];
    }));

    return {
        platform: p,
        platformMeta: meta,
        platformSummaries,
        monitor: {
            running: !!monitor.running,
            nextResetAt: monitor.nextResetAt || null,
            scheduleReason: monitor.scheduleReason || null,
            cycle: monitor.cycle || null,
            queueDraining: !!monitor.queueDraining,
            pingTabId,
            rateLimitedTabs
        },
        settings: normalizeSettings(monitor.settings || state.platformSettings[p]),
        tabs: allTabs,
        allTabs,
        messageQueue: state.platformQueues[p],
        ...(includeLogs ? { logs: await readPlatformLogs(p, 20) } : {})
    };
}

async function hasHostPermission(url) {
    if (!chrome.permissions?.contains) return true;
    try {
        const origin = `${new URL(url).origin}/*`;
        return await chrome.permissions.contains({ origins: [origin] });
    } catch {
        return false;
    }
}

async function waitTabReady(tabId, platformId, maxMs = 10_000) {
    const p = normalizePlatform(platformId);
    const until = Date.now() + maxMs;
    while (Date.now() < until) {
        try {
            const tab = await chrome.tabs.get(tabId);
            if (tab.status === 'complete' && isPlatformUrl(tab.url, p)) return tab;
        } catch { return null; }
        await new Promise(resolve => setTimeout(resolve, 600));
    }
    try { return await chrome.tabs.get(tabId); } catch { return null; }
}

async function performTab(tab, message, mode, platformId) {
    const p = normalizePlatform(platformId);
    const meta = getPlatform(p);
    const canWake = ['proceed', 'queued', 'ping'].includes(mode);
    let targetTab = tab;
    if (canWake && (targetTab.discarded || targetTab.frozen) && typeof chrome.tabs.reload === 'function') {
        try {
            await chrome.tabs.reload(targetTab.id);
            const woke = await waitTabReady(targetTab.id, p, 10_000);
            if (woke) targetTab = woke;
        } catch { /* proceed to executeScript */ }
    }
    const exec = async (targetOverride = null) => {
        const injected = await chrome.scripting.executeScript({
            target: targetOverride || { tabId: targetTab.id },
            func: actOnPlatformTab,
            args: tabInjectionArgs(message, mode, p)
        });
        const topResult = injected?.[0]?.result || { code: 'ERROR', detail: 'No response from tab' };
        if (!targetOverride && canWake && topResult.code === 'NO_COMPOSER' && topResult.iframeCount > 0) {
            try {
                const probes = await chrome.scripting.executeScript({
                    target: { tabId: targetTab.id, allFrames: true },
                    func: actOnPlatformTab,
                    args: tabInjectionArgs('', 'rate_limit_check', p)
                });
                const frameMatch = (probes || []).find(entry => entry && entry.frameId > 0 && entry.result?.hasComposer);
                if (frameMatch) {
                    return exec({ tabId: targetTab.id, frameIds: [frameMatch.frameId] });
                }
            } catch { /* keep topResult with debug details */ }
        }
        return { tabId: targetTab.id, title: targetTab.title || meta.name, url: targetTab.url, ...topResult };
    };
    try {
        return await exec();
    } catch (error) {
        const msg = error?.message || 'Script injection failed';
        const isAccessError = /cannot access contents|extension manifest must request permission|host permission/i.test(msg);
        if (isAccessError) {
            const granted = await hasHostPermission(targetTab.url);
            if (!granted) {
                return {
                    tabId: targetTab.id, title: targetTab.title || meta.name, url: targetTab.url,
                    code: 'PERMISSION_REQUIRED',
                    detail: `Site access to ${meta.domainsLabel} is not granted. Click "Grant Access" in the popup (or enable Site Access in Extensions settings).`
                };
            }
            if (canWake && typeof chrome.tabs.reload === 'function') {
                try {
                    await chrome.tabs.reload(targetTab.id);
                    const reloaded = await waitTabReady(targetTab.id, p, 10_000);
                    if (reloaded) targetTab = reloaded;
                    return await exec();
                } catch (retryError) {
                    const retryMsg = retryError?.message || msg;
                    return {
                        tabId: targetTab.id, title: targetTab.title || meta.name, url: targetTab.url,
                        code: 'PERMISSION_REQUIRED',
                        detail: `Browser blocked script access (${retryMsg}). Check Site Access for ${meta.domainsLabel} in Extensions settings and reload the tab.`
                    };
                }
            }
        }
        return { tabId: targetTab.id, title: targetTab.title || meta.name, url: targetTab.url, code: 'ERROR', detail: msg };
    }
}

async function scanRateLimits(platformId, { logSummary = true, updateScanAt = false } = {}) {
    const p = normalizePlatform(platformId);
    const meta = getPlatform(p);
    const tabs = await platformTabs(p);
    const scans = await runWithConcurrency(tabs, SCAN_PARALLELISM, async tab => {
        if (tab.discarded) {
            return { tab, res: { tabId: tab.id, title: tab.title || meta.name, url: tab.url, code: 'DISCARDED', discarded: true } };
        }
        const res = await withTimeout(
            performTab(tab, '', 'rate_limit_check', p),
            TAB_TIMEOUT_MS,
            () => ({ tabId: tab.id, title: tab.title || meta.name, url: tab.url, code: 'TIMEOUT', detail: 'Scan timed out' })
        );
        return { tab, res };
    });
    const now = Date.now();
    let bestResetAt = null;
    let pausedTabs = [];
    let syncedTo = null;

    await savePlatformMonitor(p, (current, state) => {
        const nextRl = reconcileRateLimitedTabs(current.rateLimitedTabs, tabs, p);
        for (const { tab, res } of scans) {
            const key = String(tab.id);
            if (res.code === 'RATE_LIMITED') {
                const parsed = parseRateLimitResetAt(res.bannerText || res.detail || '', now);
                if (parsed && (!bestResetAt || parsed < bestResetAt)) bestResetAt = parsed;
                nextRl[key] = {
                    tabId: tab.id,
                    title: tab.title || meta.name,
                    url: tab.url,
                    detectedAt: nextRl[key]?.detectedAt || now,
                    bannerText: String(res.bannerText || res.detail || '').slice(0, 240),
                    userMessageCount: Number.isFinite(res.userMessageCount) ? res.userMessageCount : null,
                    resetAtHint: parsed
                };
            } else if (nextRl[key]) {
                const prev = nextRl[key];
                const userContinued = Number.isFinite(res.userMessageCount) && Number.isFinite(prev.userMessageCount) && res.userMessageCount > prev.userMessageCount;
                if (res.code === 'BUSY' || userContinued) delete nextRl[key];
            }
        }
        pausedTabs = Object.values(nextRl).sort((a, b) => (a.detectedAt || 0) - (b.detectedAt || 0));
        const nextMonitor = { ...current, rateLimitedTabs: nextRl };
        if (updateScanAt) nextMonitor.lastScanAt = now;
        const settings = normalizeSettings(current.settings || state.platformSettings[p]);
        const manualOverrideActive = current.scheduleReason === 'manual_sync' && Number.isFinite(current.nextResetAt) && current.nextResetAt > now;
        if (bestResetAt && current.running && settings.autoSyncFromBanner && !manualOverrideActive) {
            const candidate = bestResetAt + 30_000;
            if (Math.abs((current.nextResetAt || 0) - candidate) > MINUTE_MS) {
                nextMonitor.nextResetAt = candidate;
                nextMonitor.scheduleReason = 'banner_sync';
                syncedTo = candidate;
            }
        }
        return nextMonitor;
    });

    if (syncedTo) {
        await logEvent(p, { code: 'SYNCED', title: '5h Timer', detail: `Auto-synced reset time from banner to ${new Date(syncedTo).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` });
    }
    if (logSummary) {
        const summaryDebug = scans.slice(0, 6).map(({ tab, res }) => {
            const t = String(tab.title || meta.name).slice(0, 22);
            if (res.code === 'RATE_LIMITED') return `${t}:PAUSED("${String(res.bannerText || '').slice(0, 45)}")`;
            const hint = res.nearBannerText ? ` near="${String(res.nearBannerText).slice(0, 50)}"` : '';
            return `${t}:${res.code}${res.hasComposer === false ? '/no-box' : ''}${hint}`;
        }).join(' | ');
        await logEvent(p, {
            code: 'SCANNED',
            title: 'Tab Scan',
            debug: summaryDebug || undefined,
            detail: `Scanned ${tabs.length} ${meta.name} tab(s); found ${pausedTabs.length} paused on a rate-limit banner.`
        });
    }
    return { scanned: tabs.length, pausedTabs, syncedTo };
}

async function createNewChatTab(platformId, preferredWindowId) {
    const meta = getPlatform(platformId);
    const createOpts = { url: meta.newChatUrl, active: false };
    if (Number.isInteger(preferredWindowId)) {
        try {
            const win = await chrome.windows.get(preferredWindowId);
            if (win && win.type === 'normal') createOpts.windowId = preferredWindowId;
        } catch { /* window closed; let browser pick active window */ }
    }
    return chrome.tabs.create(createOpts);
}

async function drainMessageQueue(platformId, { isResetTrigger = false, manual = false } = {}) {
    const p = normalizePlatform(platformId);
    const state = await readAllState();
    const queue = state.platformQueues[p] || [];
    if (!queue.length) {
        await savePlatformMonitor(p, current => current.queueDraining ? { ...current, queueDraining: false } : null);
        return { hasQueue: false, sentCount: 0, remainingCount: 0, handledTabIds: [], waitingBusy: false, needsResetRetry: false, hitNewRateLimit: false, verifying: false };
    }

    const monitor = state.platformMonitors[p];
    const settings = normalizeSettings(monitor.settings || state.platformSettings[p]);
    const lastSentMap = { ...(monitor.queueTabLastSentAt || {}) };

    // Pick at most ONE head item per target tab / conversation URL (and one each for 'any_chat' and 'new_chat')
    // so messages to the SAME target are always sent strictly one-by-one, while different targets proceed independently.
    const heads = [];
    const seenTargets = new Set();
    for (const item of queue) {
        const itemMode = queueItemMode(item);
        const tabKey = itemMode === 'tab' ? `tab:${item.targetTabId}` : itemMode;
        const urlKey = itemMode === 'tab' && isConversationUrl(item.targetUrl, p)
            ? `url:${normalizeTabUrlKey(item.targetUrl)}`
            : null;
        if (seenTargets.has(tabKey) || (urlKey && seenTargets.has(urlKey))) continue;
        seenTargets.add(tabKey);
        if (urlKey) seenTargets.add(urlKey);
        heads.push(item);
    }

    // Pre-claim live tab IDs already directly targeted by other head items so URL fallback or 'any_chat'
    // never collides with a tab that has its own dedicated queued message in this pass.
    const livePlatformTabs = await platformTabs(p);
    const liveTabIds = new Set(livePlatformTabs.map(t => t.id));
    const claimedTabIds = new Set();
    for (const hItem of heads) {
        const directId = hItem.createdTabId || hItem.targetTabId;
        if (Number.isInteger(directId) && liveTabIds.has(directId)) claimedTabIds.add(directId);
    }

    let sentCount = 0;
    const handledTabIds = new Set();
    let waitingBusy = false;
    let needsResetRetry = false;
    let hitNewRateLimit = false;
    let verifying = false;
    const clearedRlTabs = [];
    const newRlEntries = [];
    let bestBannerResetAt = null;
    const removedIds = new Set();
    const updatedItems = new Map();

    const preview = text => (text.length > 55 ? `${text.slice(0, 55)}…` : text);

    for (let item of heads) {
        const itemMode = queueItemMode(item);
        if (item.status === 'verifying') {
            const targetId = item.createdTabId || item.targetTabId;
            const tab = await resolveLiveTab(p, targetId, item.targetUrl, claimedTabIds, { matchConversationUrl: true });
            if (!tab) {
                removedIds.add(item.id);
                await logEvent(p, { tabId: targetId, title: item.targetTitle, url: item.targetUrl, code: 'QUEUED_SKIPPED', detail: `Target tab closed or navigated away while verifying queued message: "${preview(item.text)}"` });
                continue;
            }
            claimedTabIds.add(tab.id);
            handledTabIds.add(tab.id);
            const check = await performTab(tab, item.text, 'verify', p);
            const countIncreased = !item.repeatedSameMessage || !Number.isFinite(item.beforeUserMessages) || (Number.isFinite(check.userMessageCount) && check.userMessageCount > item.beforeUserMessages);
            if (check.code === 'DELIVERY_CONFIRMED' && countIncreased) {
                removedIds.add(item.id);
                sentCount++;
                lastSentMap[String(tab.id)] = Date.now();
                clearedRlTabs.push(tab.id);
                await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, code: 'QUEUED_SENT', detail: `Verified queued message: "${preview(item.text)}"` });
            } else {
                const verifyTries = (item.verifyTries || 0) + 1;
                if (verifyTries >= MAX_VERIFY_RETRIES) {
                    removedIds.add(item.id);
                    await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, debug: check.debug, code: 'QUEUED_BLOCKED', detail: `Could not verify queued message after ${verifyTries} checks: "${preview(item.text)}"` });
                } else {
                    updatedItems.set(item.id, {
                        ...item,
                        targetTabId: itemMode === 'tab' ? tab.id : null,
                        createdTabId: itemMode !== 'tab' ? tab.id : item.createdTabId,
                        targetUrl: tab.url || item.targetUrl,
                        verifyTries
                    });
                    verifying = true;
                }
            }
            continue;
        }

        if (itemMode === 'any_chat') {
            const now = Date.now();
            const isUnlocking = isResetTrigger || !!item.awaitingUnlock;
            const candidates = [];
            const seenCand = new Set();
            const addCand = t => {
                if (!t || seenCand.has(t.id) || handledTabIds.has(t.id) || claimedTabIds.has(t.id)) return;
                seenCand.add(t.id);
                candidates.push(t);
            };
            const preferredPing = await resolveLiveTab(p, monitor.pingTabId, monitor.pingTabUrl);
            if (preferredPing) addCand(preferredPing);
            for (const t of livePlatformTabs) if (!t.discarded) addCand(t);
            for (const t of livePlatformTabs) addCand(t);

            if (!candidates.length) {
                if (livePlatformTabs.length > 0 && (claimedTabIds.size > 0 || handledTabIds.size > 0)) {
                    // Other open tab(s) are busy handling their own queued message in this pass; retry on next tick.
                    waitingBusy = true;
                    continue;
                }
                const tries = (item.tries || 0) + 1;
                if (tries < MAX_RETRIES) {
                    updatedItems.set(item.id, { ...item, tries, awaitingUnlock: isUnlocking });
                    needsResetRetry = true;
                    await logEvent(p, { title: 'Any open chat', code: 'WAITING', detail: `No open ${getPlatform(p).name} chat tab for queued message (try ${tries}/${MAX_RETRIES}); retrying in 30s.` });
                } else {
                    removedIds.add(item.id);
                    await logEvent(p, { title: 'Any open chat', code: 'QUEUED_BLOCKED', detail: `No open ${getPlatform(p).name} chat tab found after ${tries} tries for queued message: "${preview(item.text)}"` });
                }
                continue;
            }

            let anySent = false;
            let anyVerifying = false;
            let anyHitLimit = false;
            let cooldownSkipped = 0;
            const anyFailed = [];
            for (const cand of candidates) {
                if (!isUnlocking && now - (Number(lastSentMap[String(cand.id)]) || 0) < QUEUE_TAB_COOLDOWN_MS) {
                    cooldownSkipped++;
                    continue;
                }
                const res = await performTab(cand, item.text, isUnlocking ? 'proceed' : 'queued', p);
                if (res.code === 'SENT') {
                    removedIds.add(item.id);
                    sentCount++;
                    handledTabIds.add(cand.id);
                    claimedTabIds.add(cand.id);
                    lastSentMap[String(cand.id)] = Date.now();
                    clearedRlTabs.push(cand.id);
                    const fbHint = anyFailed.length ? ` (after trying ${anyFailed.length} other tab${anyFailed.length === 1 ? '' : 's'})` : '';
                    await logEvent(p, { tabId: cand.id, title: cand.title || 'Any open chat', url: cand.url, code: 'QUEUED_SENT', detail: `Sent queued message${fbHint}: "${preview(item.text)}"` });
                    anySent = true;
                    break;
                }
                if (res.sendClicked || res.code === 'SEND_NOT_ACCEPTED') {
                    handledTabIds.add(cand.id);
                    claimedTabIds.add(cand.id);
                    updatedItems.set(item.id, {
                        ...item,
                        status: 'verifying',
                        verifyTries: 0,
                        awaitingUnlock: false,
                        createdTabId: cand.id,
                        targetUrl: res.url || cand.url || item.targetUrl,
                        beforeUserMessages: res.beforeUserMessages,
                        repeatedSameMessage: res.repeatedSameMessage
                    });
                    verifying = true;
                    anyVerifying = true;
                    await logEvent(p, { tabId: cand.id, title: cand.title || 'Any open chat', url: cand.url, debug: res.debug, code: 'WAITING', detail: 'Clicked Send for queued message; verifying delivery in 30s.' });
                    break;
                }
                if ((res.code === 'RATE_LIMITED' || res.code === 'DISABLED') && !isUnlocking) {
                    hitNewRateLimit = true;
                    anyHitLimit = true;
                    const parsedReset = parseRateLimitResetAt(res.bannerText || res.detail || '', Date.now());
                    if (parsedReset && (!bestBannerResetAt || parsedReset < bestBannerResetAt)) bestBannerResetAt = parsedReset;
                    newRlEntries.push({
                        tabId: cand.id,
                        title: cand.title || 'Any open chat',
                        url: cand.url,
                        detectedAt: Date.now(),
                        bannerText: String(res.bannerText || res.detail || '').slice(0, 240),
                        userMessageCount: Number.isFinite(res.userMessageCount) ? res.userMessageCount : null,
                        resetAtHint: parsedReset
                    });
                    await logEvent(p, { tabId: cand.id, title: cand.title || 'Any open chat', url: cand.url, code: 'QUEUED_PAUSED', detail: 'Hit rate limit mid-queue; remaining message(s) saved for next 5h reset.' });
                    break;
                }
                anyFailed.push({ tab: cand, res });
            }
            if (anySent || anyVerifying || anyHitLimit) continue;

            if (!anyFailed.length && cooldownSkipped > 0) {
                waitingBusy = true;
                continue;
            }
            if (anyFailed.every(a => a.res.code === 'BUSY')) {
                const busyTries = (item.busyTries || 0) + 1;
                if (busyTries >= 40) {
                    removedIds.add(item.id);
                    await logEvent(p, { title: 'Any open chat', code: 'QUEUED_BLOCKED', detail: `Open chat tab(s) stayed busy for ${busyTries} checks; skipped queued message: "${preview(item.text)}"` });
                } else {
                    updatedItems.set(item.id, { ...item, busyTries });
                    waitingBusy = true;
                }
                continue;
            }
            const tries = (item.tries || 0) + 1;
            const summary = anyFailed.slice(0, 4).map(a => `${String(a.tab.title || 'Chat').slice(0, 18)}:${a.res.code}`).join(', ');
            const dbg = anyFailed.slice(0, 3).map(a => a.res.debug).filter(Boolean).join(' || ') || undefined;
            if (tries < MAX_RETRIES) {
                let reloadedOnce = !!item.reloadedOnce;
                if (tries === 2 && !reloadedOnce && typeof chrome.tabs.reload === 'function') {
                    const toReload = anyFailed
                        .filter(a => ['NO_COMPOSER', 'DISABLED', 'RATE_LIMITED'].includes(a.res.code))
                        .slice(0, 2);
                    for (const { tab: rTab } of toReload) {
                        try {
                            await chrome.tabs.reload(rTab.id);
                            reloadedOnce = true;
                            await logEvent(p, { tabId: rTab.id, title: rTab.title || 'Any open chat', url: rTab.url, code: 'RELOADED', detail: 'Reloaded tab once to recover composer for queued message.' });
                        } catch { /* continue retry */ }
                    }
                }
                updatedItems.set(item.id, { ...item, tries, reloadedOnce, awaitingUnlock: isUnlocking });
                needsResetRetry = true;
                await logEvent(p, { title: 'Any open chat', debug: dbg, code: 'WAITING', detail: `Tried ${anyFailed.length} open tab(s) (${summary}), try ${tries}/${MAX_RETRIES}; retrying queued message in 30s.` });
            } else {
                removedIds.add(item.id);
                await logEvent(p, { title: 'Any open chat', debug: dbg, code: 'QUEUED_BLOCKED', detail: `Queued message failed across ${anyFailed.length} tab(s) (${summary}): "${preview(item.text)}"` });
            }
            continue;
        }

        let tab = null;
        if (itemMode === 'tab') {
            tab = await resolveLiveTab(p, item.targetTabId, item.targetUrl, claimedTabIds, { matchConversationUrl: true });
            if (!tab) {
                removedIds.add(item.id);
                await logEvent(p, { tabId: item.targetTabId, title: item.targetTitle, url: item.targetUrl, code: 'QUEUED_SKIPPED', detail: `Target chat was closed or navigated away; skipped queued message to avoid sending to wrong chat: "${preview(item.text)}"` });
                continue;
            }
            claimedTabIds.add(tab.id);
            if (tab.id !== item.targetTabId) {
                item = { ...item, targetTabId: tab.id, targetWindowId: tab.windowId, targetTitle: tab.title || item.targetTitle, targetUrl: tab.url || item.targetUrl };
                updatedItems.set(item.id, item);
            }
        } else {
            if (Number.isInteger(item.createdTabId)) {
                tab = await resolveLiveTab(p, item.createdTabId, item.targetUrl, claimedTabIds);
                if (tab) {
                    claimedTabIds.add(tab.id);
                    if (tab.id !== item.createdTabId) {
                        item = { ...item, createdTabId: tab.id, targetUrl: tab.url || item.targetUrl };
                        updatedItems.set(item.id, item);
                    }
                }
            }
            if (!tab) {
                if (typeof chrome.tabs.create !== 'function') {
                    removedIds.add(item.id);
                    await logEvent(p, { title: 'New chat', code: 'QUEUED_BLOCKED', detail: 'Unable to open a new chat tab for queued message.' });
                    continue;
                }
                const created = await createNewChatTab(p, item.targetWindowId);
                claimedTabIds.add(created.id);
                item = { ...item, createdTabId: created.id, targetUrl: created.url || item.targetUrl };
                updatedItems.set(item.id, item);
                tab = await waitTabReady(created.id, p, 10_000);
                if (!tab || !isPlatformUrl(tab.url, p)) {
                    const tries = (item.tries || 0) + 1;
                    if (tries < MAX_RETRIES) {
                        item = { ...item, tries };
                        updatedItems.set(item.id, item);
                        needsResetRetry = true;
                    } else {
                        removedIds.add(item.id);
                        await logEvent(p, { tabId: created.id, title: 'New chat', code: 'QUEUED_BLOCKED', detail: 'New chat tab failed to load for queued message.' });
                    }
                    continue;
                }
                item = { ...item, targetUrl: tab.url || item.targetUrl };
                updatedItems.set(item.id, item);
            }
        }

        if (handledTabIds.has(tab.id)) {
            waitingBusy = true;
            continue;
        }
        handledTabIds.add(tab.id);
        const now = Date.now();
        const isUnlocking = isResetTrigger || !!item.awaitingUnlock;
        if (!isUnlocking && now - (Number(lastSentMap[String(tab.id)]) || 0) < QUEUE_TAB_COOLDOWN_MS) {
            waitingBusy = true;
            continue;
        }

        const mode = itemMode === 'new_chat' ? 'ping' : (isUnlocking ? 'proceed' : 'queued');
        const res = await performTab(tab, item.text, mode, p);

        if (res.code === 'SENT') {
            removedIds.add(item.id);
            sentCount++;
            lastSentMap[String(tab.id)] = Date.now();
            clearedRlTabs.push(tab.id);
            await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, code: 'QUEUED_SENT', detail: `Sent queued message: "${preview(item.text)}"` });
        } else if (res.code === 'BUSY') {
            const busyTries = (item.busyTries || 0) + 1;
            if (busyTries >= 40) {
                removedIds.add(item.id);
                await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, code: 'QUEUED_BLOCKED', detail: `Tab stayed busy for ${busyTries} checks; skipped queued message: "${preview(item.text)}"` });
            } else {
                updatedItems.set(item.id, { ...item, busyTries });
                waitingBusy = true;
            }
        } else if (res.sendClicked || res.code === 'SEND_NOT_ACCEPTED') {
            updatedItems.set(item.id, {
                ...item,
                status: 'verifying',
                verifyTries: 0,
                awaitingUnlock: false,
                targetUrl: res.url || tab.url || item.targetUrl,
                beforeUserMessages: res.beforeUserMessages,
                repeatedSameMessage: res.repeatedSameMessage
            });
            verifying = true;
            await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, debug: res.debug, code: 'WAITING', detail: 'Clicked Send for queued message; verifying delivery in 30s.' });
        } else if (res.code === 'RATE_LIMITED' || res.code === 'DISABLED') {
            if (!isUnlocking) {
                hitNewRateLimit = true;
                const parsedReset = parseRateLimitResetAt(res.bannerText || res.detail || '', Date.now());
                if (parsedReset && (!bestBannerResetAt || parsedReset < bestBannerResetAt)) bestBannerResetAt = parsedReset;
                newRlEntries.push({
                    tabId: tab.id,
                    title: tab.title || item.targetTitle,
                    url: tab.url,
                    detectedAt: Date.now(),
                    bannerText: String(res.bannerText || res.detail || '').slice(0, 240),
                    userMessageCount: Number.isFinite(res.userMessageCount) ? res.userMessageCount : null,
                    resetAtHint: parsedReset
                });
                await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, code: 'QUEUED_PAUSED', detail: 'Hit rate limit mid-queue; remaining message(s) saved for next 5h reset.' });
            } else {
                const tries = (item.tries || 0) + 1;
                if (tries < MAX_RETRIES) {
                    let reloadedOnce = !!item.reloadedOnce;
                    if (tries === 2 && !reloadedOnce && isConversationUrl(tab.url, p) && typeof chrome.tabs.reload === 'function') {
                        try {
                            await chrome.tabs.reload(tab.id);
                            reloadedOnce = true;
                            await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, code: 'RELOADED', detail: 'Reloaded tab once to clear stale rate-limit lock for queued message.' });
                        } catch { /* continue retry */ }
                    }
                    updatedItems.set(item.id, { ...item, tries, reloadedOnce, awaitingUnlock: true });
                    needsResetRetry = true;
                    await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, debug: res.debug, code: 'WAITING', detail: `Tab still locked (${res.code}, try ${tries}/${MAX_RETRIES}); retrying queued message in 30s.` });
                } else {
                    removedIds.add(item.id);
                    await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, debug: res.debug, code: 'QUEUED_BLOCKED', detail: `Queued message failed after ${tries} tries (${res.code}): "${preview(item.text)}"` });
                }
            }
        } else {
            const tries = (item.tries || 0) + 1;
            if (tries < MAX_RETRIES) {
                let reloadedOnce = !!item.reloadedOnce;
                if (res.code === 'NO_COMPOSER' && tries === 2 && !reloadedOnce && typeof chrome.tabs.reload === 'function') {
                    try {
                        await chrome.tabs.reload(tab.id);
                        reloadedOnce = true;
                        await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, code: 'RELOADED', detail: 'Reloaded tab once after NO_COMPOSER for queued message.' });
                    } catch { /* continue retry */ }
                }
                updatedItems.set(item.id, { ...item, tries, reloadedOnce, awaitingUnlock: isUnlocking });
                needsResetRetry = true;
                await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, debug: res.debug, code: 'WAITING', detail: `Queued message not ready (${res.code}, try ${tries}/${MAX_RETRIES}); retrying in 30s.` });
            } else {
                removedIds.add(item.id);
                await logEvent(p, { tabId: tab.id, title: tab.title || item.targetTitle, url: tab.url, debug: res.debug, code: 'QUEUED_BLOCKED', detail: `Queued message failed (${res.code}): "${preview(item.text)}"` });
            }
        }
    }

    const remainingQueue = await savePlatformQueue(p, current =>
        current
            .filter(item => !removedIds.has(item.id))
            .map(item => updatedItems.has(item.id) ? updatedItems.get(item.id) : item)
    );

    const shouldKeepDraining = remainingQueue.length > 0 && !hitNewRateLimit && (sentCount > 0 || waitingBusy || verifying || (!isResetTrigger && needsResetRetry));
    let syncedTo = null;
    await savePlatformMonitor(p, current => {
        const rl = reconcileRateLimitedTabs(current.rateLimitedTabs, livePlatformTabs, p);
        for (const tid of clearedRlTabs) delete rl[String(tid)];
        for (const entry of newRlEntries) rl[String(entry.tabId)] = entry;
        const next = {
            ...current,
            rateLimitedTabs: rl,
            queueTabLastSentAt: lastSentMap,
            queueDraining: hitNewRateLimit ? false : (remainingQueue.length === 0 ? false : (shouldKeepDraining ? true : !!current.queueDraining))
        };
        const manualOverrideActive = current.scheduleReason === 'manual_sync' && Number.isFinite(current.nextResetAt) && current.nextResetAt > Date.now();
        if (bestBannerResetAt && current.running && settings.autoSyncFromBanner && !manualOverrideActive) {
            const candidate = bestBannerResetAt + 30_000;
            if (Math.abs((current.nextResetAt || 0) - candidate) > MINUTE_MS) {
                next.nextResetAt = candidate;
                next.scheduleReason = 'banner_sync';
                syncedTo = candidate;
            }
        }
        return next;
    });
    if (syncedTo) {
        await logEvent(p, { code: 'SYNCED', title: '5h Timer', detail: `Auto-synced reset time from banner to ${new Date(syncedTo).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` });
    }
    if (shouldKeepDraining && manual && !monitor.running) await ensurePlatformAlarm(p);
    if (!shouldKeepDraining && !monitor.running && !isResetTrigger) await cleanupPlatformAlarmIfIdle(p);

    return {
        hasQueue: true,
        sentCount,
        remainingCount: remainingQueue.length,
        handledTabIds: [...handledTabIds],
        waitingBusy,
        needsResetRetry,
        hitNewRateLimit,
        verifying
    };
}

async function runResetCheck(platformId, { manual = false, continuingCycle = false } = {}) {
    const p = normalizePlatform(platformId);
    const meta = getPlatform(p);
    const state = await readAllState();
    const monitor = state.platformMonitors[p];
    const settings = normalizeSettings(monitor.settings || state.platformSettings[p]);
    const now = Date.now();
    const existing = continuingCycle && isCycleActive(monitor.cycle, now) ? monitor.cycle : null;
    const cycleId = existing?.id || `w5h-${p}-${now}`;
    const { proceedMessage, pingMessage } = settings;
    let liveTabsSnapshot = null;
    let scannedRlEntries = [];
    let bestScannedResetAt = null;

    const mergeRlState = (rawRl, clearedTabIds = []) => {
        const base = liveTabsSnapshot
            ? reconcileRateLimitedTabs(rawRl, liveTabsSnapshot, p)
            : { ...(rawRl || {}) };
        for (const entry of scannedRlEntries) {
            const k = String(entry.tabId);
            base[k] = { ...entry, detectedAt: base[k]?.detectedAt || entry.detectedAt };
        }
        for (const tid of clearedTabIds) delete base[String(tid)];
        return base;
    };

    const completeCycle = async (action, detail, clearedTabIds = [], extra = {}) => {
        const doneAt = Date.now();
        let syncedBannerTo = null;
        await savePlatformMonitor(p, current => {
            const rl = mergeRlState(current.rateLimitedTabs, clearedTabIds);
            const curSettings = normalizeSettings(current.settings || settings);
            const next = {
                ...current,
                rateLimitedTabs: rl,
                cycle: { id: cycleId, status: 'completed', manual, action, startedAt: existing?.startedAt || now, finishedAt: doneAt, detail, ...extra }
            };
            if (current.running) {
                const preserveFutureOnManualFail = manual && action === 'blocked' && Number.isFinite(current.nextResetAt) && current.nextResetAt > doneAt;
                if (!preserveFutureOnManualFail) {
                    if (action === 'blocked' && bestScannedResetAt && bestScannedResetAt > doneAt && curSettings.autoSyncFromBanner) {
                        next.nextResetAt = bestScannedResetAt + 30_000;
                        next.scheduleReason = 'banner_sync';
                        syncedBannerTo = next.nextResetAt;
                    } else {
                        next.nextResetAt = doneAt + curSettings.windowMinutes * MINUTE_MS;
                        next.scheduleReason = action === 'queued' ? 'queued_sent' : action === 'proceed' ? 'proceed_sent' : action === 'ping' ? 'ping_sent' : 'completed';
                    }
                }
            }
            return next;
        });
        if (syncedBannerTo) {
            await logEvent(p, { code: 'SYNCED', title: '5h Timer', detail: `Auto-synced reset time from banner to ${new Date(syncedBannerTo).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` });
        }
        await cleanupPlatformAlarmIfIdle(p);
    };

    const scheduleRetry = async (status, action, targetTabId, tries, detail, extra = {}) => {
        const retryAt = Date.now() + RETRY_MS;
        await savePlatformMonitor(p, current => ({
            ...current,
            rateLimitedTabs: mergeRlState(current.rateLimitedTabs),
            cycle: { id: cycleId, status, manual, action, targetTabId, tries, retryAt, startedAt: existing?.startedAt || now, detail, ...extra }
        }));
        if (manual) await ensurePlatformAlarm(p);
        return retryAt;
    };

    const verifyFailedSet = new Set(Array.isArray(existing?.verifyFailedTabIds) ? existing.verifyFailedTabIds : []);

    // Never double-click Send if a previous click was unconfirmed — verify delivery instead.
    if (existing?.status === 'verifying' && (Number.isInteger(existing.targetTabId) || existing.targetTabUrl)) {
        const tab = await resolveLiveTab(p, existing.targetTabId, existing.targetTabUrl, null, { matchConversationUrl: true });
        if (!tab) {
            if (Number.isInteger(existing.targetTabId)) verifyFailedSet.add(existing.targetTabId);
            const remainingTabs = existing.action === 'ping'
                ? (await platformTabs(p)).filter(t => !verifyFailedSet.has(t.id))
                : [];
            if (remainingTabs.length === 0) {
                await logEvent(p, { tabId: existing.targetTabId, title: '5h Reset', url: existing.targetTabUrl, code: 'BLOCKED', detail: 'Target tab closed before delivery could be verified.' });
                await completeCycle('blocked', 'Tab closed during verification');
                return { action: existing.action, status: 'blocked' };
            }
            await logEvent(p, { tabId: existing.targetTabId, title: '5h Reset', url: existing.targetTabUrl, code: 'WAITING', detail: `Target tab closed during verification; trying remaining open ${meta.name} tab(s)...` });
        } else {
            const expected = existing.expectedMessage || (existing.action === 'proceed' ? proceedMessage : pingMessage);
            const check = await performTab(tab, expected, 'verify', p);
            const countIncreased = !existing.repeatedSameMessage || !Number.isFinite(existing.beforeUserMessages) || (Number.isFinite(check.userMessageCount) && check.userMessageCount > existing.beforeUserMessages);
            if (check.code === 'DELIVERY_CONFIRMED' && countIncreased) {
                const code = existing.action === 'proceed' ? 'PROCEED_SENT' : 'PING_SENT';
                await logEvent(p, { tabId: tab.id, title: tab.title || meta.name, url: tab.url, code, detail: `Verified "${expected}" in chat.` });
                liveTabsSnapshot = await platformTabs(p);
                await completeCycle(existing.action, `Verified "${expected}"`, existing.action === 'proceed' ? [tab.id] : []);
                return { action: existing.action, sentCount: 1, tabIds: [tab.id] };
            }
            const tries = (existing.tries || 0) + 1;
            if (tries < MAX_VERIFY_RETRIES) {
                await scheduleRetry('verifying', existing.action, tab.id, tries, `Verifying "${expected}"...`, {
                    targetTabUrl: tab.url || existing.targetTabUrl || null,
                    expectedMessage: expected,
                    beforeUserMessages: existing.beforeUserMessages,
                    repeatedSameMessage: existing.repeatedSameMessage,
                    verifyFailedTabIds: [...verifyFailedSet],
                    reloadedTabIds: Array.isArray(existing.reloadedTabIds) ? existing.reloadedTabIds : []
                });
                return { action: existing.action, status: 'verifying', tabId: tab.id };
            }
            verifyFailedSet.add(tab.id);
            const remainingTabs = existing.action === 'ping'
                ? (await platformTabs(p)).filter(t => !verifyFailedSet.has(t.id))
                : [];
            if (remainingTabs.length === 0) {
                await logEvent(p, { tabId: tab.id, title: tab.title || meta.name, url: tab.url, debug: check.debug, code: 'BLOCKED', detail: `Could not verify "${expected}" after ${tries} checks; skipped re-clicking to avoid duplicates.` });
                await completeCycle('blocked', 'Delivery unconfirmed');
                return { action: existing.action, status: 'blocked' };
            }
            await logEvent(p, { tabId: tab.id, title: tab.title || meta.name, url: tab.url, debug: check.debug, code: 'WAITING', detail: `Could not verify "${expected}" on "${tab.title || meta.name}"; trying remaining open ${meta.name} tab(s)...` });
        }
    }

    await savePlatformMonitor(p, current => ({
        ...current,
        cycle: { id: cycleId, status: 'running', manual, action: 'scanning', startedAt: existing?.startedAt || now, tries: existing?.tries || 0, detail: `Checking queued messages and open ${meta.name} tabs...` }
    }));

    // Step 1: Dispatch any queued future messages first (one-by-one per tab, across any window).
    const queueRes = await drainMessageQueue(p, { isResetTrigger: true, manual });
    const handledSet = new Set(queueRes.handledTabIds);

    // Step 2: Scan ALL open tabs for this platform across all browser windows for paused chats.
    const tabs = await platformTabs(p);
    liveTabsSnapshot = tabs;
    const tabsToScan = tabs.filter(tab => !handledSet.has(tab.id));
    const scans = await runWithConcurrency(tabsToScan, SCAN_PARALLELISM, async tab => {
        if (tab.discarded) {
            return { tab, res: { tabId: tab.id, title: tab.title || meta.name, url: tab.url, code: 'DISCARDED', discarded: true } };
        }
        const res = await withTimeout(
            performTab(tab, '', 'rate_limit_check', p),
            TAB_TIMEOUT_MS,
            () => ({ tabId: tab.id, title: tab.title || meta.name, url: tab.url, code: 'TIMEOUT', detail: 'Scan timed out' })
        );
        return { tab, res };
    });

    const latestState = await readAllState();
    const latestMon = latestState.platformMonitors[p];
    const recordedMap = reconcileRateLimitedTabs(latestMon.rateLimitedTabs, tabs, p);
    const pingByUrl = !tabs.some(t => t.id === latestMon.pingTabId) && latestMon.pingTabUrl && isChatPlatformUrl(latestMon.pingTabUrl, p)
        ? tabs.find(t => normalizeTabUrlKey(t.url) === normalizeTabUrlKey(latestMon.pingTabUrl))
        : null;
    const pingTabId = Number.isInteger(latestMon.pingTabId) && tabs.some(t => t.id === latestMon.pingTabId)
        ? latestMon.pingTabId
        : (pingByUrl ? pingByUrl.id : null);

    const pausedCandidates = [];
    for (const { tab, res } of scans) {
        const rec = recordedMap[String(tab.id)];
        if (res.code === 'RATE_LIMITED') {
            const parsed = parseRateLimitResetAt(res.bannerText || res.detail || '', now);
            if (parsed && (!bestScannedResetAt || parsed < bestScannedResetAt)) bestScannedResetAt = parsed;
            scannedRlEntries.push({
                tabId: tab.id,
                title: tab.title || meta.name,
                url: tab.url,
                detectedAt: rec?.detectedAt || now,
                bannerText: String(res.bannerText || res.detail || '').slice(0, 240),
                userMessageCount: Number.isFinite(res.userMessageCount) ? res.userMessageCount : null,
                resetAtHint: parsed
            });
            pausedCandidates.push({ tab, liveBanner: true, detectedAt: rec?.detectedAt || now });
        } else if (rec && res.code !== 'BUSY') {
            const userContinued = Number.isFinite(res.userMessageCount) && Number.isFinite(rec.userMessageCount) && res.userMessageCount > rec.userMessageCount;
            if (!userContinued) pausedCandidates.push({ tab, liveBanner: false, detectedAt: rec.detectedAt || now });
        }
    }
    pausedCandidates.sort((a, b) =>
        (a.liveBanner === b.liveBanner ? 0 : a.liveBanner ? -1 : 1) ||
        ((a.tab.id === pingTabId ? 1 : 0) - (b.tab.id === pingTabId ? 1 : 0)) ||
        (a.detectedAt - b.detectedAt)
    );

    const proceedSentIds = [];
    let unconfirmedProceed = null;
    let firstProceedRetry = null;

    for (const { tab } of pausedCandidates) {
        const res = await performTab(tab, proceedMessage, 'proceed', p);
        if (res.code === 'SENT') {
            proceedSentIds.push(tab.id);
            await logEvent(p, { tabId: tab.id, title: tab.title || meta.name, url: tab.url, code: 'PROCEED_SENT', detail: `Sent "${proceedMessage}" to resume paused chat.` });
        } else if (res.sendClicked || res.code === 'SEND_NOT_ACCEPTED') {
            if (!unconfirmedProceed) unconfirmedProceed = { tab, res };
        } else if (!firstProceedRetry) {
            firstProceedRetry = { tab, res };
        }
    }

    const totalSent = queueRes.sentCount + proceedSentIds.length;
    if (totalSent > 0) {
        const action = queueRes.sentCount > 0 ? 'queued' : 'proceed';
        const summary = queueRes.sentCount > 0 && proceedSentIds.length > 0
            ? `Sent ${queueRes.sentCount} queued + ${proceedSentIds.length} proceed`
            : queueRes.sentCount > 0
                ? `Sent ${queueRes.sentCount} queued message(s)${queueRes.remainingCount ? ` (${queueRes.remainingCount} more waiting)` : ''}`
                : `Sent "${proceedMessage}" to ${proceedSentIds.length} paused tab(s)`;
        await completeCycle(action, summary, proceedSentIds);
        return { action, sentCount: totalSent, queueSent: queueRes.sentCount, proceedSent: proceedSentIds.length, remainingQueue: queueRes.remainingCount, tabIds: [...queueRes.handledTabIds, ...proceedSentIds] };
    }

    if (queueRes.hasQueue && (queueRes.needsResetRetry || queueRes.verifying || queueRes.waitingBusy || (queueRes.remainingCount > 0 && !queueRes.hitNewRateLimit))) {
        const tries = (existing?.action === 'queued' ? (existing.tries || 0) : 0) + 1;
        await scheduleRetry('retrying', 'queued', null, tries, queueRes.verifying ? 'Verifying queued message...' : queueRes.waitingBusy ? 'Waiting for tab to finish generating...' : 'Retrying queued message in 30s...');
        return { action: 'queued', status: 'retrying', remainingQueue: queueRes.remainingCount };
    }

    if (unconfirmedProceed) {
        const tries = (existing?.action === 'proceed' ? (existing.tries || 0) : 0) + 1;
        await scheduleRetry('verifying', 'proceed', unconfirmedProceed.tab.id, tries, `Verifying "${proceedMessage}"...`, {
            targetTabUrl: unconfirmedProceed.tab.url || null,
            expectedMessage: proceedMessage,
            beforeUserMessages: unconfirmedProceed.res.beforeUserMessages,
            repeatedSameMessage: unconfirmedProceed.res.repeatedSameMessage
        });
        await logEvent(p, { tabId: unconfirmedProceed.tab.id, title: unconfirmedProceed.tab.title || meta.name, url: unconfirmedProceed.tab.url, debug: unconfirmedProceed.res.debug, code: 'WAITING', detail: `Clicked Send for "${proceedMessage}"; verifying delivery in 30s.` });
        return { action: 'proceed', status: 'verifying', tabId: unconfirmedProceed.tab.id };
    }
    if (firstProceedRetry) {
        const { tab, res } = firstProceedRetry;
        if (res.code === 'RATE_LIMITED') {
            const parsed = parseRateLimitResetAt(res.bannerText || res.detail || '', now);
            if (parsed && (!bestScannedResetAt || parsed < bestScannedResetAt)) bestScannedResetAt = parsed;
        }
        const retryable = ['RATE_LIMITED', 'DISABLED', 'NO_COMPOSER', 'SEND_NOT_FOUND', 'WRITE_FAILED', 'WRITE_MISMATCH', 'MODAL', 'BUSY', 'ERROR'];
        const tries = (existing?.action === 'proceed' ? (existing.tries || 0) : 0) + 1;
        if (retryable.includes(res.code) && tries < MAX_RETRIES) {
            let reloadedOnce = existing?.action === 'proceed' && !!existing?.reloadedOnce;
            if (['RATE_LIMITED', 'DISABLED'].includes(res.code) && tries === 2 && !reloadedOnce && isConversationUrl(tab.url, p) && typeof chrome.tabs.reload === 'function') {
                try {
                    await chrome.tabs.reload(tab.id);
                    reloadedOnce = true;
                    await logEvent(p, { tabId: tab.id, title: tab.title || meta.name, url: tab.url, code: 'RELOADED', detail: 'Reloaded paused tab once to clear stale rate-limit lock.' });
                } catch { /* continue retry */ }
            }
            await scheduleRetry('retrying', 'proceed', tab.id, tries, `${res.code}: retrying "${proceedMessage}" in 30s`, { reloadedOnce, targetTabUrl: tab.url || null });
            await logEvent(p, { tabId: tab.id, title: tab.title || meta.name, url: tab.url, debug: res.debug, code: 'WAITING', detail: `Paused tab still locked (${res.code}, try ${tries}/${MAX_RETRIES}); retrying "${proceedMessage}" in 30s.` });
            return { action: 'proceed', status: 'retrying', tabId: tab.id, code: res.code };
        }
        await logEvent(p, { tabId: tab.id, title: tab.title || meta.name, url: tab.url, debug: res.debug, code: 'BLOCKED', detail: `Failed to send "${proceedMessage}" after ${tries} tries (${res.code}): ${res.detail}` });
        await completeCycle('blocked', `Failed: ${res.code}`);
        return { action: 'proceed', status: 'blocked', code: res.code };
    }

    // Step 3: No queued messages and no paused chats waiting -> try open chat tabs in priority order
    // until "hi" succeeds or until no other open chat tabs remain in the list (never open a new tab).
    const reloadedSet = new Set(
        continuingCycle && existing?.action === 'ping' && Array.isArray(existing.reloadedTabIds)
            ? existing.reloadedTabIds
            : []
    );
    const prevFailedSet = new Set(
        continuingCycle && existing?.action === 'ping' && Array.isArray(existing.lastFailedTabIds)
            ? existing.lastFailedTabIds
            : []
    );

    const orderedPingTabs = [];
    const seenCandidateIds = new Set();
    const addPingCandidate = tab => {
        if (!tab || seenCandidateIds.has(tab.id) || verifyFailedSet.has(tab.id)) return;
        seenCandidateIds.add(tab.id);
        orderedPingTabs.push(tab);
    };

    // 1. Dedicated ping tab first (unless it already failed even after a reload while other tabs exist)
    if (Number.isInteger(pingTabId) || latestMon.pingTabUrl) {
        const directPing = Number.isInteger(pingTabId) && !verifyFailedSet.has(pingTabId) ? pingTabId : null;
        const pinned = await resolveLiveTab(p, directPing, latestMon.pingTabUrl, verifyFailedSet);
        if (pinned && !handledSet.has(pinned.id) && !(reloadedSet.has(pinned.id) && prevFailedSet.has(pinned.id))) {
            addPingCandidate(pinned);
        }
    }
    // 2. Awake tabs with a healthy, enabled composer
    for (const { tab, res } of scans) {
        if (!tab.discarded && res.code === 'NOT_RATE_LIMITED' && res.hasComposer !== false && !res.composerDisabled) addPingCandidate(tab);
    }
    // 3. Sleeping / discarded chat tabs (performTab wakes them automatically)
    for (const { tab, res } of scans) {
        if ((tab.discarded || tab.frozen || res.code === 'DISCARDED') && isChatPlatformUrl(tab.url, p)) addPingCandidate(tab);
    }
    // 4. Awake NOT_RATE_LIMITED tabs (composer temporarily disabled or still hydrating)
    for (const { tab, res } of scans) {
        if (!tab.discarded && res.code === 'NOT_RATE_LIMITED' && res.hasComposer !== false) addPingCandidate(tab);
    }
    for (const { tab, res } of scans) {
        if (!tab.discarded && res.code === 'NOT_RATE_LIMITED') addPingCandidate(tab);
    }
    // 5. Remaining scanned tabs (e.g. BUSY / TIMEOUT / ERROR during scan, tried in case they finished)
    for (const { tab } of scans) {
        addPingCandidate(tab);
    }
    // 6. Any remaining open chat tabs (including deferred pinned tab or queue-handled tabs if queue sent 0)
    for (const tab of tabs) {
        addPingCandidate(tab);
    }

    if (!orderedPingTabs.length) {
        const nonChatTabs = (await platformTabs(p, { includeNonChat: true })).filter(t => isNonChatPlatformUrl(t.url, p));
        const skippedUrls = nonChatTabs.slice(0, 2).map(t => {
            try { const u = new URL(t.url); return `${u.hostname}${u.pathname}`; } catch { return t.url; }
        }).filter(Boolean);
        const skippedHint = skippedUrls.length
            ? ` (skipped non-chat page${nonChatTabs.length > 1 ? 's' : ''}: ${skippedUrls.join(', ')})`
            : '';
        await logEvent(p, {
            code: 'BLOCKED',
            title: '5h Reset',
            detail: `No open ${meta.name} chat tab found to send "${pingMessage}"${skippedHint}. Keep an existing ${meta.name} chat tab open.`
        });
        await completeCycle('blocked', `No open ${meta.name} chat tab for ping`);
        return { action: 'ping', status: 'blocked', code: 'NO_OPEN_TAB' };
    }

    const failedAttempts = [];
    for (const candidate of orderedPingTabs) {
        const pingRes = await performTab(candidate, pingMessage, 'ping', p);
        if (pingRes.code === 'SENT') {
            const fallbackSummary = failedAttempts.length
                ? ` (after trying ${failedAttempts.length} other tab${failedAttempts.length === 1 ? '' : 's'}: ${failedAttempts.slice(0, 3).map(a => `${String(a.tab.title || meta.name).slice(0, 18)}:${a.res.code}`).join(', ')})`
                : '';
            await logEvent(p, {
                tabId: candidate.id,
                title: candidate.title || `${meta.name} Ping`,
                url: candidate.url,
                code: 'PING_SENT',
                detail: `No paused chats — sent "${pingMessage}" to start the next 5-hour window${fallbackSummary}.`
            });
            await completeCycle('ping', `Sent "${pingMessage}"`, [], { targetTabId: candidate.id });
            return { action: 'ping', sentCount: 1, tabIds: [candidate.id], triedCount: failedAttempts.length + 1 };
        }
        if (pingRes.sendClicked || pingRes.code === 'SEND_NOT_ACCEPTED') {
            const tries = (existing?.action === 'ping' && existing?.status !== 'verifying' ? (existing.tries || 0) : 0) + 1;
            await scheduleRetry('verifying', 'ping', candidate.id, tries, `Verifying "${pingMessage}"...`, {
                targetTabUrl: candidate.url || null,
                expectedMessage: pingMessage,
                beforeUserMessages: pingRes.beforeUserMessages,
                repeatedSameMessage: pingRes.repeatedSameMessage,
                verifyFailedTabIds: [...verifyFailedSet],
                reloadedTabIds: [...reloadedSet]
            });
            await logEvent(p, {
                tabId: candidate.id,
                title: candidate.title || `${meta.name} Ping`,
                url: candidate.url,
                debug: pingRes.debug,
                code: 'WAITING',
                detail: `Clicked Send for "${pingMessage}"; verifying delivery in 30s.`
            });
            return { action: 'ping', status: 'verifying', tabId: candidate.id };
        }
        if (pingRes.code === 'RATE_LIMITED') {
            const parsed = parseRateLimitResetAt(pingRes.bannerText || pingRes.detail || '', now);
            if (parsed && (!bestScannedResetAt || parsed < bestScannedResetAt)) bestScannedResetAt = parsed;
        }
        failedAttempts.push({ tab: candidate, res: pingRes });
    }

    // Every open chat tab in the list was tried and none succeeded on this pass.
    const retryableCodes = ['NO_COMPOSER', 'DISABLED', 'SEND_NOT_FOUND', 'WRITE_FAILED', 'WRITE_MISMATCH', 'MODAL', 'BUSY', 'ERROR', 'RATE_LIMITED'];
    const retryableAttempts = failedAttempts.filter(a => retryableCodes.includes(a.res.code));
    const tries = (existing?.action === 'ping' && existing?.status === 'retrying' ? (existing.tries || 0) : 0) + 1;
    const allExhaustedNoComposer = retryableAttempts.length > 0 && retryableAttempts.every(a => a.res.code === 'NO_COMPOSER' && reloadedSet.has(a.tab.id));
    const triedSummary = failedAttempts.slice(0, 4).map(a => `${String(a.tab.title || meta.name).slice(0, 20)}:${a.res.code}`).join(', ');
    const primaryFailure = failedAttempts[0];
    const combinedDebug = failedAttempts.slice(0, 3).map(a => a.res.debug).filter(Boolean).join(' || ') || undefined;

    if (retryableAttempts.length > 0 && tries < MAX_RETRIES && !allExhaustedNoComposer) {
        if (tries >= 2 && typeof chrome.tabs.reload === 'function') {
            const toReload = retryableAttempts
                .filter(a => ['NO_COMPOSER', 'DISABLED', 'RATE_LIMITED'].includes(a.res.code) && !reloadedSet.has(a.tab.id))
                .slice(0, 2);
            for (const { tab } of toReload) {
                try {
                    await chrome.tabs.reload(tab.id);
                    reloadedSet.add(tab.id);
                    await logEvent(p, { tabId: tab.id, title: tab.title || `${meta.name} Ping`, url: tab.url, code: 'RELOADED', detail: `Reloaded tab once to recover composer before retry.` });
                } catch { /* continue retry */ }
            }
        }
        await scheduleRetry('retrying', 'ping', primaryFailure.tab.id, tries, `Tried ${failedAttempts.length} tab(s) (${triedSummary}); retrying in 30s`, {
            targetTabUrl: primaryFailure.tab.url || null,
            reloadedTabIds: [...reloadedSet],
            lastFailedTabIds: failedAttempts.map(a => a.tab.id),
            verifyFailedTabIds: [...verifyFailedSet]
        });
        await logEvent(p, {
            tabId: primaryFailure.tab.id,
            title: failedAttempts.length === 1 ? (primaryFailure.tab.title || `${meta.name} Ping`) : `${meta.name} (${failedAttempts.length} tabs tried)`,
            url: primaryFailure.tab.url,
            debug: combinedDebug,
            code: 'WAITING',
            detail: failedAttempts.length === 1
                ? `Ping tab not ready (${primaryFailure.res.code}, try ${tries}/${MAX_RETRIES}); retrying in 30s.`
                : `Tried all ${failedAttempts.length} open ${meta.name} tabs (${triedSummary}), try ${tries}/${MAX_RETRIES}; retrying in 30s.`
        });
        return { action: 'ping', status: 'retrying', tabId: primaryFailure.tab.id, code: primaryFailure.res.code, triedCount: failedAttempts.length };
    }

    console.warn(`[AI 5h Window:${p}] Ping failed across ${failedAttempts.length} tab(s):`, triedSummary, combinedDebug || '');
    await logEvent(p, {
        tabId: primaryFailure.tab.id,
        title: failedAttempts.length === 1 ? (primaryFailure.tab.title || `${meta.name} Ping`) : `${meta.name} (${failedAttempts.length} tabs tried)`,
        url: primaryFailure.tab.url,
        debug: combinedDebug,
        code: 'BLOCKED',
        detail: failedAttempts.length === 1
            ? `Failed to send "${pingMessage}" (${primaryFailure.res.code}): ${primaryFailure.res.detail}`
            : `Failed to send "${pingMessage}" after trying all ${failedAttempts.length} open ${meta.name} tabs (${triedSummary}): ${primaryFailure.res.detail}`
    });
    await completeCycle('blocked', `Failed: ${primaryFailure.res.code}`);
    return { action: 'ping', status: 'blocked', code: primaryFailure.res.code, triedCount: failedAttempts.length };
}

async function runNow(platformId) {
    const p = normalizePlatform(platformId);
    if (busyPlatforms.has(p)) throw new Error(`A check is already running for ${getPlatform(p).name}.`);
    busyPlatforms.add(p);
    try {
        return await runResetCheck(p, { manual: true, continuingCycle: false });
    } finally { busyPlatforms.delete(p); }
}

async function tick(platformId) {
    const p = normalizePlatform(platformId);
    if (busyPlatforms.has(p)) return;
    busyPlatforms.add(p);
    try {
        const now = Date.now();
        const state = await readAllState();
        const monitor = state.platformMonitors[p];
        const cyclePending = ['retrying', 'verifying'].includes(monitor?.cycle?.status);
        const activeRetry = cyclePending && isCycleActive(monitor.cycle, now);
        if (cyclePending && !activeRetry && !monitor?.running) {
            await savePlatformMonitor(p, current => ({ ...current, cycle: null }));
            await cleanupPlatformAlarmIfIdle(p);
        }
        const manualPending = !!monitor?.cycle?.manual && activeRetry;
        const draining = !!monitor?.queueDraining;
        if (!(monitor?.running || manualPending || draining)) return;

        if (!monitor.running && manualPending) {
            if (now >= (monitor.cycle.retryAt || 0)) {
                await runResetCheck(p, { manual: true, continuingCycle: true });
            }
            return;
        }

        if (isWindowResetDue(monitor, now)) {
            await runResetCheck(p, { manual: false, continuingCycle: activeRetry });
            return;
        }

        if (draining) {
            await drainMessageQueue(p, { isResetTrigger: false, manual: !monitor.running });
            return;
        }

        if (monitor.running && now - (monitor.lastScanAt || 0) >= PASSIVE_SCAN_MS) {
            await scanRateLimits(p, { logSummary: false, updateScanAt: true });
        }
    } catch (error) {
        console.warn(`[AI 5h Window:${p}] Tick:`, error);
        await logEvent(p, { code: 'ERROR', title: 'Scheduler', detail: error?.message || 'Unexpected scheduler error' }).catch(console.warn);
    } finally {
        busyPlatforms.delete(p);
    }
}

// Self-contained content-script function injected into ChatGPT, Claude (including Claude Code web), or Gemini (including Antigravity) tabs.
function actOnPlatformTab(message, mode = 'rate_limit_check', platform = 'chatgpt') {
    return (async () => {
        const reply = (code, detail = '', extra = {}) => ({ code, detail, ...extra });
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        const visible = el => {
            if (!el || el.hidden || !el.getClientRects?.().length) return false;
            const style = getComputedStyle(el);
            if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false;
            const rect = el.getBoundingClientRect?.();
            if (rect && rect.width === 0 && rect.height === 0) return false;
            return true;
        };
        const norm = text => String(text || '').replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
        const sameText = (a, b) => norm(a).replace(/\n{2,}/g, '\n') === norm(b).replace(/\n{2,}/g, '\n');
        const label = el => norm(`${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('title') || ''} ${el.innerText || el.textContent || ''}`).replace(/\s+/g, ' ');
        const buttonLabels = el => [
            el?.getAttribute?.('aria-label'),
            el?.getAttribute?.('title'),
            el?.innerText || el?.textContent
        ].map(v => norm(v).replace(/\s+/g, ' ')).filter(Boolean);
        const parentOf = el => el?.parentElement || el?.parent || el?.getRootNode?.()?.host || null;

        let cachedDocRoots = null;
        let cachedDocRootsAt = 0;
        let lastFrameStats = { shadows: 0, iframes: 0, xOriginIframes: 0 };
        const getSearchRoots = root => {
            const now = Date.now();
            if (root === document && cachedDocRoots && now - cachedDocRootsAt < 300) return cachedDocRoots;
            const roots = [];
            const queue = [root];
            const seen = new Set();
            let shadows = 0, iframes = 0, xOriginIframes = 0;
            while (queue.length) {
                const cur = queue.shift();
                if (!cur || seen.has(cur)) continue;
                seen.add(cur);
                roots.push(cur);
                if (cur.querySelectorAll) {
                    for (const el of cur.querySelectorAll('*')) {
                        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
                            shadows++;
                            queue.push(el.shadowRoot);
                        }
                        if (el.tagName === 'IFRAME') {
                            iframes++;
                            try {
                                if (el.contentDocument && !seen.has(el.contentDocument)) queue.push(el.contentDocument);
                            } catch {
                                xOriginIframes++;
                            }
                        }
                    }
                }
            }
            if (root === document) {
                cachedDocRoots = roots;
                cachedDocRootsAt = now;
                lastFrameStats = { shadows, iframes, xOriginIframes };
            }
            return roots;
        };
        const queryAllDeep = (root, selector) => {
            const out = [];
            const seen = new Set();
            for (const r of getSearchRoots(root)) {
                if (!r?.querySelectorAll) continue;
                try {
                    for (const el of r.querySelectorAll(selector)) {
                        if (!seen.has(el)) { seen.add(el); out.push(el); }
                    }
                } catch { /* ignore unsupported selector */ }
            }
            return out;
        };
        const hasAncestorMatching = (el, selector) => {
            let cur = el;
            while (cur) {
                if (cur.matches?.(selector)) return true;
                if (cur.closest?.(selector)) return true;
                cur = cur.getRootNode?.()?.host || null;
            }
            return false;
        };

        const ADAPTERS = {
            chatgpt: {
                inputSelectors: [
                    '#prompt-textarea[contenteditable="true"]', '#prompt-textarea[contenteditable="plaintext-only"]',
                    '#prompt-textarea[role="textbox"]',
                    '[data-testid="prompt-textarea"][contenteditable="true"]',
                    'form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"]',
                    'form[data-chatgpt-composer] .ProseMirror[contenteditable="true"]',
                    'form [data-composer-input] [contenteditable="true"]',
                    '[data-composer-markdown][contenteditable="true"]',
                    'form [role="textbox"][contenteditable="true"]',
                    'form [contenteditable="true"][data-placeholder]',
                    'form [contenteditable="plaintext-only"]',
                    'form textarea', 'textarea[data-testid="prompt-textarea"]',
                    'main [role="textbox"][contenteditable="true"]',
                    'main textarea[placeholder]', '#prompt-textarea', '[data-testid="prompt-textarea"]',
                    'form [contenteditable="true"][role="textbox"]', 'form [contenteditable="true"].ProseMirror',
                    '[contenteditable="plaintext-only"]'
                ],
                sendSelectors: [
                    'button[data-testid="send-button"]', 'button[data-testid="composer-submit-button"]',
                    'button[data-test-id="send-button"]', '#composer-submit-button',
                    'button[aria-label="Send prompt"]', 'button[aria-label="Send message"]',
                    'button[aria-label="Send"]', 'button[aria-label="שלח"]',
                    'button[aria-label="שליחת הודעה"]', 'button[type="submit"]'
                ],
                stopSelectors: [
                    'button[data-testid="stop-button"]', 'button[data-test-id="stop-button"]',
                    '[data-is-streaming="true"]', '.result-streaming'
                ],
                userMessageSelectors: '[data-message-author-role="user"]',
                assistantMessageSelectors: '[data-message-author-role="assistant"]',
                messageContainerSelector: '[data-message-author-role], [data-testid="conversation-turn"], [data-testid^="conversation-turn-"]'
            },
            claude: {
                inputSelectors: [
                    '[data-testid="chat-input"][contenteditable="true"]',
                    '[data-testid="chat-input"] .ProseMirror[contenteditable="true"]',
                    'div.ProseMirror[contenteditable="true"]',
                    'fieldset [contenteditable="true"][role="textbox"]',
                    'fieldset [contenteditable="true"]',
                    'form [contenteditable="true"][role="textbox"]',
                    '[contenteditable="true"][aria-label*="Claude" i]',
                    '[contenteditable="true"][data-placeholder]',
                    'fieldset textarea', 'form textarea', 'main textarea',
                    '[role="textbox"][contenteditable="true"]'
                ],
                sendSelectors: [
                    'button[aria-label="Send Message"]', 'button[aria-label="Send message"]',
                    'button[data-testid="send-button"]', 'button[aria-label="Send"]',
                    'button[aria-label^="Send " i]', 'button[type="submit"]'
                ],
                stopSelectors: [
                    'button[aria-label="Stop Response"]', 'button[aria-label="Stop response"]',
                    'button[aria-label="Stop generating"]', 'button[data-testid="stop-button"]',
                    '[data-is-streaming="true"]'
                ],
                userMessageSelectors: '[data-testid="user-message"], [data-message-author-role="user"], .font-user-message',
                assistantMessageSelectors: '[data-testid="assistant-message"], [data-message-author-role="assistant"], .font-claude-message, .font-claude-response',
                messageContainerSelector: '[data-testid="user-message"], [data-testid="assistant-message"], [data-message-author-role], .font-user-message, .font-claude-message, .font-claude-response'
            },
            gemini: {
                inputSelectors: [
                    'rich-textarea .ql-editor[contenteditable="true"]',
                    '.ql-editor[contenteditable="true"][role="textbox"]',
                    '.ql-editor[contenteditable="true"]',
                    '[aria-label*="Enter a prompt" i][contenteditable="true"]',
                    '[aria-label*="Ask Gemini" i][contenteditable="true"]',
                    '[aria-label*="Ask anything" i]',
                    'input-area-v2 [contenteditable="true"]',
                    '[data-lexical-editor="true"]',
                    '.ProseMirror[contenteditable="true"]',
                    'form textarea',
                    'main textarea',
                    'textarea[placeholder]',
                    'textarea',
                    'main [role="textbox"][contenteditable="true"]',
                    '[role="textbox"][contenteditable="true"]',
                    '[role="textbox"][contenteditable="plaintext-only"]',
                    '[contenteditable="plaintext-only"]',
                    '[contenteditable="true"][data-placeholder]',
                    '[contenteditable="true"]'
                ],
                sendSelectors: [
                    'button.send-button',
                    'button[data-testid="send-button"]',
                    'button[data-testid="submit-button"]',
                    'button[aria-label="Send message"]',
                    'button[aria-label="Send prompt"]',
                    'button[aria-label="Send"]',
                    'button[aria-label="Submit"]',
                    'button[aria-label="Submit prompt"]',
                    'button[aria-label="Submit message"]',
                    'button[title="Send"]',
                    'button[title="Send message"]',
                    '.send-button-container button',
                    'button[type="submit"]'
                ],
                stopSelectors: [
                    'button.stop-button', 'button[aria-label="Stop response"]',
                    'button[aria-label="Stop generating"]', 'button[aria-label="Stop agent"]',
                    'button[aria-label="Stop"]', 'button[data-testid="stop-button"]',
                    'mat-icon[fonticon="stop"]', '[data-is-streaming="true"]'
                ],
                userMessageSelectors: 'user-query, .user-query-container, [data-message-author-role="user"], [data-testid="user-message"], [data-role="user"], [data-author="user"], .query-text',
                assistantMessageSelectors: 'model-response, response-container, [data-message-author-role="assistant"], [data-testid="assistant-message"], [data-role="assistant"], [data-author="assistant"], .model-response-text',
                messageContainerSelector: 'user-query, model-response, response-container, [data-message-author-role], [data-testid="user-message"], [data-testid="assistant-message"], [data-role="user"], [data-role="assistant"]'
            }
        };

        const adapter = ADAPTERS[platform] || ADAPTERS.chatgpt;
        const noMessageContainer = el => !hasAncestorMatching(el, adapter.messageContainerSelector);
        const findVisible = selectors => {
            for (const selector of selectors) {
                const candidate = queryAllDeep(document, selector).find(visible);
                if (candidate) return candidate;
            }
            return null;
        };

        const isSearchOrFilter = el => {
            const role = (el.getAttribute?.('role') || '').toLowerCase();
            const type = (el.getAttribute?.('type') || '').toLowerCase();
            if (role === 'searchbox' || type === 'search') return true;
            const hint = norm(`${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('placeholder') || ''} ${el.getAttribute?.('data-placeholder') || ''} ${el.getAttribute?.('name') || ''}`);
            if (!hint) return false;
            if (/\b(?:ask|prompt|message|chat|reply|follow[- ]?up|type here)\b/i.test(hint)) return false;
            return /^(?:search|filter|find)\b/i.test(hint);
        };
        const NON_TEXT_INPUT_RE = /^(?:hidden|checkbox|radio|file|submit|button|reset|image|range|color|date|time|datetime-local|month|week)$/i;
        const isEditable = el => {
            const tag = (el.tagName || '').toUpperCase();
            if (tag === 'TEXTAREA') return true;
            if (tag === 'INPUT') return !NON_TEXT_INPUT_RE.test(el.type || el.getAttribute?.('type') || '');
            const ce = el.getAttribute?.('contenteditable');
            return ce === '' || ce === 'true' || ce === 'plaintext-only' || el.isContentEditable === true;
        };
        const GENERIC_INPUT_SELECTORS = new Set([
            'textarea', 'textarea[placeholder]', '[contenteditable="true"]',
            '[contenteditable="plaintext-only"]', '[role="textbox"][contenteditable="true"]',
            '[role="textbox"][contenteditable="plaintext-only"]'
        ]);
        const findComposer = () => {
            for (const selector of adapter.inputSelectors) {
                const isGeneric = GENERIC_INPUT_SELECTORS.has(selector);
                const candidates = queryAllDeep(document, selector).filter(el =>
                    visible(el) && isEditable(el) && (!isGeneric || !isSearchOrFilter(el)) && noMessageContainer(el) && !hasAncestorMatching(el, '[aria-hidden="true"]')
                );
                if (!candidates.length) continue;
                if (candidates.length > 1 && isGeneric) {
                    candidates.sort((a, b) => (b.getBoundingClientRect?.().top || 0) - (a.getBoundingClientRect?.().top || 0));
                }
                return candidates[0];
            }
            return null;
        };

        const describeEl = el => {
            if (!el) return 'null';
            const tag = (el.tagName || '?').toLowerCase();
            const id = el.getAttribute?.('id') ? `#${el.getAttribute('id')}` : '';
            const tid = el.getAttribute?.('data-testid') ? `[testid="${el.getAttribute('data-testid')}"]` : '';
            const aria = el.getAttribute?.('aria-label') ? `[aria="${String(el.getAttribute('aria-label')).slice(0, 28)}"]` : '';
            const ph = el.getAttribute?.('placeholder') || el.getAttribute?.('data-placeholder') || '';
            const phPart = ph ? `[ph="${String(ph).slice(0, 28)}"]` : '';
            return `${tag}${id}${tid}${aria}${phPart}`;
        };
        const buildDebugInfo = (reason, extra = {}) => {
            getSearchRoots(document);
            const urlShort = `${location.hostname || ''}${location.pathname || ''}`.slice(0, 65);
            const ready = typeof document.readyState === 'string' ? document.readyState : '?';
            const vis = typeof document.visibilityState === 'string' ? document.visibilityState : '?';
            const title = norm(document.title || '').slice(0, 36);
            const parts = [
                `url=${urlShort}`,
                `ready=${ready}`,
                `vis=${vis}`,
                `frames=${lastFrameStats.iframes}${lastFrameStats.xOriginIframes ? `(${lastFrameStats.xOriginIframes}x-origin)` : ''}`,
                `shadows=${lastFrameStats.shadows}`
            ];
            if (title) parts.push(`title="${title}"`);
            if (reason === 'NO_COMPOSER' || reason === 'DISABLED' || reason === 'MODAL') {
                const rawEditables = queryAllDeep(document, 'textarea, [contenteditable], [role="textbox"]');
                const samples = rawEditables.slice(0, 3).map(el => {
                    const why = [];
                    if (!visible(el)) why.push('hidden');
                    if (!isEditable(el)) why.push('non-edit');
                    if (isSearchOrFilter(el)) why.push('search');
                    if (!noMessageContainer(el)) why.push('in-msg');
                    if (hasAncestorMatching(el, '[aria-hidden="true"]')) why.push('aria-hidden');
                    if (el.matches?.(':disabled') || el.getAttribute?.('aria-disabled') === 'true') why.push('disabled');
                    return `${describeEl(el)}(${why.join(',') || 'ok'})`;
                });
                parts.push(`editables=${rawEditables.length}${samples.length ? `[${samples.join('; ')}]` : ''}`);
            }
            if (extra.buttonsDebug) parts.push(`btns=${extra.buttonsDebug}`);
            if (extra.draftPreview !== undefined) parts.push(`draft="${String(extra.draftPreview).slice(0, 30)}"`);
            return parts.join(' · ');
        };

        const STOP_BTN_RE = /^(?:stop(?: generating| streaming| response| creating| agent)?|stop response generation|עצור(?: יצירה| תשובה| תגובה)?|הפסק(?: יצירה| תשובה)?)$/i;
        const isGenerating = () => {
            if (findVisible(adapter.stopSelectors)) return true;
            return queryAllDeep(document, 'button').some(btn => visible(btn) && buttonLabels(btn).some(t => STOP_BTN_RE.test(t)));
        };

        const detectRateLimitBanner = () => {
            const patterns = [
                /you(?:'ve|\s+have)?\s+reached\s+(?:your|our|the)\s+[^.\n]{0,70}(?:limit|quota|cap)/i,
                /you(?:'ve|\s+have)?\s+hit\s+(?:your|our|the)\s+[^.\n]{0,60}(?:limit|quota|cap)/i,
                /5[- ]?h(?:our)?\s+(?:limit|quota|cap)\s+(?:reached|exceeded|exhausted|hit)/i,
                /reached\s+(?:your|our|the)\s+(?:maximum|current|usage|message|rate|session|plan|plus|pro|free|gpt|o1|o3|o4|claude|gemini|model)[-\w.\s]{0,35}(?:limit|quota|cap)/i,
                /(?:limit|quota|cap)\s+(?:will\s+)?(?:resets?|refresh(?:es)?)\s+(?:after|at|in|today|tomorrow|\d)/i,
                /(?:resets?|refresh(?:es)?)\s+(?:(?:today|tomorrow)[,\s]+)?(?:at\s+|after\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i,
                /(?:resets?|refresh(?:es)?)\s+(?:(?:today|tomorrow)[,\s]+)?(?:at|after)\s+\d{1,2}:\d{2}\b/i,
                /(?:resets?|refresh(?:es)?)\s+in\s+\d+\s*(?:hours?|hrs?|h|minutes?|mins?|m)\b/i,
                /responses\s+will\s+use\s+[^.\n]{0,50}until\s+your\s+(?:limit|quota|cap)\s+resets/i,
                /too\s+many\s+(?:requests|messages)\b/i,
                /out\s+of\s+(?:free\s+|plus\s+|pro\s+)?(?:messages|requests|prompts|credits|usage)\b/i,
                /\b(?:no|0)\s+(?:free\s+|plus\s+|pro\s+)?(?:messages|requests|prompts)\s+(?:remaining|left)\b/i,
                /maximum\s+number\s+of\s+(?:messages|requests|prompts)\b/i,
                /(?:hourly|daily|weekly|usage|rate|message|session|quota|plan)\s+(?:cap|limit)\s+(?:reached|exceeded|exhausted|hit)|quota\s+(?:reached|exceeded|exhausted)/i,
                /resource\s+has\s+been\s+exhausted|resource[-_ ]exhausted\b/i,
                /try\s+again\s+(?:after|at|in)\s+(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2}|\d+\s*(?:hour|hr|minute|min))/i,
                /הגעת\s+למגבלת|מגבלת\s+(?:הודעות|שימוש|קצב|תוכנית)|המגבלה\s+תתאפס|יתאפס\s+(?:בשעה|לאחר|בעוד)|יותר\s+מדי\s+(?:בקשות|הודעות)|נסה\s+שוב\s+(?:בעוד|אחרי|לאחר|בשעה)/i
            ];
            const selectors = [
                '[data-testid*="rate-limit"]', '[data-testid*="usage-limit"]', '[data-testid*="limit-banner"]',
                '[data-testid*="limit-reached"]', '[data-testid*="message-limit"]', '[data-testid*="session-limit"]',
                '[data-testid*="limit"]', '[data-testid*="quota"]', '[role="alert"]', '[role="status"]',
                '[data-testid*="banner"]', '[data-testid*="callout"]', '[data-testid*="toast"]',
                'form [class*="limit"]', 'main [class*="limit"]', 'fieldset [class*="limit"]',
                '[class*="quota"]', '[class*="rate-limit"]', '[class*="banner"]', '[class*="toast"]',
                '#thread-bottom-container > div', '#thread-bottom > div',
                'form > div', 'fieldset > div', 'main aside', 'snack-bar-container', '.mat-mdc-snack-bar-label'
            ];
            const messageBubbleSelector = platform === 'chatgpt' ? '[data-message-author-role]' : adapter.messageContainerSelector;
            const notInBubble = el => !hasAncestorMatching(el, messageBubbleSelector);
            const seen = new Set();
            const isSkippedNode = el => {
                const tag = (el.tagName || '').toUpperCase();
                if (tag === 'NAV' || tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'SVG') return true;
                if (el.getAttribute?.('role') === 'navigation') return true;
                const ce = el.getAttribute?.('contenteditable');
                return ce === '' || ce === 'true' || ce === 'plaintext-only';
            };
            const checkEl = el => {
                if (!el || seen.has(el)) return null;
                seen.add(el);
                if (isSkippedNode(el)) return null;
                if (!visible(el) || !notInBubble(el) || hasAncestorMatching(el, '[aria-hidden="true"], [inert], nav, [role="navigation"]')) return null;
                if (el.querySelector?.(messageBubbleSelector) || el.shadowRoot?.querySelector?.(messageBubbleSelector)) return null;
                const text = norm(el.innerText || el.textContent || '').replace(/\s+/g, ' ');
                const testId = String(el.getAttribute?.('data-testid') || '');
                const explicitTestId = /rate[-_]?limit|usage[-_]?limit|limit[-_]?banner|limit[-_]?reached|message[-_]?limit|session[-_]?limit/i.test(testId);
                if (explicitTestId && text.length <= 600) return { detected: true, text: text.slice(0, 240) || testId };
                if (text.length >= 10 && text.length <= 600 && patterns.some(re => re.test(text))) {
                    return { detected: true, text: text.slice(0, 240) };
                }
                return null;
            };
            for (const selector of selectors) {
                for (const el of queryAllDeep(document, selector)) {
                    const hit = checkEl(el);
                    if (hit) return hit;
                }
            }
            // Walk non-message, non-nav UI inside <main> (including shadow roots) to catch deeply nested Tailwind banners & turn-level error cards
            const walkNonMessage = (node, depth = 0) => {
                if (!node || depth > 24) return null;
                if (isSkippedNode(node)) return null;
                if (node.matches?.(messageBubbleSelector)) return null;
                const hit = checkEl(node);
                if (hit) return hit;
                const kids = node.children || [];
                for (let i = 0; i < kids.length; i++) {
                    const found = walkNonMessage(kids[i], depth + 1);
                    if (found) return found;
                }
                const shadowKids = node.shadowRoot?.children || [];
                for (let i = 0; i < shadowKids.length; i++) {
                    const found = walkNonMessage(shadowKids[i], depth + 1);
                    if (found) return found;
                }
                return null;
            };
            const mainRoot = queryAllDeep(document, 'main')[0] || document.body;
            if (mainRoot) {
                const hit = walkNonMessage(mainRoot, 0);
                if (hit) return hit;
            }
            // Also detect an interrupted response showing a "Continue generating" button so we send "proceed" instead of "hi"
            const CONTINUE_BTN_RE = /^(?:continue generating|continue response|המשך יצירה)$/i;
            const continueBtn = queryAllDeep(mainRoot || document, 'button').find(btn =>
                visible(btn) && notInBubble(btn) && buttonLabels(btn).some(t => CONTINUE_BTN_RE.test(t))
            );
            if (continueBtn) return { detected: true, text: buttonLabels(continueBtn).find(t => CONTINUE_BTN_RE.test(t)) || label(continueBtn) };
            return { detected: false, text: '' };
        };

        const sampleNearComposerBanner = composer => {
            const form = composer?.closest?.('form, fieldset, input-area-v2') || document.querySelector?.('form');
            let cur = form ? parentOf(form) : null;
            const bits = [];
            for (let depth = 0; cur && depth < 3; depth++) {
                if (cur.querySelector?.(adapter.messageContainerSelector)) break;
                for (const child of cur.children || []) {
                    if (child === form || child.contains?.(form) || !visible(child) || !noMessageContainer(child)) continue;
                    const t = norm(child.innerText || child.textContent || '').replace(/\s+/g, ' ');
                    if (t.length >= 12 && t.length <= 240 && !/^(?:chatgpt can make mistakes|claude can make mistakes)/i.test(t) && !bits.includes(t)) {
                        bits.push(t);
                    }
                }
                cur = parentOf(cur);
            }
            return bits.join(' / ').slice(0, 140);
        };

        const getUserNodes = () => queryAllDeep(document, adapter.userMessageSelectors);
        const getAssistantCount = () => queryAllDeep(document, adapter.assistantMessageSelectors).length;

        const stripUserPrefix = s => String(s || '').replace(/^(?:you said:|אתה אמרת:)\s*/i, '').trim();
        const extractUserText = node => {
            if (!node) return '';
            const inner = node.querySelector?.('.whitespace-pre-wrap, [data-message-text], .query-text');
            if (inner) return stripUserPrefix(norm(inner.innerText || inner.textContent || ''));
            const paragraphs = node.querySelectorAll ? [...node.querySelectorAll('p')] : [];
            if (paragraphs.length > 0) {
                const joined = paragraphs.map(p => norm(p.innerText || p.textContent || '')).filter(Boolean).join('\n');
                if (joined) return stripUserPrefix(joined);
            }
            return stripUserPrefix(norm(node.innerText || node.textContent || ''));
        };
        const userMessageMatches = (node, wantedText) => {
            const wanted = norm(wantedText);
            if (!wanted || !node) return false;
            if (sameText(extractUserText(node), wanted)) return true;
            const full = stripUserPrefix(norm(node.innerText || node.textContent || ''));
            if (sameText(full, wanted)) return true;
            const wantedLines = wanted.split('\n').map(l => l.trim()).filter(Boolean);
            const fullLines = full.split('\n').map(l => l.trim()).filter(Boolean);
            if (!wantedLines.length || wantedLines.length > fullLines.length) return false;
            for (let start = 0; start <= fullLines.length - wantedLines.length; start++) {
                let allMatch = true;
                for (let j = 0; j < wantedLines.length; j++) {
                    if (fullLines[start + j] !== wantedLines[j]) { allMatch = false; break; }
                }
                if (allMatch) return true;
            }
            return false;
        };

        if (mode === 'verify') {
            const users = getUserNodes();
            const lastUser = users.at(-1);
            if (userMessageMatches(lastUser, message)) return reply('DELIVERY_CONFIRMED', 'Last user message matches', { userMessageCount: users.length });
            return reply('DELIVERY_UNCONFIRMED', `Last user message did not match (${users.length} user messages on page)`, { userMessageCount: users.length, debug: buildDebugInfo('DELIVERY_UNCONFIRMED') });
        }

        if (mode === 'rate_limit_check') {
            const userMessageCount = getUserNodes().length;
            const generating = isGenerating();
            const composer = findComposer();
            const composerDisabled = !composer || composer.matches?.(':disabled') || composer.getAttribute('aria-disabled') === 'true';
            const banner = detectRateLimitBanner();
            const nearBannerText = banner.detected ? '' : sampleNearComposerBanner(composer);
            const baseMeta = { hasComposer: !!composer, iframeCount: lastFrameStats.iframes, composerDisabled, userMessageCount, pathname: location.pathname, ...(nearBannerText ? { nearBannerText } : {}) };
            if (banner.detected) {
                return reply('RATE_LIMITED', banner.text, { ...baseMeta, rateLimited: true, bannerText: banner.text, generating });
            }
            if (generating) return reply('BUSY', 'Assistant is currently generating', { ...baseMeta, rateLimited: false, generating: true });
            return reply('NOT_RATE_LIMITED', 'No rate-limit banner detected', { ...baseMeta, rateLimited: false, generating: false });
        }

        if (isGenerating()) return reply('BUSY', 'Assistant is currently generating a response');
        const userMessageCountNow = getUserNodes().length;
        if (mode === 'queued') {
            const banner = detectRateLimitBanner();
            if (banner.detected) return reply('RATE_LIMITED', banner.text, { rateLimited: true, bannerText: banner.text, userMessageCount: userMessageCountNow });
        }
        const deadline = Date.now() + 5000;
        let input = findComposer();
        for (let attempt = 0; !input && attempt < 16 && Date.now() < deadline; attempt++) {
            await sleep(300);
            cachedDocRoots = null;
            input = findComposer();
        }
        if (!input) {
            if (mode === 'proceed' || mode === 'queued' || mode === 'ping') {
                const banner = detectRateLimitBanner();
                if (banner.detected) return reply('RATE_LIMITED', banner.text, { rateLimited: true, bannerText: banner.text, composerDisabled: true, userMessageCount: userMessageCountNow });
            }
            return reply('NO_COMPOSER', 'Chat input box not found', {
                iframeCount: lastFrameStats.iframes,
                debug: buildDebugInfo('NO_COMPOSER')
            });
        }

        const modalSelectors = 'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], [role="dialog"][data-state="open"]';
        const modals = queryAllDeep(document, modalSelectors).filter(el => visible(el) && !hasAncestorMatching(el, '[aria-hidden="true"], [inert]'));
        if (modals.length && typeof document.elementFromPoint === 'function') {
            const box = input.getBoundingClientRect();
            const hit = document.elementFromPoint(Math.max(0, Math.min(innerWidth - 1, box.left + box.width / 2)), Math.max(0, Math.min(innerHeight - 1, box.top + box.height / 2)));
            const container = input.closest('form, fieldset, rich-textarea, input-area-v2') || input;
            if (!hit || !(hit === container || container.contains?.(hit))) return reply('MODAL', 'A modal dialog is blocking the composer', { debug: buildDebugInfo('MODAL') });
        }

        if (input.matches?.(':disabled') || input.getAttribute('aria-disabled') === 'true') {
            if (mode === 'proceed' || mode === 'queued' || mode === 'ping') {
                const banner = detectRateLimitBanner();
                if (banner.detected) return reply('RATE_LIMITED', banner.text, { rateLimited: true, bannerText: banner.text, composerDisabled: true, userMessageCount: userMessageCountNow });
            }
            return reply('DISABLED', 'Composer is disabled', { debug: buildDebugInfo('DISABLED') });
        }

        const read = () => ('value' in input ? String(input.value) : String(input.innerText || input.textContent || ''));
        const dispatchInputEvent = (el, type, data = message, inputType = 'insertText') => {
            try {
                el.dispatchEvent(new InputEvent(type, { bubbles: true, cancelable: type === 'beforeinput', composed: true, inputType, data }));
            } catch {
                el.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
            }
        };
        input.focus();
        if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement || input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
            const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement?.prototype : HTMLInputElement?.prototype;
            const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(input, message);
            else if ('value' in input) input.value = message;
            else return reply('WRITE_FAILED', 'Unable to write to input element', { debug: buildDebugInfo('WRITE_FAILED', { draftPreview: read() }) });
            dispatchInputEvent(input, 'input');
            input.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
            const isLexical = input.getAttribute?.('data-lexical-editor') === 'true' || hasAncestorMatching(input, '[data-lexical-editor="true"]');
            const selectAllAndSync = async () => {
                input.focus();
                try {
                    const range = document.createRange();
                    range.selectNodeContents(input);
                    const selection = window.getSelection();
                    selection.removeAllRanges();
                    selection.addRange(range);
                    document.dispatchEvent?.(new Event('selectionchange'));
                } catch { /* ignore */ }
                await sleep(50);
            };
            const waitUntilEmpty = async (polls = 4) => {
                for (let s = 0; s < polls; s++) {
                    if (!norm(read())) return true;
                    await sleep(40);
                }
                return !norm(read());
            };
            const waitForWriteOutcome = async (baseline, polls = 6) => {
                for (let s = 0; s < polls; s++) {
                    if (sameText(read(), message)) return 'match';
                    if (norm(read()) !== baseline) {
                        // Editor accepted input asynchronously; let one more tick settle, then stop trying extra strategies.
                        await sleep(60);
                        return sameText(read(), message) ? 'match' : 'changed';
                    }
                    await sleep(40);
                }
                return sameText(read(), message) ? 'match' : (norm(read()) !== baseline ? 'changed' : 'unchanged');
            };

            let inserted = sameText(read(), message);
            if (!inserted && norm(read())) {
                // Clear any leftover text cleanly before inserting so Lexical / ProseMirror never appends duplicates.
                await selectAllAndSync();
                try { document.execCommand?.('delete', false); } catch { /* ignore */ }
                let cleared = await waitUntilEmpty(4);
                if (!cleared) {
                    await selectAllAndSync();
                    try { dispatchInputEvent(input, 'beforeinput', null, 'deleteContentBackward'); } catch { /* ignore */ }
                    cleared = await waitUntilEmpty(4);
                }
                if (!cleared && !isLexical) {
                    try {
                        input.textContent = '';
                        dispatchInputEvent(input, 'input', '', 'deleteContentBackward');
                    } catch { /* ignore */ }
                    cleared = await waitUntilEmpty(3);
                }
                if (!cleared) {
                    return reply('WRITE_FAILED', 'Could not clear existing text in editor before writing', {
                        debug: buildDebugInfo('WRITE_FAILED', { draftPreview: read() })
                    });
                }
            }

            if (!inserted) {
                const baseline = norm(read());
                await selectAllAndSync();
                try { document.execCommand?.('insertText', false, message); } catch { /* ignore */ }
                let outcome = await waitForWriteOutcome(baseline, 6);
                if (outcome === 'unchanged') {
                    try {
                        if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
                            await selectAllAndSync();
                            const dt = new DataTransfer();
                            dt.setData('text/plain', message);
                            input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt }));
                            outcome = await waitForWriteOutcome(baseline, 6);
                        }
                    } catch { /* ignore */ }
                }
                if (outcome === 'unchanged') {
                    try {
                        await selectAllAndSync();
                        dispatchInputEvent(input, 'beforeinput', message, 'insertText');
                        outcome = await waitForWriteOutcome(baseline, 6);
                    } catch { /* ignore */ }
                }
                if (outcome === 'unchanged' && !isLexical) {
                    if (input.classList?.contains('ql-editor')) {
                        input.classList.remove('ql-blank');
                        const pEl = document.createElement?.('p');
                        if (pEl) { pEl.textContent = message; input.replaceChildren(pEl); }
                        else input.textContent = message;
                    } else {
                        input.textContent = message;
                    }
                    dispatchInputEvent(input, 'input', message, 'insertText');
                    outcome = await waitForWriteOutcome(baseline, 4);
                }
                inserted = outcome === 'match';
            }
            if (!inserted) {
                return reply('WRITE_FAILED', 'Editor rejected inserted text', {
                    debug: buildDebugInfo('WRITE_FAILED', { draftPreview: read() })
                });
            }
        }
        if (!sameText(read(), message)) return reply('WRITE_MISMATCH', 'Text in editor did not match target message', { debug: buildDebugInfo('WRITE_MISMATCH', { draftPreview: read() }) });
        await sleep(500);
        if (!sameText(read(), message)) return reply('WRITE_MISMATCH', 'Editor modified text before send', { debug: buildDebugInfo('WRITE_MISMATCH', { draftPreview: read() }) });
        if (isGenerating()) return reply('BUSY', 'Assistant started generating before send');

        const EXCLUDED_BTN_RE = /\b(?:stop|cancel|abort|feedback|report|share|export|copy|attach|upload|mic|microphone|voice|record|menu|settings|close|dismiss|help|expand|collapse|pin|unpin|delete|remove|edit)\b|עצור|משוב/i;
        const activeButton = b => {
            if (!visible(b)) return false;
            if (b.disabled || b.getAttribute?.('aria-disabled') === 'true' || b.getAttribute?.('data-disabled') === 'true') return false;
            const classes = typeof b.className === 'string' ? b.className.trim().split(/\s+/) : [];
            if (classes.includes('disabled') || classes.includes('is-disabled') || classes.includes('mat-mdc-button-disabled')) return false;
            if (getComputedStyle(b)?.pointerEvents === 'none') return false;
            return !EXCLUDED_BTN_RE.test(label(b));
        };
        const getComposerRoots = () => {
            const roots = [];
            const seen = new Set();
            const add = el => { if (el && !seen.has(el)) { seen.add(el); roots.push(el); } };
            add(input.closest?.('form, fieldset, input-area-v2, [class*="composer" i], [class*="input-area" i], [class*="chat-input" i]'));
            let cur = parentOf(input);
            for (let depth = 0; cur && depth < 5; depth++) {
                const tag = (cur.tagName || '').toUpperCase();
                if (tag === 'MAIN' || tag === 'BODY' || tag === 'HTML') break;
                if (cur.querySelector?.(adapter.messageContainerSelector)) break;
                add(cur);
                cur = parentOf(cur);
            }
            add(document.querySelector('form[data-chatgpt-composer]'));
            return roots;
        };
        const ICON_SEND_RE = /^(?:send|submit|send message|send prompt|submit message|submit prompt|arrow_upward|north|arrow_forward|subdirectory_arrow_left)$/i;
        const findSend = () => {
            const localRoots = getComposerRoots();
            for (const root of localRoots) {
                for (const selector of adapter.sendSelectors) {
                    const btn = queryAllDeep(root, selector).find(activeButton);
                    if (btn) return btn;
                }
            }
            for (const root of localRoots.slice(0, 4)) {
                const btn = queryAllDeep(root, 'button').find(b => activeButton(b) && buttonLabels(b).some(t => ICON_SEND_RE.test(t)));
                if (btn) return btn;
            }
            for (const selector of adapter.sendSelectors) {
                if (selector === 'button[type="submit"]' || selector.includes('*=')) continue;
                const btn = queryAllDeep(document, selector).find(activeButton);
                if (btn) return btn;
            }
            return null;
        };
        let send = findSend();
        const sendDeadline = Date.now() + 4000;
        for (let attempt = 0; !send && attempt < 16 && Date.now() < sendDeadline; attempt++) {
            await sleep(250);
            send = findSend();
        }

        const originalLocation = location.href;
        const beforeUserNodes = getUserNodes();
        const beforeUserMessages = beforeUserNodes.length;
        const beforeAssistantMessages = getAssistantCount();
        const prevLastUserText = extractUserText(beforeUserNodes.at(-1));
        const wanted = norm(message);
        const repeatedSameMessage = sameText(prevLastUserText, wanted);
        const readLive = () => {
            const live = findComposer() || input;
            return 'value' in live ? String(live.value) : String(live.innerText || live.textContent || '');
        };
        const pressEnter = () => {
            input.focus();
            const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
            if (typeof KeyboardEvent === 'function') {
                input.dispatchEvent(new KeyboardEvent('keydown', init));
                input.dispatchEvent(new KeyboardEvent('keypress', init));
                input.dispatchEvent(new KeyboardEvent('keyup', init));
            } else {
                input.dispatchEvent({ type: 'keydown', ...init });
                input.dispatchEvent({ type: 'keyup', ...init });
            }
        };

        const usedButton = !!send;
        if (send) send.click();
        else pressEnter();

        const evidence = { sendClicked: usedButton, beforeUserMessages, repeatedSameMessage };
        let emptyComposerPolls = 0;
        let enterRetried = !usedButton;
        const maxPolls = usedButton ? 25 : 10;
        for (let i = 0; i < maxPolls; i++) {
            await sleep(400);
            const liveDraft = norm(readLive());
            const users = getUserNodes();
            const lastUser = users.at(-1);
            const assistantsCount = getAssistantCount();
            const generating = isGenerating();
            if (!liveDraft) emptyComposerPolls++; else emptyComposerPolls = 0;

            if (users.length > beforeUserMessages && (userMessageMatches(lastUser, wanted) || !liveDraft)) {
                return reply('SENT', 'Message confirmed in conversation', { sendClicked: true });
            }
            if (!repeatedSameMessage && userMessageMatches(lastUser, wanted)) {
                return reply('SENT', 'Last user message matches sent text', { sendClicked: true });
            }
            if (!liveDraft && (generating || assistantsCount > beforeAssistantMessages || location.href !== originalLocation)) {
                return reply('SENT', 'Composer cleared and assistant responded', { sendClicked: true });
            }
            if (emptyComposerPolls >= 4) {
                return reply('SENT', 'Composer cleared after submit', { sendClicked: true });
            }
            if (!enterRetried && i === 5 && sameText(liveDraft, wanted) && users.length === beforeUserMessages && assistantsCount === beforeAssistantMessages && !generating && location.href === originalLocation) {
                enterRetried = true;
                pressEnter();
            }
        }
        const localBtns = getComposerRoots().slice(0, 3).flatMap(r => queryAllDeep(r, 'button'));
        const seenBtns = new Set();
        const btnSamples = [];
        for (const b of localBtns) {
            if (seenBtns.has(b) || btnSamples.length >= 4) continue;
            seenBtns.add(b);
            const why = [];
            if (!visible(b)) why.push('hidden');
            if (b.disabled) why.push('disabled');
            if (b.getAttribute?.('aria-disabled') === 'true') why.push('aria-disabled');
            if (EXCLUDED_BTN_RE.test(label(b))) why.push('excluded');
            btnSamples.push(`${describeEl(b)}(${why.join(',') || 'ok'})`);
        }
        const debug = buildDebugInfo(usedButton ? 'SEND_NOT_ACCEPTED' : 'SEND_NOT_FOUND', {
            buttonsDebug: `${seenBtns.size}[${btnSamples.join('; ')}]`,
            draftPreview: norm(readLive())
        });
        if (!usedButton) return reply('SEND_NOT_FOUND', 'Send button not available and Enter did not submit', { debug });
        return reply('SEND_NOT_ACCEPTED', 'Clicked Send but UI did not confirm delivery', { ...evidence, debug });
    })();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    (async () => {
        const p = normalizePlatform(message?.platform);
        switch (message?.type) {
            case 'GET_STATUS': return getStatus(p, message.windowId, { includeLogs: message.includeLogs !== false });
            case 'GET_LOGS': return readPlatformLogs(p, Math.max(1, Math.min(MAX_LOGS_PER_SCOPE, Number(message.limit) || 20)));
            case 'SET_ACTIVE_PLATFORM': {
                await chrome.storage.local.set({ activePlatform: p });
                return { activePlatform: p };
            }
            case 'START': return startMonitor(p, message.settings);
            case 'STOP': return stopMonitor(p);
            case 'SAVE_SETTINGS': return saveSettings(p, message.settings);
            case 'RUN_NOW': return runNow(p);
            case 'SCAN_NOW': return scanRateLimits(p, { logSummary: true, updateScanAt: true });
            case 'SET_PING_TAB': return setPingTab(p, message.tabId);
            case 'SET_NEXT_RESET': return setNextReset(p, { dueAt: message.dueAt, remainingMinutes: message.remainingMinutes });
            case 'ADD_QUEUED_MESSAGE': return addQueuedMessage(p, message.windowId, { text: message.text, targetTabId: message.targetTabId, targetMode: message.targetMode, targetWindowId: message.targetWindowId });
            case 'REMOVE_QUEUED_MESSAGE': return removeQueuedMessage(p, message.id);
            case 'MOVE_QUEUED_MESSAGE': return moveQueuedMessage(p, message.id, message.direction);
            case 'CLEAR_QUEUE': return clearQueue(p);
            case 'CLEAR_LOGS': return serializeWrite(async () => { await clearPlatformLogs(p); return { cleared: true }; });
            default: throw new Error('Unknown action');
        }
    })().then(data => sendResponse({ ok: true, data })).catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
});

chrome.alarms.onAlarm.addListener(alarm => {
    const p = platformFromAlarmName(alarm.name);
    if (p) {
        tick(p).catch(error => console.warn(`[AI 5h Window:${p}]`, error));
    }
});

async function restoreOnStartup() {
    await serializeWrite(async () => {
        const now = Date.now();
        const state = await readAllState();
        const nextMonitors = {};
        for (const id of PLATFORM_IDS) {
            const prev = state.platformMonitors[id];
            const prevCycle = prev.cycle || null;
            const dropCycle = prevCycle && (
                prevCycle.status === 'running' ||
                (['retrying', 'verifying'].includes(prevCycle.status) && !isCycleActive(prevCycle, now))
            );
            const hasQueue = (state.platformQueues[id] || []).length > 0;
            const mon = {
                ...prev,
                queueDraining: hasQueue ? !!prev.queueDraining : false,
                cycle: dropCycle ? null : prevCycle
            };
            nextMonitors[id] = mon;
            const manualPending = mon.cycle?.manual && ['retrying', 'verifying'].includes(mon.cycle.status) && isCycleActive(mon.cycle, now);
            if (mon.running || mon.queueDraining || manualPending) {
                await chrome.alarms.create(alarmNameForPlatform(id), { delayInMinutes: 0.5, periodInMinutes: 0.5 });
            } else {
                await chrome.alarms.clear(alarmNameForPlatform(id));
            }
        }
        await chrome.storage.local.set({
            platformMonitors: nextMonitors,
            platformQueues: state.platformQueues,
            platformSettings: state.platformSettings
        });
        await updateBadge(nextMonitors);
    });
}

chrome.runtime.onStartup.addListener(() => restoreOnStartup().catch(console.warn));
chrome.runtime.onInstalled.addListener(() => restoreOnStartup().catch(console.warn));
