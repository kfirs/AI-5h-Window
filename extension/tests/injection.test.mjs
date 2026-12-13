import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const bgSource = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const fnStart = bgSource.indexOf('function actOnPlatformTab(');
const fnEnd = bgSource.indexOf('\nchrome.runtime.onMessage.addListener');
const actSource = bgSource.slice(fnStart, fnEnd);

class FakeEl {
    constructor(tag, attrs = {}, text = '') {
        this.tagName = tag.toUpperCase();
        this.attrs = { ...attrs };
        this.children = [];
        this.parent = null;
        this.textContent = text;
        this.innerText = text;
        if (this.tagName === 'TEXTAREA' || this.tagName === 'INPUT') this.value = '';
        this.disabled = false;
        this._listeners = {};
        this._visible = true;
    }
    get className() { return this.attrs.class || ''; }
    getAttribute(k) { return k in this.attrs ? String(this.attrs[k]) : null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    append(child) { child.parent = this; this.children.push(child); return child; }
    getClientRects() { return this._visible ? [{ width: 100, height: 24 }] : []; }
    getBoundingClientRect() { return { left: 10, top: 10, width: 100, height: 24 }; }
    focus() {}
    addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
    dispatchEvent(ev) { for (const fn of this._listeners[ev.type] || []) fn(ev); }
    click() { this.dispatchEvent({ type: 'click' }); }
    matches(sel) {
        if (sel === ':disabled') return !!this.disabled;
        return matchesSelector(this, sel);
    }
    closest(selList) {
        let cur = this;
        while (cur) {
            if (matchesSelector(cur, selList)) return cur;
            cur = cur.parent;
        }
        return null;
    }
    querySelectorAll(selList) {
        const out = [];
        const walk = node => {
            for (const c of node.children) {
                if (matchesSelector(c, selList)) out.push(c);
                walk(c);
            }
        };
        walk(this);
        return out;
    }
    querySelector(selList) { return this.querySelectorAll(selList)[0] || null; }
}

function splitCombinators(sel) {
    const parts = [];
    let cur = '', inQuotes = false;
    for (let i = 0; i < sel.length; i++) {
        const ch = sel[i];
        if (ch === '"') inQuotes = !inQuotes;
        if (!inQuotes && (ch === ' ' || ch === '>')) {
            if (cur.trim()) parts.push(cur.trim());
            cur = '';
        } else {
            cur += ch;
        }
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
}

function matchSingle(el, sel) {
    sel = sel.trim();
    if (!sel) return false;
    const parts = splitCombinators(sel);
    if (parts.length > 1) {
        if (!matchSimple(el, parts[parts.length - 1])) return false;
        let cur = el.parent;
        for (let i = parts.length - 2; i >= 0; i--) {
            let found = false;
            while (cur) {
                if (matchSimple(cur, parts[i])) { found = true; cur = cur.parent; break; }
                cur = cur.parent;
            }
            if (!found) return false;
        }
        return true;
    }
    return matchSimple(el, parts[0]);
}

function matchSimple(el, token) {
    const tagMatch = token.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch && el.tagName !== tagMatch[1].toUpperCase()) return false;
    for (const [, id] of token.matchAll(/#([a-zA-Z0-9_-]+)/g)) {
        if (el.getAttribute('id') !== id) return false;
    }
    for (const [, cls] of token.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
        if (!el.className.split(/\s+/).includes(cls)) return false;
    }
    for (const [, attr, op, val, flags] of token.matchAll(/\[([a-zA-Z0-9_-]+)(?:([*^$]?=)"([^"]*)"(?:\s+(i))?)?\]/g)) {
        const actual = el.getAttribute(attr);
        if (actual === null) return false;
        if (op) {
            const a = flags === 'i' ? actual.toLowerCase() : actual;
            const v = flags === 'i' ? val.toLowerCase() : val;
            if (op === '=' && a !== v) return false;
            if (op === '*=' && !a.includes(v)) return false;
            if (op === '^=' && !a.startsWith(v)) return false;
            if (op === '$=' && !a.endsWith(v)) return false;
        }
    }
    return true;
}

function matchesSelector(el, selList) {
    return String(selList).split(',').some(part => matchSingle(el, part));
}

function runInjected(root, message, mode, platform, url = 'https://claude.ai/chat/1') {
    const doc = {
        querySelectorAll: s => root.querySelectorAll(s),
        querySelector: s => root.querySelector(s),
        createRange: () => ({ selectNodeContents() {} }),
        execCommand: (_cmd, _ui, text) => {
            const ed = root.querySelector('[contenteditable="true"]');
            if (ed) { ed.textContent = text; ed.innerText = text; return true; }
            return false;
        }
    };
    const ctx = vm.createContext({
        document: doc,
        window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) },
        location: { href: url, hostname: new URL(url).hostname, pathname: new URL(url).pathname },
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
        HTMLTextAreaElement: class {},
        HTMLInputElement: class {},
        InputEvent: class { constructor(t) { this.type = t; } },
        Event: class { constructor(t) { this.type = t; } },
        setTimeout: fn => fn(),
        Date, innerWidth: 1200, innerHeight: 800
    });
    const fn = vm.runInContext(`(${actSource})`, ctx);
    return fn(message, mode, platform);
}

test('Claude adapter detects 5-hour limit banner, submits "proceed" / "hi", and verifies delivery', async () => {
    const root = new FakeEl('body');
    const main = root.append(new FakeEl('main'));
    main.append(new FakeEl('div', { 'data-testid': 'user-message' }, 'Refactor auth'));
    const banner = main.append(new FakeEl('div', { role: 'alert' }, '5-hour limit reached - resets 4:30 PM'));
    const fieldset = main.append(new FakeEl('fieldset'));
    const editor = fieldset.append(new FakeEl('div', { class: 'ProseMirror', contenteditable: 'true', role: 'textbox' }));
    const sendBtn = fieldset.append(new FakeEl('button', { 'aria-label': 'Send Message' }));

    const scan = await runInjected(root, '', 'rate_limit_check', 'claude', 'https://claude.ai/code/session-1');
    assert.equal(scan.code, 'RATE_LIMITED');
    assert.match(scan.bannerText, /5-hour limit reached/i);
    assert.equal(scan.userMessageCount, 1);

    // After reset, banner clears and Send appends user message
    banner._visible = false;
    sendBtn.addEventListener('click', () => {
        const txt = editor.textContent;
        editor.textContent = '';
        editor.innerText = '';
        main.append(new FakeEl('div', { 'data-testid': 'user-message' }, txt));
    });
    const sent = await runInjected(root, 'proceed', 'proceed', 'claude', 'https://claude.ai/code/session-1');
    assert.equal(sent.code, 'SENT');

    const verified = await runInjected(root, 'proceed', 'verify', 'claude', 'https://claude.ai/code/session-1');
    assert.equal(verified.code, 'DELIVERY_CONFIRMED');
});

test('Gemini adapter detects rate limit banner, sends "hi" via .ql-editor and .send-button, and respects BUSY state', async () => {
    const root = new FakeEl('body');
    const main = root.append(new FakeEl('main'));
    const inputArea = main.append(new FakeEl('input-area-v2'));
    const rich = inputArea.append(new FakeEl('rich-textarea'));
    const editor = rich.append(new FakeEl('div', { class: 'ql-editor', contenteditable: 'true', role: 'textbox' }));
    const sendBtn = inputArea.append(new FakeEl('button', { class: 'send-button', 'aria-label': 'Send message' }));

    sendBtn.addEventListener('click', () => {
        const txt = editor.textContent;
        editor.textContent = '';
        editor.innerText = '';
        main.append(new FakeEl('user-query', {}, txt));
    });

    const sent = await runInjected(root, 'hi', 'ping', 'gemini', 'https://gemini.google.com/app/abc');
    assert.equal(sent.code, 'SENT');

    // While Gemini is generating (stop button visible), returns BUSY
    inputArea.append(new FakeEl('button', { class: 'stop-button', 'aria-label': 'Stop response' }));
    const busyRes = await runInjected(root, 'hi', 'ping', 'gemini', 'https://gemini.google.com/app/abc');
    assert.equal(busyRes.code, 'BUSY');
});

test('ChatGPT adapter ignores limit text inside conversation turns and confirms SENT cleanly', async () => {
    const root = new FakeEl('body');
    const main = root.append(new FakeEl('main'));
    const turn = main.append(new FakeEl('div', { 'data-message-author-role': 'assistant' }));
    turn.append(new FakeEl('div', { role: 'alert' }, '5-hour limit reached - resets 4:30 PM'));
    const form = main.append(new FakeEl('form', { 'data-chatgpt-composer': 'true' }));
    const editor = form.append(new FakeEl('div', { id: 'prompt-textarea', contenteditable: 'true' }));
    const sendBtn = form.append(new FakeEl('button', {
        'data-testid': 'send-button',
        'aria-label': 'Send prompt',
        class: 'composer-submit-btn disabled:bg-[#D7D7D7] disabled:text-[#f4f4f4] disabled:pointer-events-none'
    }));

    const scan = await runInjected(root, '', 'rate_limit_check', 'chatgpt', 'https://chatgpt.com/c/1');
    assert.equal(scan.code, 'NOT_RATE_LIMITED');

    let sendClicks = 0;
    sendBtn.addEventListener('click', () => {
        sendClicks++;
        editor.textContent = '';
        editor.innerText = '';
    });
    const sent = await runInjected(root, 'hi', 'ping', 'chatgpt', 'https://chatgpt.com/c/1');
    assert.equal(sent.code, 'SENT');
    assert.equal(sendClicks, 1);
});

test('Gemini / Antigravity adapter ignores "Send feedback", detects quota banners, and supports Enter fallback', async () => {
    const root = new FakeEl('body');
    const header = root.append(new FakeEl('header'));
    let feedbackClicks = 0;
    const feedbackBtn = header.append(new FakeEl('button', { 'aria-label': 'Send feedback' }));
    feedbackBtn.addEventListener('click', () => { feedbackClicks++; });

    const main = root.append(new FakeEl('main'));
    const quotaBanner = main.append(new FakeEl('div', { role: 'alert' }, 'Model quota limit reached — quota refreshes at 5:15 PM'));
    const composerWrap = main.append(new FakeEl('div', { class: 'chat-composer' }));
    const textarea = composerWrap.append(new FakeEl('textarea', { placeholder: 'Ask anything' }));

    const scan = await runInjected(root, '', 'rate_limit_check', 'gemini', 'https://antigravity.google.com/remote/8445b243');
    assert.equal(scan.code, 'RATE_LIMITED');
    assert.match(scan.bannerText, /quota/i);

    // Clear banner; no send button present -> must NOT click "Send feedback", must submit via Enter
    quotaBanner._visible = false;
    let submittedText = '';
    textarea.addEventListener('keydown', ev => {
        if (ev.key === 'Enter') {
            submittedText = textarea.value;
            textarea.value = '';
        }
    });

    const sentViaEnter = await runInjected(root, 'hi', 'ping', 'gemini', 'https://antigravity.google.com/remote/8445b243');
    assert.equal(sentViaEnter.code, 'SENT');
    assert.equal(submittedText, 'hi');
    assert.equal(feedbackClicks, 0);

    // If a Send button exists but click does not submit, Enter fallback kicks in cleanly
    const brokenSendBtn = composerWrap.append(new FakeEl('button', { 'aria-label': 'Send message' }));
    let brokenClicks = 0;
    brokenSendBtn.addEventListener('click', () => { brokenClicks++; });
    submittedText = '';

    const sentAfterFallback = await runInjected(root, 'proceed', 'proceed', 'gemini', 'https://antigravity.google.com/remote/8445b243');
    assert.equal(sentAfterFallback.code, 'SENT');
    assert.equal(brokenClicks, 1);
    assert.equal(submittedText, 'proceed');
    assert.equal(feedbackClicks, 0);
});

test('NO_COMPOSER returns rich debug diagnostics and chat composers mentioning "search" are not rejected', async () => {
    // 1. Page with only a hidden textarea -> returns NO_COMPOSER with diagnostic debug string
    const emptyRoot = new FakeEl('body');
    const hiddenTa = emptyRoot.append(new FakeEl('textarea', { id: 'hidden-box', placeholder: 'Hidden' }));
    hiddenTa._visible = false;
    const missing = await runInjected(emptyRoot, 'hi', 'ping', 'chatgpt', 'https://chatgpt.com/settings');
    assert.equal(missing.code, 'NO_COMPOSER');
    assert.match(missing.debug, /url=chatgpt\.com\/settings/);
    assert.match(missing.debug, /editables=1\[textarea#hidden-box\[ph="Hidden"\]\(hidden\)\]/);

    // 2. ChatGPT composer in Search mode ("Search the web") must still be found and submitted
    const chatRoot = new FakeEl('body');
    const form = chatRoot.append(new FakeEl('form', { 'data-chatgpt-composer': 'true' }));
    const editor = form.append(new FakeEl('div', { id: 'prompt-textarea', contenteditable: 'true', 'data-placeholder': 'Search the web' }));
    const sendBtn = form.append(new FakeEl('button', { 'data-testid': 'send-button', 'aria-label': 'Send prompt' }));
    sendBtn.addEventListener('click', () => { editor.textContent = ''; editor.innerText = ''; });

    const sent = await runInjected(chatRoot, 'hi', 'ping', 'chatgpt', 'https://chatgpt.com/c/search-mode');
    assert.equal(sent.code, 'SENT');
});

test('ChatGPT detects plain Tailwind rate-limit banner above <form> while ignoring <nav> sidebar titles', async () => {
    const root = new FakeEl('body');
    const nav = root.append(new FakeEl('nav'));
    nav.append(new FakeEl('div', {}, '5-hour limit reached - resets 4:30 PM'));
    const main = root.append(new FakeEl('main'));
    const thread = main.append(new FakeEl('div', { id: 'thread-bottom-container' }));
    const form = thread.append(new FakeEl('form', { 'data-chatgpt-composer': 'true' }));
    form.append(new FakeEl('div', { id: 'prompt-textarea', contenteditable: 'true' }));

    // Only sidebar nav has limit text -> must NOT false-positive
    const clean = await runInjected(root, '', 'rate_limit_check', 'chatgpt', 'https://chatgpt.com/c/123');
    assert.equal(clean.code, 'NOT_RATE_LIMITED');

    // Plain Tailwind banner div above <form> (no role="alert", no class*="limit") -> MUST detect RATE_LIMITED
    const banner = new FakeEl('div', { class: 'flex items-center rounded-2xl border px-4 py-3 text-sm' },
        "You've reached the current usage cap for GPT-5. You can continue with the default model now, or try again after 19:30.");
    thread.append(banner);

    const limited = await runInjected(root, '', 'rate_limit_check', 'chatgpt', 'https://chatgpt.com/c/123');
    assert.equal(limited.code, 'RATE_LIMITED');
    assert.match(limited.bannerText, /usage cap.*19:30/i);
});

test('Multi-line prompts tolerate ProseMirror double newlines and 0x0 stop buttons do not trigger BUSY', async () => {
    const root = new FakeEl('body');
    const main = root.append(new FakeEl('main'));
    // Zero-size collapsed stop button left in DOM should NOT be considered visible
    const ghostStop = main.append(new FakeEl('button', { 'data-testid': 'stop-button', 'aria-label': 'Stop generating' }));
    ghostStop.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });

    const form = main.append(new FakeEl('form', { 'data-chatgpt-composer': 'true' }));
    const editor = form.append(new FakeEl('div', { id: 'prompt-textarea', contenteditable: 'true' }));
    const sendBtn = form.append(new FakeEl('button', { 'data-testid': 'send-button', 'aria-label': 'Send prompt' }));

    // Simulate ProseMirror turning "Line 1\nLine 2" into two <p> tags whose innerText is "Line 1\n\nLine 2"
    const doc = {
        querySelectorAll: s => root.querySelectorAll(s),
        querySelector: s => root.querySelector(s),
        createRange: () => ({ selectNodeContents() {} }),
        execCommand: (_cmd, _ui, text) => {
            const expanded = text.replace(/\n/g, '\n\n');
            editor.textContent = expanded;
            editor.innerText = expanded;
            return true;
        }
    };
    sendBtn.addEventListener('click', () => {
        editor.textContent = '';
        editor.innerText = '';
        main.append(new FakeEl('div', { 'data-message-author-role': 'user' }, 'Line 1\n\nLine 2'));
    });

    const ctx = vm.createContext({
        document: doc,
        window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) },
        location: { href: 'https://chatgpt.com/c/multi', hostname: 'chatgpt.com', pathname: '/c/multi' },
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
        HTMLTextAreaElement: class {},
        HTMLInputElement: class {},
        InputEvent: class { constructor(t) { this.type = t; } },
        Event: class { constructor(t) { this.type = t; } },
        setTimeout: fn => fn(),
        Date, innerWidth: 1200, innerHeight: 800
    });
    const fn = vm.runInContext(`(${actSource})`, ctx);
    const res = await fn('Line 1\nLine 2', 'queued', 'chatgpt');
    assert.equal(res.code, 'SENT');
});

