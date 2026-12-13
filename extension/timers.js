// Pure countdown calculation for the popup. Chrome/Edge alarms own the real schedule.
export function countdownView(status, now = Date.now()) {
    const monitor = status?.monitor || {};
    const settings = status?.settings || {};
    const platformName = status?.platformMeta?.name || 'AI';
    const resetAt = Number.isFinite(monitor.nextResetAt) ? monitor.nextResetAt : null;
    const cycle = monitor.cycle || null;
    const active = cycle && ['running', 'retrying', 'verifying'].includes(cycle.status) && now - (cycle.startedAt || 0) < 15 * 60_000;
    const pausedCount = Array.isArray(monitor.rateLimitedTabs)
        ? monitor.rateLimitedTabs.length
        : Object.keys(monitor.rateLimitedTabs || {}).length;
    const queuedCount = Array.isArray(status?.messageQueue) ? status.messageQueue.length : 0;
    const draining = !!monitor.queueDraining && queuedCount > 0;
    const proceedMsg = settings.proceedMessage || 'proceed';
    const pingMsg = settings.pingMessage || 'hi';

    if (active) {
        if (cycle.status === 'retrying') {
            return { kind: 'active', dueAt: cycle.retryAt || resetAt, note: cycle.detail || `Waiting to retry (attempt ${cycle.tries || 1})...` };
        }
        if (cycle.status === 'verifying') {
            return { kind: 'active', dueAt: cycle.retryAt || resetAt, note: cycle.detail || 'Verifying delivery without double-sending...' };
        }
        return { kind: 'active', dueAt: resetAt, note: cycle.detail || `Checking ${platformName} tabs...` };
    }
    if (draining) {
        return { kind: 'active', dueAt: resetAt, note: `Sending queued messages (${queuedCount} left, waiting for replies)...` };
    }
    if (!monitor.running) {
        return { kind: 'off', dueAt: null, note: queuedCount > 0 ? `Stopped — ${queuedCount} queued message${queuedCount === 1 ? '' : 's'} saved` : `Stopped — click Start or Sync to run ${platformName}'s 5h timer` };
    }
    if (resetAt === null) {
        return { kind: 'off', dueAt: null, note: 'No reset time set' };
    }
    if (resetAt <= now) {
        return { kind: 'due', dueAt: resetAt, note: 'Reset due — checking tabs shortly...' };
    }
    const note = queuedCount > 0
        ? `${queuedCount} queued message${queuedCount === 1 ? '' : 's'} → will send instead of "${pingMsg}"`
        : pausedCount > 0
            ? `${pausedCount} paused chat${pausedCount === 1 ? '' : 's'} waiting → will send "${proceedMsg}"`
            : `No paused chats → will send "${pingMsg}" to start the next 5h window`;
    return { kind: 'countdown', dueAt: resetAt, note };
}

export function countdownText(targetAt, now = Date.now()) {
    if (!Number.isFinite(targetAt)) return '—';
    const remaining = Math.max(0, Math.ceil((targetAt - now) / 1000));
    const days = Math.floor(remaining / 86400);
    const hours = Math.floor((remaining % 86400) / 3600);
    const minutes = Math.floor((remaining % 3600) / 60);
    const seconds = remaining % 60;
    const time = [hours, minutes, seconds].map(n => String(n).padStart(2, '0')).join(':');
    return days ? `${days}d ${time}` : time;
}
