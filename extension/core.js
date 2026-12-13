export const ALARM_NAME = 'ai-5h-window-cycle';
export const MINUTE_MS = 60_000;

export const PLATFORMS = Object.freeze({
    chatgpt: Object.freeze({
        id: 'chatgpt',
        name: 'ChatGPT',
        shortName: 'ChatGPT',
        subtitle: 'Shared with OpenAI Codex (web, CLI & IDE)',
        newChatUrl: 'https://chatgpt.com/',
        domainsLabel: 'chatgpt.com',
        checkOrigin: 'https://chatgpt.com/*',
        origins: Object.freeze(['https://chatgpt.com/*', 'https://*.chatgpt.com/*', 'https://chat.openai.com/*'])
    }),
    claude: Object.freeze({
        id: 'claude',
        name: 'Claude',
        shortName: 'Claude',
        subtitle: 'Shared 5h clock with Claude Code (web, CLI & IDE)',
        newChatUrl: 'https://claude.ai/new',
        domainsLabel: 'claude.ai',
        checkOrigin: 'https://claude.ai/*',
        origins: Object.freeze(['https://claude.ai/*', 'https://*.claude.ai/*'])
    }),
    gemini: Object.freeze({
        id: 'gemini',
        name: 'Gemini',
        shortName: 'Gemini',
        subtitle: 'Shared 5h clock on gemini.google.com & antigravity.google.com',
        newChatUrl: 'https://gemini.google.com/app',
        domainsLabel: 'gemini.google.com / antigravity.google.com',
        checkOrigin: 'https://gemini.google.com/*',
        origins: Object.freeze(['https://gemini.google.com/*', 'https://antigravity.google.com/*'])
    })
});

export const PLATFORM_IDS = Object.freeze(Object.keys(PLATFORMS));

export const DEFAULT_SETTINGS = Object.freeze({
    windowMinutes: 300,
    proceedMessage: 'proceed',
    pingMessage: 'hi',
    autoSyncFromBanner: true
});

export function normalizePlatform(platformId) {
    const key = typeof platformId === 'string' ? platformId.trim().toLowerCase() : '';
    return key in PLATFORMS ? key : 'chatgpt';
}

export function getPlatform(platformId) {
    return PLATFORMS[normalizePlatform(platformId)];
}

export function alarmNameForPlatform(platformId) {
    return `${ALARM_NAME}:${normalizePlatform(platformId)}`;
}

export function platformFromAlarmName(name) {
    if (typeof name !== 'string' || !name.startsWith(`${ALARM_NAME}:`)) return null;
    const raw = name.slice(ALARM_NAME.length + 1);
    return raw in PLATFORMS ? raw : null;
}

export function detectPlatformFromUrl(url) {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:') return null;
        const h = parsed.hostname.toLowerCase();
        if (h === 'chatgpt.com' || h.endsWith('.chatgpt.com') || h === 'chat.openai.com') return 'chatgpt';
        if (h === 'claude.ai' || h.endsWith('.claude.ai')) return 'claude';
        if (h === 'gemini.google.com' || h === 'antigravity.google.com') return 'gemini';
        return null;
    } catch {
        return null;
    }
}

export function isPlatformUrl(url, platformId) {
    return detectPlatformFromUrl(url) === normalizePlatform(platformId);
}

export function isNonChatPlatformUrl(url, platformId = null) {
    const detected = detectPlatformFromUrl(url);
    if (!detected) return false;
    if (platformId && detected !== normalizePlatform(platformId)) return false;
    try {
        const u = new URL(url);
        const host = u.hostname.toLowerCase();
        const path = u.pathname.toLowerCase().replace(/\/+$/, '') || '/';

        if (detected === 'chatgpt') {
            return /^\/(?:plugins|gpts|connectors|apps|library|settings|admin|account|pricing|upgrade|plans|auth|login|logout|invite|share|faq|terms|privacy)(?:\/|$)/.test(path)
                || /^\/codex\/settings(?:\/|$)/.test(path);
        }
        if (detected === 'claude') {
            if (path === '/projects' || path === '/chats' || path === '/recents' || path === '/artifacts') return true;
            return /^\/(?:settings|upgrade|pricing|plans|admin|organization|login|logout|oauth|magic-link|share|invite)(?:\/|$)/.test(path);
        }
        if (detected === 'gemini') {
            if (host === 'antigravity.google.com') {
                return /^\/(?:settings|admin|account|pricing|auth|login|logout|faq|terms|privacy)(?:\/|$)/.test(path);
            }
            if (path === '/gems' || path.startsWith('/gems/')) return true;
            return /^\/(?:extensions|plugins|apps|connectors|saved-info|memory|activity|scheduled-actions|updates|faq|advanced|pricing|upgrade|settings|share|about|policy)(?:\/|$)/.test(path);
        }
        return false;
    } catch {
        return false;
    }
}

export function isChatPlatformUrl(url, platformId) {
    return isPlatformUrl(url, platformId) && !isNonChatPlatformUrl(url, platformId);
}

