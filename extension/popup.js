import { PLATFORMS, PLATFORM_IDS, detectPlatformFromUrl, getPlatform, isCycleActive } from './core.js';
import { countdownView, countdownText } from './timers.js';

const $ = id => document.getElementById(id);

const LOG_META = {
    PROCEED_SENT: ['Sent "proceed"', 'ok'],
    PING_SENT: ['Sent "hi"', 'ok'],
    QUEUED_ADDED: ['Queued message', 'info'],
    QUEUED_SENT: ['Sent queued message', 'ok'],
    QUEUED_PAUSED: ['Queue paused (rate limit)', 'warn'],
    QUEUED_SKIPPED: ['Queued message skipped', 'warn'],
    QUEUED_BLOCKED: ['Queued message failed', 'err'],
    SYNCED: ['Timer synced', 'ok'],
    SCANNED: ['Scanned tabs', 'info'],
    WAITING: ['Waiting / retrying', 'warn'],
    RELOADED: ['Reloaded paused tab', 'warn'],
    PERMISSION_REQUIRED: ['Permission required', 'err'],
    BLOCKED: ['Action failed', 'err'],
    ERROR: ['Error', 'err']
};

let state = null;
let windowId = null;
let activePlatform = 'chatgpt';
let busy = false;
let refreshSeq = 0;
let refreshTimer = null;
let feedbackTimer = null;
let suppressStorageUntil = 0;
let lastQueueSelectSig = '';
let lastQueueListSig = '';
let lastLogsSig = '';
let knownQueueIds = new Set();
let knownLogKeys = new Set();

function resetRenderCaches() {
    lastQueueSelectSig = '';
    lastQueueListSig = '';
    lastLogsSig = '';
    knownQueueIds = new Set();
    knownLogKeys = new Set();
}

function showFeedback(text, isError = false) {
    const el = $('feedback');
    clearTimeout(feedbackTimer);
    el.hidden = !text;
    el.textContent = text;
    el.className = `feedback${isError ? ' error' : ''}`;
    if (text && !isError) {
        feedbackTimer = setTimeout(() => { el.hidden = true; }, 3200);
    }
}

