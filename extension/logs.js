export const LOG_STORAGE_PREFIX = 'logIndex:';
export const LOG_ENTRY_PREFIX = 'logEntry:';
export const MAX_LOGS_PER_SCOPE = 300;
export const DISPLAY_LOG_LIMIT = 35;

function normalizeScope(scope) {
    if (typeof scope === 'string' && scope.trim()) return scope.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'global';
    if (Number.isInteger(scope)) return String(scope);
    return 'global';
}

export function logIndexKey(scope) {
    return `${LOG_STORAGE_PREFIX}${normalizeScope(scope)}`;
}

export function logEntryKey(scope, timestamp, nonce = 'entry') {
    return `${LOG_ENTRY_PREFIX}${normalizeScope(scope)}:${Number(timestamp) || 0}:${String(nonce).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'entry'}`;
}