test('Detects deeply nested banners (>12 levels), ChatGPT turn-level error cards, and Continue generating buttons', async () => {
    // 1. Deeply nested plain Tailwind banner (13 divs inside <main>)
    const deepRoot = new FakeEl('body');
    let cur = deepRoot.append(new FakeEl('main'));
    for (let i = 0; i < 13; i++) cur = cur.append(new FakeEl('div', { class: 'flex' }));
    cur.append(new FakeEl('div', { class: 'rounded-xl' }, 'You hit your Plus plan limit. Resets at 21:00.'));
    const deepRes = await runInjected(deepRoot, '', 'rate_limit_check', 'chatgpt', 'https://chatgpt.com/c/deep');
    assert.equal(deepRes.code, 'RATE_LIMITED');

    // 2. ChatGPT rate-limit error card inside <article data-testid="conversation-turn-8"> (outside [data-message-author-role])
    const turnRoot = new FakeEl('body');
    const turnMain = turnRoot.append(new FakeEl('main'));
    const article = turnMain.append(new FakeEl('article', { 'data-testid': 'conversation-turn-8' }));
    article.append(new FakeEl('div', { 'data-message-author-role': 'assistant' }, 'Working on step 3...'));
    article.append(new FakeEl('div', { class: 'border-red-500' }, "You've reached our limit of messages per hour. Try again in 2 hours."));
    const turnRes = await runInjected(turnRoot, '', 'rate_limit_check', 'chatgpt', 'https://chatgpt.com/c/turn');
    assert.equal(turnRes.code, 'RATE_LIMITED');

    // 3. Interrupted chat showing "Continue generating" button -> detected as paused so it sends "proceed" instead of "hi"
    const contRoot = new FakeEl('body');
    const contMain = contRoot.append(new FakeEl('main'));
    contMain.append(new FakeEl('button', { 'aria-label': 'Continue generating', title: 'Continue generating' }, 'Continue generating'));
    const contRes = await runInjected(contRoot, '', 'rate_limit_check', 'chatgpt', 'https://chatgpt.com/c/stopped');
    assert.equal(contRes.code, 'RATE_LIMITED');
});