function formatTime(ts) {
    if (!ts) return '—';
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatShortTime(ts) {
    if (!ts) return '—';
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

async function call(type, params = {}) {
    const res = await chrome.runtime.sendMessage({ type, platform: activePlatform, ...params });
    if (!res?.ok) throw new Error(res?.error || 'Communication error');
    return res.data;
}

async function resolveContext() {
    const win = await chrome.windows.getCurrent();
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const resolvedWinId = Number.isInteger(win?.id) && win.type === 'normal'
        ? win.id
        : (Number.isInteger(tabs[0]?.windowId) ? tabs[0].windowId : null);
    const detected = detectPlatformFromUrl(tabs[0]?.url || '');
    const stored = await chrome.storage.local.get('activePlatform');
    const initialPlatform = detected || (stored.activePlatform && stored.activePlatform in PLATFORMS ? stored.activePlatform : 'chatgpt');
    return { windowId: resolvedWinId, initialPlatform };
}

function readSettingsForm() {
    return {
        windowMinutes: Number($('windowMinutes').value),
        proceedMessage: $('proceedMessage').value,
        pingMessage: $('pingMessage').value,
        autoSyncFromBanner: $('autoSyncFromBanner').checked
    };
}

const AVATAR_RING_CIRCUMFERENCE = 2 * Math.PI * 30;
let avatarHappyTimer = null;

function triggerAvatarHappy() {
    const el = $('avatarWrap');
    if (!el) return;
    el.classList.remove('happy');
    void el.offsetWidth;
    el.classList.add('happy');
    clearTimeout(avatarHappyTimer);
    avatarHappyTimer = setTimeout(() => el.classList.remove('happy'), 700);
}

function renderPlatformTabs() {
    const summaries = state?.platformSummaries || {};
    const tabs = [...document.querySelectorAll('.platform-tab')];
    let activeIdx = 0;
    tabs.forEach((btn, idx) => {
        const p = btn.dataset.platform;
        const selected = p === activePlatform;
        if (selected) activeIdx = idx;
        btn.classList.toggle('active', selected);
        btn.setAttribute('aria-selected', String(selected));
        const dot = btn.querySelector('.p-dot');
        if (dot) {
            const s = summaries[p] || {};
            dot.className = `p-dot${s.active ? ' busy' : s.running ? ' on' : ''}`;
        }
    });
    const glider = $('tabGlider');
    if (glider) {
        glider.style.transform = `translateX(calc(${activeIdx * 100}% + ${activeIdx * 6}px))`;
    }
    const meta = getPlatform(activePlatform);
    $('platformNote').textContent = meta.subtitle;
    $('heroLabel').textContent = `${meta.name} · Next 5-hour reset`;
    $('tabsHeading').textContent = `Open ${meta.name} Tabs`;
    $('settingsSummary').textContent = `${meta.name} Settings`;
}

function renderTimer() {
    if (!state) return;
    const now = Date.now();
    const view = countdownView(state, now);
    const pausedCount = (state.monitor.rateLimitedTabs || []).length;
    const queuedCount = (state.messageQueue || []).length;

    $('timerCard').className = `hero-card ${view.kind}`;
    $('countdown').textContent =
        view.kind === 'countdown' ? countdownText(view.dueAt, now) :
        view.kind === 'active' ? (state.monitor.queueDraining ? 'Sending queue…' : 'Checking…') :
        view.kind === 'due' ? 'Due now' : 'Stopped';

    $('dueTime').textContent =
        view.kind === 'countdown' ? `Resets at ${formatTime(view.dueAt)}` : view.note;

    const avatar = $('avatarWrap');
    const ring = $('avatarRing');
    if (avatar && ring) {
        const mood =
            view.kind === 'active' ? 'checking' :
            view.kind === 'due' ? 'alert' :
            view.kind === 'countdown' ? (pausedCount > 0 ? 'alert' : 'running') :
            'sleeping';
        avatar.dataset.mood = mood;
        if (view.kind === 'countdown') {
            const windowMs = Math.max(60_000, (state.settings?.windowMinutes || 300) * 60_000);
            const remaining = Math.max(0, view.dueAt - now);
            const fraction = Math.max(0.03, Math.min(1, remaining / windowMs));
            ring.style.strokeDasharray = `${AVATAR_RING_CIRCUMFERENCE.toFixed(1)}`;
            ring.style.strokeDashoffset = `${(AVATAR_RING_CIRCUMFERENCE * (1 - fraction)).toFixed(1)}`;
        } else if (view.kind === 'due') {
            ring.style.strokeDasharray = `${AVATAR_RING_CIRCUMFERENCE.toFixed(1)}`;
            ring.style.strokeDashoffset = '0';
        } else if (view.kind === 'active') {
            ring.style.strokeDasharray = '';
            ring.style.strokeDashoffset = '';
        } else {
            ring.style.strokeDasharray = `${AVATAR_RING_CIRCUMFERENCE.toFixed(1)}`;
            ring.style.strokeDashoffset = `${AVATAR_RING_CIRCUMFERENCE.toFixed(1)}`;
        }
    }

    const actionEl = $('nextAction');
    actionEl.className = `hero-action${queuedCount > 0 || pausedCount > 0 ? ' paused' : ''}`;
    if (state.monitor.queueDraining && queuedCount > 0) {
        actionEl.textContent = `Sending queued messages one by one (${queuedCount} remaining)…`;
    } else if (queuedCount > 0) {
        actionEl.textContent = `${queuedCount} future message${queuedCount === 1 ? '' : 's'} queued → will send instead of "${state.settings.pingMessage}"`;
    } else if (pausedCount > 0) {
        actionEl.textContent = `${pausedCount} paused chat${pausedCount === 1 ? '' : 's'} waiting → will send "${state.settings.proceedMessage}"`;
    } else {
        actionEl.textContent = `No paused chats → will send "${state.settings.pingMessage}" to start next 5h window`;
    }
}

function renderQueue() {
    const allTabs = state.allTabs || [];
    const queue = state.messageQueue || [];
    const select = $('queueTarget');
    const platformName = getPlatform(activePlatform).name;
    const pingMsg = state?.settings?.pingMessage || 'hi';
    const selectSig = `${platformName}|${pingMsg}|${allTabs.map(t => `${t.id}:${t.windowNumber}:${t.isCurrentWindow}:${t.title}`).join('|')}`;
    if (selectSig !== lastQueueSelectSig) {
        lastQueueSelectSig = selectSig;
        const prevValue = select.value;
        select.replaceChildren();
        const anyChatOpt = document.createElement('option');
        anyChatOpt.value = 'any_chat';
        anyChatOpt.textContent = `Any open ${platformName} chat (replaces "${pingMsg}")`;
        select.append(anyChatOpt);
        for (const tab of allTabs) {
            const opt = document.createElement('option');
            opt.value = String(tab.id);
            opt.textContent = tab.isCurrentWindow ? tab.title : `Win ${tab.windowNumber} · ${tab.title}`;
            select.append(opt);
        }
        const newChatOpt = document.createElement('option');
        newChatOpt.value = 'new_chat';
        newChatOpt.textContent = `+ New ${platformName} chat`;
        select.append(newChatOpt);

        if ([...select.options].some(o => o.value === prevValue)) {
            select.value = prevValue;
        }
    }

    $('queueCount').textContent = `(${queue.length})`;
    $('clearQueueBtn').hidden = queue.length === 0;

    const normUrl = u => {
        try {
            const p = new URL(u);
            return `${p.hostname.toLowerCase()}${p.pathname.replace(/\/+$/, '')}`;
        } catch {
            return '';
        }
    };
    const tabLookup = new Map(allTabs.map(t => [t.id, t]));
    const findLiveTab = item => {
        if (item.targetMode === 'any_chat' || item.targetTabId === null) return null;
        const direct = tabLookup.get(item.targetTabId);
        if (direct) return direct;
        const wanted = item.targetUrl ? normUrl(item.targetUrl) : '';
        return wanted ? (allTabs.find(t => normUrl(t.url) === wanted) || null) : null;
    };
    const listSig = `${busy}|${queue.map(item => {
        const liveTab = findLiveTab(item);
        return `${item.id}:${item.status}:${item.targetMode || ''}:${item.targetTabId}:${liveTab ? `${liveTab.id}:${liveTab.isCurrentWindow}:${liveTab.windowNumber}:${liveTab.title}` : `closed:${item.targetTitle}`}:${item.text}`;
    }).join('|')}`;
    if (listSig === lastQueueListSig) return;
    const hadPrevious = lastQueueListSig !== '';
    lastQueueListSig = listSig;

    const list = $('queueList');
    list.replaceChildren();

    if (!queue.length) {
        knownQueueIds = new Set();
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = 'No queued messages yet.';
        list.append(empty);
        return;
    }

    const nextIds = new Set();
    queue.forEach((item, index) => {
        nextIds.add(item.id);
        const row = document.createElement('div');
        row.className = `queue-item${hadPrevious && !knownQueueIds.has(item.id) ? ' row-enter' : ''}`;

        const body = document.createElement('div');
        body.className = 'queue-item-body';

        const meta = document.createElement('div');
        meta.className = 'queue-item-meta';

        const idx = document.createElement('span');
        idx.className = 'queue-index';
        idx.textContent = `${index + 1}.`;

        const targetPill = document.createElement('span');
        targetPill.className = 'pill target';
        const liveTab = findLiveTab(item);
        if (item.targetMode === 'any_chat') {
            targetPill.textContent = 'Any open chat';
        } else if (item.targetTabId === null) {
            targetPill.textContent = 'New chat';
        } else if (liveTab) {
            targetPill.textContent = liveTab.isCurrentWindow ? liveTab.title : `Win ${liveTab.windowNumber} · ${liveTab.title}`;
        } else {
            targetPill.textContent = `${item.targetTitle} (closed?)`;
        }
        targetPill.title = targetPill.textContent;
        meta.append(idx, targetPill);

        if (item.status === 'verifying') {
            const v = document.createElement('span');
            v.className = 'pill verifying';
            v.textContent = 'Verifying';
            meta.append(v);
        }

        const text = document.createElement('div');
        text.className = 'queue-text';
        text.textContent = item.text;
        text.title = item.text;

        body.append(meta, text);

        const actions = document.createElement('div');
        actions.className = 'queue-actions';

        const up = document.createElement('button');
        up.className = 'icon-btn';
        up.textContent = '↑';
        up.title = 'Move up';
        up.disabled = busy || index === 0;
        up.addEventListener('click', () => runAction(() => call('MOVE_QUEUED_MESSAGE', { id: item.id, direction: 'up' }), ''));

        const down = document.createElement('button');
        down.className = 'icon-btn';
        down.textContent = '↓';
        down.title = 'Move down';
        down.disabled = busy || index === queue.length - 1;
        down.addEventListener('click', () => runAction(() => call('MOVE_QUEUED_MESSAGE', { id: item.id, direction: 'down' }), ''));

        const del = document.createElement('button');
        del.className = 'icon-btn del';
        del.textContent = '×';
        del.title = 'Remove';
        del.disabled = busy;
        del.addEventListener('click', () => runAction(() => call('REMOVE_QUEUED_MESSAGE', { id: item.id }), 'Removed queued message.'));

        actions.append(up, down, del);
        row.append(body, actions);
        list.append(row);
    });
    knownQueueIds = nextIds;
}

function syncTabRow(row, tab, isPaused, isPing) {
    const displayTitle = tab.isCurrentWindow === false ? `Win ${tab.windowNumber} · ${tab.title}` : tab.title;
    const titleEl = row.querySelector('.tab-title');
    if (titleEl && titleEl.textContent !== displayTitle) {
        titleEl.textContent = displayTitle;
        titleEl.title = displayTitle;
    }

    const info = row.querySelector('.tab-info');
    const pillKey = `${isPaused ? '1' : '0'}${isPing ? '1' : '0'}`;
    if (info && info.dataset.pills !== pillKey) {
        info.dataset.pills = pillKey;
        const oldPills = info.querySelector('.pills');
        if (oldPills) oldPills.remove();
        if (isPaused || isPing) {
            const pills = document.createElement('div');
            pills.className = 'pills';
            if (isPaused) {
                const p = document.createElement('span');
                p.className = 'pill paused';
                p.textContent = 'Paused (rate limit)';
                pills.append(p);
            }
            if (isPing) {
                const p = document.createElement('span');
                p.className = 'pill ping';
                p.textContent = 'Ping tab';
                pills.append(p);
            }
            info.append(pills);
        }
    }

    const btn = row.querySelector('.tab-btn');
    if (btn) {
        btn.className = `tab-btn${isPing ? ' active' : ''}`;
        btn.textContent = isPing ? 'Ping ✓' : 'Set Ping';
        btn.dataset.isPing = isPing ? '1' : '0';
        btn.dataset.tabTitle = tab.title || '';
    }
}

function renderTabs() {
    const meta = getPlatform(activePlatform);
    const tabs = state.tabs || [];
    const pausedIds = new Set((state.monitor.rateLimitedTabs || []).map(t => t.tabId));
    const pingTabId = state.monitor.pingTabId;

    $('tabCount').textContent = `(${tabs.length})`;
    const list = $('tabList');

    if (!tabs.length) {
        if (!list.querySelector('.empty') || list.dataset.platform !== activePlatform) {
            list.dataset.platform = activePlatform;
            list.replaceChildren();
            const empty = document.createElement('div');
            empty.className = 'empty';
            empty.textContent = `No ${meta.name} tabs open.`;
            list.append(empty);
        }
    } else {
        const existingRows = [...list.querySelectorAll('.tab-row')];
        const sameIds =
            list.dataset.platform === activePlatform &&
            existingRows.length === tabs.length &&
            existingRows.every((row, i) => Number(row.dataset.tabId) === tabs[i].id);

        if (sameIds) {
            tabs.forEach((tab, i) => syncTabRow(existingRows[i], tab, pausedIds.has(tab.id), pingTabId === tab.id));
        } else {
            list.dataset.platform = activePlatform;
            list.replaceChildren();
            for (const tab of tabs) {
                const row = document.createElement('div');
                row.className = 'tab-row';
                row.dataset.tabId = String(tab.id);

                const info = document.createElement('div');
                info.className = 'tab-info';
                const title = document.createElement('div');
                title.className = 'tab-title';
                info.append(title);

                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'tab-btn';
                btn.addEventListener('click', () => {
                    const currentlyPing = btn.dataset.isPing === '1';
                    const titleLabel = btn.dataset.tabTitle || tab.title;
                    runAction(
                        () => call('SET_PING_TAB', { tabId: currentlyPing ? null : tab.id }),
                        currentlyPing ? 'Cleared dedicated ping tab.' : `Set "${titleLabel}" as ping tab.`,
                        { lockButtons: false }
                    );
                });

                row.append(info, btn);
                syncTabRow(row, tab, pausedIds.has(tab.id), pingTabId === tab.id);
                list.append(row);
            }
        }
    }

    const pingTab = tabs.find(t => t.id === pingTabId);
    $('pingHint').textContent = pingTab
        ? `Ping tab for "hi": "${pingTab.title}"`
        : `No ping tab selected — will reuse an existing open ${meta.name} tab for "hi".`;
}

function formatLogUrl(url) {
    if (!url) return '';
    try {
        const u = new URL(url);
        return `${u.hostname}${u.pathname}`.slice(0, 52);
    } catch {
        return String(url).slice(0, 52);
    }
}

function renderLogs(logs) {
    const list = Array.isArray(logs) ? logs.slice(0, 20) : [];
    const sig = `${activePlatform}|${list.map(e => `${e.timestamp}:${e.code}:${e.title || ''}:${e.detail || ''}:${e.debug || ''}`).join('|')}`;
    if (sig === lastLogsSig) return;
    const hadPrevious = lastLogsSig !== '';
    lastLogsSig = sig;

    const root = $('logList');
    root.replaceChildren();
    if (!list.length) {
        knownLogKeys = new Set();
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = 'No activity yet';
        root.append(empty);
        return;
    }
    const nextKeys = new Set();
    for (const entry of list) {
        const key = `${entry.timestamp}:${entry.code}:${entry.detail || ''}`;
        nextKeys.add(key);
        const [title, cls] = LOG_META[entry.code] || [entry.code, 'info'];
        const item = document.createElement('div');
        item.className = `log-item${hadPrevious && !knownLogKeys.has(key) ? ' row-enter' : ''}`;
        const top = document.createElement('div');
        top.className = `log-top ${cls}`;
        const label = document.createElement('span');
        label.textContent = title;
        const time = document.createElement('span');
        time.className = 'log-time';
        time.textContent = formatShortTime(entry.timestamp);
        top.append(label, time);
        item.append(top);
        if (entry.title || entry.url) {
            const tabLine = document.createElement('div');
            tabLine.className = 'log-tab';
            const urlPart = formatLogUrl(entry.url);
            tabLine.textContent = entry.title && urlPart ? `${entry.title} (${urlPart})` : (entry.title || urlPart);
            tabLine.title = entry.url || entry.title || '';
            item.append(tabLine);
        }
        const detail = document.createElement('div');
        detail.className = 'log-detail';
        detail.textContent = entry.detail || '';
        item.append(detail);
        if (entry.debug) {
            const dbg = document.createElement('div');
            dbg.className = 'log-debug';
            dbg.textContent = entry.debug;
            item.append(dbg);
        }
        root.append(item);
    }
    knownLogKeys = nextKeys;
}

function render(nextState, syncForm = false) {
    state = nextState;
    const running = state.monitor.running;
    const draining = !!state.monitor.queueDraining && (state.messageQueue || []).length > 0;
    const active = isCycleActive(state.monitor.cycle) || draining;

    const badgeLabel = draining ? 'Draining' : active ? 'Checking' : running ? 'Running' : 'Stopped';
    const badgeTextEl = $('stateBadgeText');
    if (badgeTextEl) badgeTextEl.textContent = badgeLabel;
    else $('stateBadge').textContent = badgeLabel;
    $('stateBadge').className = `badge ${running || active ? 'on' : 'off'}`;
    $('startBtn').disabled = busy || running;
    $('stopBtn').disabled = busy || (!running && !active);
    $('runNowBtn').disabled = busy;
    $('scanBtn').disabled = busy;
    $('syncBtn').disabled = busy;
    $('saveBtn').disabled = busy;
    $('addQueueBtn').disabled = busy;
    for (const btn of document.querySelectorAll('.platform-tab')) btn.disabled = busy;

    if (syncForm) {
        $('windowMinutes').value = state.settings.windowMinutes;
        $('proceedMessage').value = state.settings.proceedMessage;
        $('pingMessage').value = state.settings.pingMessage;
        $('autoSyncFromBanner').checked = state.settings.autoSyncFromBanner;
    }

    renderPlatformTabs();
    renderTimer();
    renderQueue();
    renderTabs();
    if (Array.isArray(state.logs)) renderLogs(state.logs);
}

async function checkHostPermissions(expectedPlatform = activePlatform) {
    if (!chrome.permissions?.contains) return;
    const meta = getPlatform(expectedPlatform);
    try {
        const origins = Array.isArray(meta.origins) && meta.origins.length ? [...meta.origins] : [meta.checkOrigin];
        const granted = await chrome.permissions.contains({ origins });
        if (expectedPlatform !== activePlatform) return;
        const permText = $('permText');
        const strong = document.createElement('strong');
        strong.textContent = meta.domainsLabel;
        permText.replaceChildren('Site access to ', strong, ' is not granted.');
        $('permBanner').hidden = granted;
    } catch { /* ignore */ }
}

async function refresh(syncForm = false) {
    clearTimeout(refreshTimer);
    const seq = ++refreshSeq;
    const targetPlatform = activePlatform;
    const data = await call('GET_STATUS', { platform: targetPlatform, windowId, includeLogs: true });
    if (seq !== refreshSeq || targetPlatform !== activePlatform) return;
    render(data, syncForm);
    await checkHostPermissions(targetPlatform);
}

async function switchPlatform(nextPlatform) {
    if (busy || !(nextPlatform in PLATFORMS) || nextPlatform === activePlatform) return;
    activePlatform = nextPlatform;
    resetRenderCaches();
    showFeedback('');
    const panel = $('mainPanel');
    if (panel) {
        panel.classList.remove('panel-swap');
        void panel.offsetWidth;
        panel.classList.add('panel-swap');
    }
    suppressStorageUntil = Date.now() + 600;
    await call('SET_ACTIVE_PLATFORM', { platform: nextPlatform });
    await refresh(true);
}

async function runAction(fn, message, { lockButtons = true } = {}) {
    if (busy) return;
    busy = true;
    suppressStorageUntil = Date.now() + 1000;
    if (lockButtons) {
        for (const id of ['startBtn', 'stopBtn', 'runNowBtn', 'scanBtn', 'syncBtn', 'saveBtn', 'addQueueBtn']) $(id).disabled = true;
        for (const btn of document.querySelectorAll('.platform-tab')) btn.disabled = true;
    }
    showFeedback('');
    try {
        const result = await fn();
        const msg = typeof message === 'function' ? message(result) : message;
        if (msg) showFeedback(msg);
    } catch (error) {
        showFeedback(error.message, true);
    } finally {
        busy = false;
        suppressStorageUntil = Date.now() + 600;
        await refresh(false);
    }
}

for (const btn of document.querySelectorAll('.platform-tab')) {
    btn.addEventListener('click', () => {
        switchPlatform(btn.dataset.platform).catch(err => showFeedback(err.message, true));
    });
}

$('avatarWrap')?.addEventListener('click', () => {
    triggerAvatarHappy();
});

async function submitQueuedMessage() {
    const text = $('queueInput').value.trim();
    if (!text) return showFeedback('Type a message to add to the queue.', true);
    const targetVal = $('queueTarget').value;
    const targetMode = targetVal === 'any_chat' ? 'any_chat' : (targetVal === 'new_chat' || !targetVal ? 'new_chat' : 'tab');
    const targetTabId = targetMode === 'tab' ? Number(targetVal) : (targetMode === 'any_chat' ? 'any_chat' : null);
    await runAction(async () => {
        const res = await call('ADD_QUEUED_MESSAGE', { windowId, text, targetTabId, targetMode, targetWindowId: windowId });
        $('queueInput').value = '';
        return res;
    }, res => {
        const base = `Queued for ${getPlatform(activePlatform).name} (${res.count} total).`;
        return state?.monitor?.running ? base : `${base} Timer is stopped — click Start or Sync to send on reset.`;
    });
}

$('addQueueBtn').addEventListener('click', submitQueuedMessage);
$('queueInput').addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        submitQueuedMessage();
    }
});
$('clearQueueBtn').addEventListener('click', () => runAction(
    () => call('CLEAR_QUEUE'),
    'Cleared all queued messages.'
));