export function normalizeSettings(raw = {}) {
    const integer = (value, fallback, min, max) =>
        value === '' || value === null || value === undefined || !Number.isFinite(Number(value))
            ? fallback
            : Math.max(min, Math.min(max, Math.round(Number(value))));
    const text = (value, fallback) => {
        const cleaned = typeof value === 'string' ? value.trim().slice(0, 1000) : fallback;
        return cleaned || fallback;
    };
    return {
        windowMinutes: integer(raw.windowMinutes, DEFAULT_SETTINGS.windowMinutes, 1, 10080),
        proceedMessage: text(raw.proceedMessage, DEFAULT_SETTINGS.proceedMessage),
        pingMessage: text(raw.pingMessage, DEFAULT_SETTINGS.pingMessage),
        autoSyncFromBanner: raw.autoSyncFromBanner !== false
    };
}

export const MAX_CYCLE_AGE_MS = 15 * MINUTE_MS;

export function isCycleActive(cycle, now = Date.now()) {
    if (!cycle || !['running', 'retrying', 'verifying'].includes(cycle.status)) return false;
    if (Number.isFinite(cycle.startedAt) && now - cycle.startedAt >= MAX_CYCLE_AGE_MS) return false;
    return true;
}

export function isWindowResetDue(monitor, now = Date.now()) {
    const cycle = monitor?.cycle;
    if ((cycle?.status === 'retrying' || cycle?.status === 'verifying') && isCycleActive(cycle, now)) {
        return now >= (cycle.retryAt || 0);
    }
    if (!monitor?.running) return false;
    return Number.isFinite(monitor.nextResetAt) && now >= monitor.nextResetAt;
}

// Parse a suggested reset timestamp from ChatGPT, Claude, or Gemini rate-limit banners, e.g.:
// "Your limit resets after 3:45 PM", "5-hour limit reached - resets 4:30 PM",
// "You've hit your session limit · resets 2pm", "try again in 2 hours and 15 minutes".
export function parseRateLimitResetAt(bannerText, now = Date.now()) {
    if (typeof bannerText !== 'string' || !bannerText.trim()) return null;
    const text = bannerText.replace(/\s+/g, ' ').trim();
    const relEn = text.match(/\bin\s+(?:(\d{1,2})\s*(?:hours?|hrs?|h)(?:\s*(?:and|,)?\s*(\d{1,3})\s*(?:minutes?|mins?|m))?|(\d{1,3})\s*(?:minutes?|mins?|m))\b/i);
    if (relEn) {
        const hours = Number(relEn[1] || 0);
        const mins = Number(relEn[2] || relEn[3] || 0);
        const deltaMs = (hours * 60 + mins) * MINUTE_MS;
        if (deltaMs > 0 && deltaMs <= 12 * 60 * MINUTE_MS) return now + deltaMs;
    }
    const relHe = text.match(/בעוד\s+(?:(\d{1,2})\s*(?:שעות|שעה)(?:\s*ו?-?\s*(\d{1,3})\s*(?:דקות|דקה))?|(\d{1,3})\s*(?:דקות|דקה))/);
    if (relHe) {
        const hours = Number(relHe[1] || 0);
        const mins = Number(relHe[2] || relHe[3] || 0);
        const deltaMs = (hours * 60 + mins) * MINUTE_MS;
        if (deltaMs > 0 && deltaMs <= 12 * 60 * MINUTE_MS) return now + deltaMs;
    }
    for (const clock of text.matchAll(/(?:(?:resets?|refresh(?:es)?)(?:\s+(?:today|tomorrow))?(?:[,\s]+(?:at|after))?|after|at|until|בשעה|אחרי|לאחר)[,\s]+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/gi)) {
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

export function applySettings(current, settings, now = Date.now()) {
    const previous = normalizeSettings(current?.settings || DEFAULT_SETTINGS);
    const monitor = { ...current, settings };
    let timerUpdated = false;
    if (current?.running && (settings.windowMinutes !== previous.windowMinutes || !Number.isFinite(current.nextResetAt))) {
        monitor.nextResetAt = now + settings.windowMinutes * MINUTE_MS;
        monitor.scheduleReason = 'interval_changed';
        timerUpdated = true;
    }
    return { monitor, timerUpdated };
}

// chrome.scripting.executeScript requires strictly JSON-serializable arguments.
export function tabInjectionArgs(message = '', mode = 'rate_limit_check', platformId = 'chatgpt') {
    return [
        typeof message === 'string' ? message : '',
        ['rate_limit_check', 'proceed', 'queued', 'ping', 'verify'].includes(mode) ? mode : 'rate_limit_check',
        normalizePlatform(platformId)
    ];
}

export async function runWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    let nextIndex = 0;
    const count = Math.min(items.length, Math.max(1, Math.trunc(limit) || 1));
    await Promise.all(Array.from({ length: count }, async () => {
        while (nextIndex < items.length) {
            const index = nextIndex++;
            results[index] = await worker(items[index], index);
        }
    }));
    return results;
}

export function withTimeout(promise, timeoutMs, onTimeout) {
    let timer;
    return Promise.race([
        Promise.resolve(promise),
        new Promise(resolve => { timer = setTimeout(() => resolve(onTimeout()), timeoutMs); })
    ]).finally(() => clearTimeout(timer));
}