test('Matches multi-attribute Stop/Send buttons, multi-paragraph verify bubbles, Shadow DOM quota banners, and ping RATE_LIMITED', async () => {
    // 1. Multi-paragraph user message bubble with avatar initials + Edit button confirms in verify mode
    const verifyRoot = new FakeEl('body');
    const vMain = verifyRoot.append(new FakeEl('main'));
    const bubble = vMain.append(new FakeEl('div', { 'data-testid': 'user-message' }));
    bubble.append(new FakeEl('span', {}, 'KF'));
    bubble.append(new FakeEl('p', {}, 'Step 1: audit the auth service'));
    bubble.append(new FakeEl('p', {}, 'Step 2: add regression tests'));
    bubble.append(new FakeEl('button', {}, 'Edit'));
    bubble.innerText = 'KF\nStep 1: audit the auth service\n\nStep 2: add regression tests\nEdit';
    bubble.textContent = bubble.innerText;

    const vRes = await runInjected(verifyRoot, 'Step 1: audit the auth service\nStep 2: add regression tests', 'verify', 'claude', 'https://claude.ai/chat/v1');
    assert.equal(vRes.code, 'DELIVERY_CONFIRMED');

    // 2. Shadow DOM banner ("You have no messages remaining" / "Resource has been exhausted") + ping mode reports RATE_LIMITED when composer is missing
    const shadowBody = new FakeEl('body');
    const host = shadowBody.append(new FakeEl('chat-app'));
    const shadow = new FakeEl('shadow-root');
    host.shadowRoot = shadow;
    const sMain = shadow.append(new FakeEl('main'));
    sMain.append(new FakeEl('div', { class: 'callout-card' }, 'Resource has been exhausted (e.g. check quota). Resets in 2 hours.'));
    // Non-text file input must NOT be mistaken for a chat composer
    sMain.append(new FakeEl('input', { type: 'file', 'aria-label': 'Ask anything attachment' }));

    const pingLocked = await runInjected(shadowBody, 'hi', 'ping', 'gemini', 'https://antigravity.google.com/remote/abc');
    assert.equal(pingLocked.code, 'RATE_LIMITED');
    assert.match(pingLocked.bannerText, /resource has been exhausted/i);

    // 3. Icon send button with both aria-label, title, and ligature text ("arrow_upward") + Stop button with aria-label & text
    const iconRoot = new FakeEl('body');
    const iMain = iconRoot.append(new FakeEl('main'));
    const wrap = iMain.append(new FakeEl('div', { class: 'composer-box' }));
    const ta = wrap.append(new FakeEl('textarea', { placeholder: 'Type prompt' }));
    const sendIconBtn = wrap.append(new FakeEl('button', { title: 'Submit' }, 'arrow_upward'));
    let clicked = 0;
    sendIconBtn.addEventListener('click', () => { clicked++; ta.value = ''; });

    const iconSent = await runInjected(iconRoot, 'hi', 'ping', 'gemini', 'https://antigravity.google.com/remote/abc');
    assert.equal(iconSent.code, 'SENT');
    assert.equal(clicked, 1);

    wrap.append(new FakeEl('button', { 'aria-label': 'Stop response' }, 'Stop'));
    const busyMultiAttr = await runInjected(iconRoot, 'hi', 'ping', 'gemini', 'https://antigravity.google.com/remote/abc');
    assert.equal(busyMultiAttr.code, 'BUSY');
});