$('startBtn').addEventListener('click', () => runAction(
    async () => {
        const res = await call('START', { settings: readSettingsForm() });
        triggerAvatarHappy();
        return res;
    },
    `${getPlatform(activePlatform).name} 5-hour timer started.`
));

$('stopBtn').addEventListener('click', () => runAction(
    () => call('STOP'),
    `${getPlatform(activePlatform).name} timer stopped.`
));

$('runNowBtn').addEventListener('click', () => runAction(
    () => call('RUN_NOW'),
    res => {
        if (res?.sentCount) triggerAvatarHappy();
        if (res?.action === 'queued' && res.sentCount) {
            return res.remainingQueue
                ? `Sent ${res.queueSent} queued message(s); ${res.remainingQueue} more will send as replies finish.`
                : `Sent ${res.queueSent} queued message(s).`;
        }
        if (res?.action === 'proceed' && res.sentCount) return `Sent "${state.settings.proceedMessage}" to ${res.sentCount} paused chat(s).`;
        if (res?.action === 'ping' && res.sentCount) return `No paused chats or queued messages — sent "${state.settings.pingMessage}" to start the 5h window.`;
        if (res?.status === 'retrying' || res?.status === 'verifying') return 'Still waiting — retrying automatically in 30s.';
        return 'Check completed — see Recent Activity.';
    }
));

$('scanBtn').addEventListener('click', () => runAction(
    () => call('SCAN_NOW'),
    res => {
        const n = res?.pausedTabs?.length || 0;
        const synced = res?.syncedTo ? ` Synced reset to ${formatShortTime(res.syncedTo)}.` : '';
        return n ? `Found ${n} paused chat(s).${synced}` : `Scanned ${res?.scanned || 0} tab(s) — none paused.`;
    }
));

function updateSyncModeUI() {
    const isIn = $('syncMode').value === 'in';
    $('syncInGroup').hidden = !isIn;
    $('syncTime').hidden = isIn;
}

$('syncMode').addEventListener('change', updateSyncModeUI);
updateSyncModeUI();

function submitSync() {
    if ($('syncMode').value === 'in') {
        const hRaw = $('syncHours').value.trim();
        const mRaw = $('syncMins').value.trim();
        const hours = hRaw === '' ? 0 : Number(hRaw);
        const mins = mRaw === '' ? 0 : Number(mRaw);
        const totalMinutes = Math.round(hours * 60 + mins);
        if (!Number.isFinite(hours) || !Number.isFinite(mins) || hours < 0 || mins < 0 || totalMinutes < 1) {
            return showFeedback('Enter remaining hours and/or minutes (e.g. 2h 0m).', true);
        }
        const label = hours && mins ? `${hours}h ${mins}m` : hours ? `${hours}h` : `${mins}m`;
        return runAction(async () => {
            const res = await call('SET_NEXT_RESET', { remainingMinutes: totalMinutes });
            $('syncHours').value = '';
            $('syncMins').value = '';
            return res;
        }, res => `${getPlatform(activePlatform).name} timer running — next reset in ${label} (${formatShortTime(res.nextResetAt)}).`);
    }
    const raw = $('syncTime').value;
    if (!/^\d{2}:\d{2}$/.test(raw)) return showFeedback('Pick a reset time (HH:MM) first.', true);
    const [h, m] = raw.split(':').map(Number);
    const target = new Date();
    target.setSeconds(0, 0);
    target.setHours(h, m, 0, 0);
    if (target.getTime() <= Date.now()) target.setDate(target.getDate() + 1);
    return runAction(
        () => call('SET_NEXT_RESET', { dueAt: target.getTime() }),
        `${getPlatform(activePlatform).name} timer running — next reset at ${formatShortTime(target.getTime())}.`
    );
}