test('Async Lexical editor (Antigravity) inserts exactly once without duplicating text and reports debug on un-clearable drafts', async () => {
    const root = new FakeEl('body');
    const main = root.append(new FakeEl('main'));
    const wrap = main.append(new FakeEl('div', { class: 'chat-composer' }));
    const editor = wrap.append(new FakeEl('div', { 'data-lexical-editor': 'true', contenteditable: 'true', role: 'textbox' }));
    const sendBtn = wrap.append(new FakeEl('button', { 'aria-label': 'Send message' }));

    let submitted = '';
    let insertCount = 0;
    let canDelete = true;
    // Simulate Lexical: updates DOM asynchronously in a microtask and APPENDS if multiple write strategies fire!
    const appendAsync = text => {
        insertCount++;
        Promise.resolve().then(() => {
            editor.textContent = (editor.textContent || '') + text;
            editor.innerText = editor.textContent;
        });
    };
    editor.addEventListener('beforeinput', ev => {
        if (ev.inputType === 'deleteContentBackward' && canDelete) {
            Promise.resolve().then(() => { editor.textContent = ''; editor.innerText = ''; });
        } else if (ev.inputType === 'insertText' && ev.data) {
            appendAsync(ev.data);
        }
    });
    editor.addEventListener('paste', ev => {
        const text = ev.clipboardData?.getData('text/plain') || '';
        if (text) appendAsync(text);
    });
    sendBtn.addEventListener('click', () => {
        submitted = editor.textContent;
        editor.textContent = '';
        editor.innerText = '';
    });

    const doc = {
        querySelectorAll: s => root.querySelectorAll(s),
        querySelector: s => root.querySelector(s),
        createRange: () => ({ selectNodeContents() {} }),
        dispatchEvent: () => {},
        execCommand: (cmd, _ui, text) => {
            if (cmd === 'delete') {
                if (canDelete) Promise.resolve().then(() => { editor.textContent = ''; editor.innerText = ''; });
                return canDelete;
            }
            if (cmd === 'insertText') {
                appendAsync(text);
                return true;
            }
            return false;
        }
    };
    class FakeDT {
        constructor() { this._map = {}; }
        setData(k, v) { this._map[k] = v; }
        getData(k) { return this._map[k] || ''; }
    }
    const ctx = vm.createContext({
        document: doc,
        window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) },
        location: { href: 'https://antigravity.google.com/remote/97c55ca1', hostname: 'antigravity.google.com', pathname: '/remote/97c55ca1' },
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
        HTMLTextAreaElement: class {},
        HTMLInputElement: class {},
        InputEvent: class { constructor(t, init = {}) { this.type = t; this.inputType = init.inputType; this.data = init.data; } },
        ClipboardEvent: class { constructor(t, init = {}) { this.type = t; this.clipboardData = init.clipboardData; } },
        DataTransfer: FakeDT,
        Event: class { constructor(t) { this.type = t; } },
        setTimeout: fn => Promise.resolve().then(fn),
        Date, innerWidth: 1200, innerHeight: 800
    });
    const fn = vm.runInContext(`(${actSource})`, ctx);

    // 1. Pre-populate leftover draft text -> must clear it cleanly, then insert EXACTLY ONCE (never 2x/3x!)
    editor.textContent = 'stale leftover draft';
    editor.innerText = 'stale leftover draft';
    const msg = 'proceed and fix codex code review comments in pr 75';
    const res = await fn(msg, 'proceed', 'gemini');
    assert.equal(res.code, 'SENT');
    assert.equal(insertCount, 1);
    assert.equal(submitted, msg);

    // 2. If editor refuses to clear existing user draft -> MUST return WRITE_FAILED with debug & NEVER append a duplicate!
    canDelete = false;
    insertCount = 0;
    editor.textContent = 'user is typing something else';
    editor.innerText = 'user is typing something else';
    const blocked = await fn(msg, 'proceed', 'gemini');
    assert.equal(blocked.code, 'WRITE_FAILED');
    assert.equal(insertCount, 0);
    assert.equal(editor.textContent, 'user is typing something else');
    assert.match(blocked.debug, /draft="user is typing something else"/);
});