$('syncBtn').addEventListener('click', submitSync);
for (const id of ['syncHours', 'syncMins', 'syncTime']) {
    $(id).addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            submitSync();
        }
    });
}

$('saveBtn').addEventListener('click', () => runAction(
    () => call('SAVE_SETTINGS', { settings: readSettingsForm() }),
    `${getPlatform(activePlatform).name} settings saved.`
));

$('copyLogsBtn')?.addEventListener('click', async () => {
    const targetPlatform = activePlatform;
    const logs = await call('GET_LOGS', { platform: targetPlatform, limit: 50 }).catch(() => state?.logs || []);
    if (!logs.length) return showFeedback('No activity logs to copy.', true);
    const lines = logs.slice(0, 50).map(e => {
        const [label] = LOG_META[e.code] || [e.code];
        const ts = formatShortTime(e.timestamp);
        const tabPart = e.title || e.url ? ` | tab=${e.title || ''} (${e.url || ''})` : '';
        const dbgPart = e.debug ? `\n  [debug] ${e.debug}` : '';
        return `[${ts}] ${label}${tabPart}\n  ${e.detail || ''}${dbgPart}`;
    });
    const text = `AI 5h Window (${targetPlatform}) logs:\n${lines.join('\n')}`;
    try {
        await navigator.clipboard.writeText(text);
        showFeedback(`Copied ${lines.length} log entr${lines.length === 1 ? 'y' : 'ies'} to clipboard.`);
    } catch {
        showFeedback('Could not access clipboard.', true);
    }
});

$('clearLogsBtn').addEventListener('click', () => runAction(
    () => call('CLEAR_LOGS'),
    'Activity log cleared.'
));

setInterval(renderTimer, 1000);

$('grantPermBtn').addEventListener('click', async () => {
    const meta = getPlatform(activePlatform);
    try {
        const ok = await chrome.permissions.request({ origins: [...meta.origins] });
        $('permBanner').hidden = ok;
        showFeedback(ok ? `${meta.name} site access granted.` : 'Permission was not granted — check Site Access in extension settings.', !ok);
    } catch (err) {
        showFeedback(err?.message || 'Could not request permission.', true);
    }
});

chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (busy || Date.now() < suppressStorageUntil) return;
    if (changes.platformMonitors || changes.platformQueues || changes[`logIndex:${activePlatform}`]) {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => refresh(false).catch(console.error), 250);
    }
});

resolveContext()
    .then(async ctx => {
        windowId = ctx.windowId;
        activePlatform = ctx.initialPlatform;
        await refresh(true);
    })
    .catch(err => showFeedback(err.message, true));
