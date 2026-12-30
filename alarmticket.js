// ==UserScript==
// @name         Zendesk Open Alert 4.0
// @namespace    zendesk-open-alert
// @version      4.0.0
// @description  Open monitoring, reminders, elapsed time, audio and desktop notifications
// @match        https://opspot.zendesk.com/agent/*
// @run-at       document-idle
// @noframes
// @grant        GM_notification
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

(() => {
    'use strict';

    const INTERVAL = 20000;
    const DELAY_WARNING = 45000;
    const STARTED = Date.now();
    const HOST_ID = 'zd-open-alert-v4';
    const SETTINGS_KEY = 'zd-open-alert-v4-settings';
    if (document.getElementById(HOST_ID)) return;

    const defaults = { volume: 75, reminder: true, minutes: 5, repeat: false, desktop: true };
    let settings = { ...defaults };
    try {
        settings = { ...defaults, ...GM_getValue(SETTINGS_KEY, {}) };
    } catch (error) {
        console.warn('[Zendesk Open Alert] Settings read:', error);
    }
    const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || min));
    settings.volume = clamp(settings.volume, 0, 100);
    settings.minutes = clamp(settings.minutes, 1, 120);

    const states = new Map();
    let observed = new Map();
    let initialized = false;
    let lastCheck = 0;
    let lastBackground = 0;
    let lastAlert = '';
    let lastError = '';
    let lastGap = 0;
    let checks = 0;
    let backgroundChecks = 0;
    let unresolvedSince = 0;
    let popupError = '';
    let warning = '';
    let warned = new Set();
    let scanTimer = null;
    let scanning = false;
    let audio = null;
    let soundActivated = false;
    let processing = false;
    let queue = [];

    const statuses = 'new|open|pending|on[- ]hold|hold|solved|closed';
    const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();
    const canonical = value => {
        const match = normalize(value).match(new RegExp('^(?:status(?:\\s+category)?\\s*[:–-]?\\s*)?(' + statuses + ')$', 'i'));
        if (!match) return null;
        const s = match[1].toLowerCase().replace(/ /g, '-');
        return s === 'hold' ? 'on-hold' : s;
    };
    const ticketId = link => (link?.getAttribute('href') || '').match(/\/agent\/tickets\/(\d+)(?:[/?#]|$)/)?.[1] || null;
    const routeId = () => location.pathname.match(/\/agent\/tickets\/(\d+)(?:\/|$)/)?.[1] || null;
    const nowText = value => value ? new Date(value).toLocaleTimeString('uk-UA') : '—';
    const elapsed = ms => {
        const seconds = Math.max(0, Math.floor(ms / 1000));
        const h = Math.floor(seconds / 3600);
        const m = Math.floor(seconds % 3600 / 60);
        const s = seconds % 60;
        return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(s).padStart(2, '0');
    };
    function storeSettings() {
        try { GM_setValue(SETTINGS_KEY, settings); }
        catch (error) { console.warn('[Zendesk Open Alert] Settings save:', error); }
    }

    function visible(el) {
        if (!el || el.closest('#' + HOST_ID + ', [hidden], [aria-hidden="true"]') || !el.getClientRects().length) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.display !== 'none';
    }
    function readStatus(el) {
        if (!el) return null;
        for (const value of [el.getAttribute('data-status'), el.getAttribute('aria-label'),
            el.getAttribute('title'), el.textContent]) {
            const status = canonical(value);
            if (status) return status;
        }
        return null;
    }
    function isRed(color) {
        const m = String(color).match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
        if (!m) return false;
        const [, r, g, b] = m.map(Number);
        return r > 110 && r > g * 1.35 && r > b * 1.2;
    }
    function redBadge(el) {
        for (let i = 0; i < 3 && el; ++i, el = el.parentElement) {
            const s = getComputedStyle(el);
            if ([s.color, s.backgroundColor, s.borderColor, s.fill].some(isRed)) return true;
        }
        return false;
    }
    function statusMeta(el) {
        return ['data-test-id', 'data-testid', 'data-status', 'aria-label', 'title', 'class']
            .map(name => el.getAttribute(name) || '').join(' ');
    }
    function scoredStatus(root, strict = false, detail = false) {
        if (!root || !visible(root)) return null;
        const candidates = [];
        for (const el of [root, ...root.querySelectorAll('span, button, div, td, [data-status], [aria-label], [title]')]) {
            if (el.children.length > 3 || !visible(el) ||
                el.closest('[contenteditable="true"], textarea, [role="menu"], [role="listbox"]') ||
                (detail && el.closest('tr, [role="row"], a[href*="/agent/tickets/"]'))) continue;
            const status = readStatus(el);
            if (!status) continue;
            const meta = statusMeta(el);
            const marked = /status|badge|pill/i.test(meta);
            const red = status === 'open' && redBadge(el);
            if (strict && !marked && !red && !el.hasAttribute('data-status')) continue;
            let score = (marked ? 10 : 0) + (el.hasAttribute('data-status') ? 20 : 0)
                + (red ? 15 : 0) + (el.children.length === 0 ? 2 : 0);
            candidates.push({ status, score });
        }
        candidates.sort((a, b) => b.score - a.score);
        if (candidates.length > 1 && candidates[0].score === candidates[1].score &&
            candidates[0].status !== candidates[1].status) return null;
        return candidates[0]?.status || null;
    }

    function collectList(result) {
        const rows = new Map();
        for (const link of document.querySelectorAll('a[href*="/agent/tickets/"]')) {
            const id = ticketId(link);
            const row = link.closest('tr, [role="row"], [data-ticket-id]');
            if (!id || !row || !visible(row) || !visible(link)) continue;
            if (!rows.has(row)) rows.set(row, new Set());
            rows.get(row).add(id);
        }
        for (const [row, ids] of rows) {
            if (ids.size !== 1) continue;
            const id = [...ids][0];
            const table = row.closest('table, [role="grid"], [role="table"]');
            let status = null;
            if (table) {
                const header = [...table.querySelectorAll('tr, [role="row"]')].find(r =>
                    [...r.querySelectorAll('th, [role="columnheader"]')].some(c =>
                        /^(ticket )?status$/i.test(normalize(c.textContent))));
                if (header) {
                    const columns = [...header.querySelectorAll('th, [role="columnheader"]')];
                    const index = columns.findIndex(c => /^(ticket )?status$/i.test(normalize(c.textContent)));
                    const cell = [...row.querySelectorAll(':scope > td, :scope > [role="cell"], :scope > [role="gridcell"]')][index];
                    if (cell) status = readStatus(cell) || scoredStatus(cell);
                }
            }
            if (!status) status = scoredStatus(row, true);
            // Compatibility with layouts where the status has no semantic attributes.
            if (!status) {
                for (const cell of row.querySelectorAll(':scope > td, :scope > [role="cell"], :scope > [role="gridcell"]')) {
                    if (cell.querySelector('a[href*="/agent/tickets/"]')) continue;
                    if (readStatus(cell)) { status = readStatus(cell); break; }
                }
            }
            if (status) result.set(id, status);
        }
        return rows.size;
    }

    // Look for a status explicitly coupled to the ticket number, such as
    // "Open Incident #12345". Never use "Submit as Open".
    function headerStatus(id) {
        const candidates = document.querySelectorAll('header, h1, h2, h3, span, div, [aria-label], [title]');
        const pattern = new RegExp('^(' + statuses + ')\\s*(?:(?:incident|problem|question|task|ticket)\\s*)?#\\s*' + id + '(?:\\s*\\([^)]*\\))?$', 'i');
        for (const el of candidates) {
            if (el.children.length > 5) continue;
            for (const value of [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent]) {
                if (!value || value.length > 100) continue;
                const match = normalize(value).match(pattern);
                if (match && visible(el) &&
                    !el.closest('tr, [role="row"], [contenteditable="true"], [role="tooltip"]')) return canonical(match[1]);
            }
        }
        return null;
    }
    function collectCurrent(result) {
        const id = routeId();
        if (!id) return true;
        let status = headerStatus(id);
        if (status) { result.set(id, status); return true; }

        const selectors = [
            '[data-test-id*="ticket-header"]', '[data-testid*="ticket-header"]',
            '[data-test-id*="ticket-status"]', '[data-testid*="ticket-status"]',
            '[data-test-id*="ticket-pane"]', '[data-testid*="ticket-pane"]',
            'main', '[role="main"]'
        ];
        const numberPattern = new RegExp('#\\s*' + id + '(?!\\d)');
        // Require the matching ticket number in the surrounding ticket header/pane.
        // This also avoids attributing a stale badge to the next SPA route.
        for (const selector of selectors) {
            for (const root of document.querySelectorAll(selector)) {
                if (!visible(root) || root.closest('tr, [role="row"]')) continue;
                let scope = root;
                let matching = false;
                for (let level = 0; scope && level < 4; ++level, scope = scope.parentElement) {
                    if (scope === document.body) break;
                    const text = normalize(scope.innerText);
                    if (numberPattern.test(text.slice(0, 1000))) { matching = true; break; }
                }
                if (!matching) continue;
                status = readStatus(root) || scoredStatus(root, true, true);
                if (status) { result.set(id, status); return true; }
            }
        }
        return result.has(id);
    }

    // Alerts and desktop banners. Only the ticket number is included.
    function popup(title, text, force = false) {
        if (!force && !settings.desktop) return;
        try {
            if (typeof GM_notification !== 'function') throw new Error('GM_notification недоступний');
            GM_notification({ title, text, timeout: 2000, silent: true, highlight: false });
            popupError = '';
        } catch (error) {
            popupError = 'Системний банер недоступний: ' + error.message;
            console.warn('[Zendesk Open Alert]', popupError);
        }
    }
    function soundReady() { return soundActivated && audio?.state === 'running'; }
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    function playMelody() {
        if (!soundReady()) return false;
        try {
            const notes = [659, 880, 1047, 880, 1319]; // original v3 melody
            const start = audio.currentTime;
            const peak = 0.4 * settings.volume / 100;
            // Zero volume intentionally makes the melody silent.
            if (peak === 0) return true;
            notes.forEach((frequency, index) => {
                const oscillator = audio.createOscillator();
                const gain = audio.createGain();
                const t = start + index * 0.27;
                oscillator.type = 'sine';
                oscillator.frequency.value = frequency;
                gain.gain.setValueAtTime(0, t);
                gain.gain.linearRampToValueAtTime(peak, t + 0.025);
                gain.gain.exponentialRampToValueAtTime(Math.min(0.001, peak), t + 0.25);
                oscillator.connect(gain);
                gain.connect(audio.destination);
                oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
                oscillator.start(t);
                oscillator.stop(t + 0.26);
            });
            return true;
        } catch (error) {
            console.warn('[Zendesk Open Alert] Audio:', error);
            return false;
        }
    }
    async function playQueue() {
        if (processing || !soundReady()) return;
        processing = true;
        try {
            while (queue.length && soundReady()) {
                const next = queue[0];
                if (next.type === 'reminder' && observed.get(next.id) !== 'open') { queue.shift(); continue; }
                if (!playMelody()) break;
                queue.shift();
                await sleep(1550);
            }
        } finally {
            processing = false;
            render();
        }
    }
    async function activateSound(test = true) {
        try {
            if (!audio) {
                const Audio = window.AudioContext || window.webkitAudioContext;
                if (!Audio) throw new Error('AudioContext недоступний');
                audio = new Audio();
                audio.addEventListener('statechange', () => { health(); render(); playQueue(); });
            }
            await audio.resume();
            soundActivated = audio.state === 'running';
            if (test && soundActivated) queue.unshift({ type: 'test' });
            health();
            render();
            playQueue();
        } catch (error) {
            console.warn('[Zendesk Open Alert] Audio activation:', error);
            soundActivated = false;
            render();
        }
    }
    function alertTicket(id, type, state) {
        lastAlert = (type === 'reminder' ? 'Нагадування' : type === 'reopen' ? 'Знову Open' : 'Новий Open') +
            ' #' + id + ' · ' + nowText(Date.now());
        queue.push({ id, type });
        popup(type === 'reminder' ? 'Zendesk · Нагадування' : 'Zendesk · Open',
            '#' + id + (type === 'reminder' ? ' · Open ' + elapsed(Date.now() - state.openedAt) :
                type === 'reopen' ? ' · Знову відкритий' : ' · Новий тікет'));
        console.info('[Zendesk Open Alert]', type, '#' + id);
        playQueue();
    }

    function applyStatuses(tickets, time, baseline) {
        observed = tickets;
        for (const [id, status] of tickets) {
            const previous = states.get(id);
            if (status === 'open') {
                if (previous?.status !== 'open') {
                    const state = { status, openedAt: time, seenAt: time, reminders: 0, lastReminder: 0 };
                    states.set(id, state);
                    if (!baseline) alertTicket(id, previous ? 'reopen' : 'new', state);
                } else {
                    previous.seenAt = time;
                }
            } else {
                states.set(id, { status, openedAt: 0, seenAt: time, reminders: 0, lastReminder: 0 });
            }
        }
        // Absence is NOT a closed status. Do not reset an unseen ticket or
        // send reminders using an unconfirmed, off-screen status.
        for (const [id, state] of states) {
            if (!settings.reminder || tickets.get(id) !== 'open') continue;
            if (!settings.repeat && state.reminders > 0) continue;
            const from = state.lastReminder || state.openedAt;
            if (time - from >= settings.minutes * 60000) {
                state.lastReminder = time;
                state.reminders++;
                alertTicket(id, 'reminder', state);
            }
        }
    }

    function scan() {
        if (scanning) return;
        scanning = true;
        const time = Date.now();
        try {
            const tickets = new Map();
            const rows = collectList(tickets);
            const currentOK = collectCurrent(tickets);
            // Detect a parser problem without interpreting absence as closure.
            const unresolved = !currentOK || (rows > 0 && tickets.size === 0);
            if (unresolved) unresolvedSince ||= time;
            else unresolvedSince = 0;
            if (!initialized) {
                applyStatuses(tickets, time, true);
                // Give Zendesk's initial render a short grace period if empty.
                if (tickets.size || time - STARTED >= 3000) initialized = true;
            } else {
                applyStatuses(tickets, time, false);
            }
            if (lastCheck) lastGap = time - lastCheck;
            lastCheck = time;
            lastError = '';
            checks++;
            if (document.hidden) { lastBackground = time; backgroundChecks++; }
        } catch (error) {
            lastError = error.message || String(error);
            console.warn('[Zendesk Open Alert] Scan:', error);
        } finally {
            scanning = false;
            health();
            render();
            playQueue();
        }
    }
    function scheduleScan() {
        if (scanTimer !== null) return;
        scanTimer = setTimeout(() => {
            scanTimer = null;
            scan();
        }, 650);
    }

    function health() {
        const time = Date.now();
        const issues = [];
        if (lastError) issues.push(['scan', 'Помилка перевірки']);
        if (time - (lastCheck || STARTED) > DELAY_WARNING) issues.push(['late', 'Перевірки затримуються']);
        if (lastGap > DELAY_WARNING) issues.push(['gap', 'Була затримка перевірки ' + Math.round(lastGap / 1000) + ' с']);
        if (unresolvedSince && time - unresolvedSince >= DELAY_WARNING) issues.push(['parser', 'Не вдалося прочитати статус тікета']);
        if (soundActivated && !soundReady()) issues.push(['audio', 'Аудіо призупинено']);
        if (popupError) issues.push(['popup', popupError]);
        warning = issues.map(x => x[1]).join(' · ');
        const active = new Set(issues.map(x => x[0]));
        for (const [key, message] of issues) {
            if (!warned.has(key)) {
                console.warn('[Zendesk Open Alert] Health:', message);
                if (key !== 'popup') popup('Zendesk · Перевір моніторинг', message);
            }
        }
        warned = active;
    }

    // Compact isolated UI, no changes to Zendesk ticket controls.
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;left:16px;bottom:20px;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
        <style>
        :host { all: initial; font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
        * { box-sizing:border-box; }
        button,input { font:inherit; }
        button { cursor:pointer; }
        #bell { width:38px;height:38px;border:1px solid #a9b5b0;border-radius:50%;background:#fff;
          box-shadow:0 2px 6px #0003;font-size:19px;padding:0;display:grid;place-items:center;position:relative; }
        #bell[data-state="ok"] { background:#36a269;border-color:#36a269; }
        #bell[data-state="warn"] { background:#f0b849;border-color:#e2a731; }
        #count { position:absolute;right:-4px;top:-4px;min-width:15px;height:15px;background:#bd272b;color:white;border-radius:12px;
          padding:0 3px;font:700 10px/15px sans-serif; }
        #count[hidden],#panel[hidden] { display:none !important; }
        #panel { position:absolute;bottom:48px;left:0;width:320px;max-width:calc(100vw - 35px);max-height:calc(100vh - 95px);
          overflow:auto;background:#fff;color:#1f2c28;border:1px solid #d8e2de;border-radius:12px;
          padding:14px;box-shadow:0 8px 28px #0003;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
        .head,.row,.actions,.ticket { display:flex;align-items:center;justify-content:space-between;gap:8px; }
        .head { margin-bottom:9px; }
        h2 { font-size:14px;margin:0;font-weight:700; }
        .dismiss { border:0;background:transparent;color:#43574c;font-size:20px;line-height:20px; }
        #health { color:#21643e;background:#edf8f1;border-radius:7px;padding:8px;margin:8px 0;font-weight:600;overflow-wrap:anywhere; }
        #health[data-warn="true"] { color:#815108;background:#fff5dd; }
        #diag { color:#4e6257;font-size:11px;white-space:pre-line;line-height:1.5;overflow-wrap:anywhere; }
        .section { border-top:1px solid #e4eae7;margin:11px 0 0;padding-top:10px; }
        .label { font-weight:600;margin:0 0 7px; }
        .row { margin:8px 0; }
        input[type="range"] { width:132px;accent-color:#16865b; }
        input[type="checkbox"] { accent-color:#16865b;width:15px;height:15px; }
        input[type="number"] { width:62px;border:1px solid #b8c7bf;border-radius:5px;padding:4px; }
        .actions { flex-wrap:wrap;margin-top:9px;justify-content:flex-start; }
        .action { border:1px solid #bbd3c4;border-radius:6px;background:#f2faf5;color:#145935;padding:6px 9px;font-weight:600; }
        .action:hover { background:#e0f4e8; }
        #tickets { display:grid;gap:4px;max-height:160px;overflow:auto; }
        .ticket { background:#f5f7f6;border-radius:6px;padding:6px 8px;font-variant-numeric:tabular-nums; }
        .ticket strong { color:#b4232c; }
        .muted { color:#60736a;font-size:11px; }
        #lastAlert { overflow-wrap:anywhere; }
        </style>
        <button id="bell" type="button" aria-label="Zendesk Open Alert"><span id="icon">🔕</span><span id="count" hidden></span></button>
        <section id="panel" hidden aria-label="Налаштування Zendesk Open Alert">
          <div class="head"><h2>Zendesk Open Alert 4.0</h2><button class="dismiss" id="close" type="button" aria-label="Закрити">×</button></div>
          <div id="health">Запуск моніторингу…</div>
          <div id="diag"></div>
          <div class="section">
            <p class="label">Тікети Open</p>
            <div id="tickets"></div>
            <div class="muted" id="unseen"></div>
          </div>
          <div class="section">
            <div class="row"><label for="volume">Гучність</label><input id="volume" type="range" min="0" max="100" step="1"><output id="volumeValue"></output></div>
            <div class="row"><label for="reminder">Нагадування</label><input id="reminder" type="checkbox"></div>
            <div class="row"><label for="minutes">Через (хвилин)</label><input id="minutes" type="number" min="1" max="120" step="1"></div>
            <div class="row"><label for="repeat">Повторювати нагадування</label><input id="repeat" type="checkbox"></div>
            <div class="row"><label for="desktop">Системні банери (2 с)</label><input id="desktop" type="checkbox"></div>
            <div class="actions"><button id="soundTest" type="button" class="action">Тест звуку</button><button id="popupTest" type="button" class="action">Тест банера</button></div>
          </div>
          <div class="section muted" id="lastAlert"></div>
        </section>
    `;
    document.body.appendChild(host);
    const $ = id => shadow.getElementById(id);
    $('volume').value = settings.volume;
    $('reminder').checked = settings.reminder;
    $('minutes').value = settings.minutes;
    $('repeat').checked = settings.repeat;
    $('desktop').checked = settings.desktop;
    function closePanel() { $('panel').hidden = true; }
    $('close').addEventListener('click', closePanel);
    $('bell').addEventListener('click', () => {
        $('panel').hidden = !$('panel').hidden;
        if (!soundReady()) activateSound(true);
        render();
    });
    $('bell').addEventListener('contextmenu', event => {
        event.preventDefault();
        $('panel').hidden = false;
        render();
    });
    document.addEventListener('pointerdown', event => {
        if (!$('panel').hidden && !event.composedPath().includes(host)) closePanel();
    });
    shadow.addEventListener('keydown', event => { if (event.key === 'Escape') closePanel(); });
    $('soundTest').addEventListener('click', () => activateSound(true));
    $('popupTest').addEventListener('click', () => {
        popup('Zendesk · Тест', 'Сповіщення працює. Це тест.', true);
        health(); render();
    });
    $('volume').addEventListener('input', () => {
        settings.volume = clamp($('volume').value, 0, 100);
        $('volumeValue').textContent = settings.volume + '%';
    });
    $('volume').addEventListener('change', storeSettings);
    for (const key of ['reminder', 'repeat', 'desktop']) {
        $(key).addEventListener('change', () => {
            settings[key] = $(key).checked;
            storeSettings(); render(); scan();
        });
    }
    $('minutes').addEventListener('change', () => {
        settings.minutes = Math.round(clamp($('minutes').value, 1, 120));
        $('minutes').value = settings.minutes;
        storeSettings(); scan();
    });
    function render() {
        const time = Date.now();
        const active = soundReady();
        const currentOpen = [...observed].filter(([, status]) => status === 'open')
            .map(([id]) => [id, states.get(id)]).filter(([, state]) => state?.openedAt);
        const hiddenOpen = [...states].filter(([id, state]) => state.status === 'open' && !observed.has(id)).length;
        $('bell').dataset.state = warning ? 'warn' : active && settings.volume > 0 ? 'ok' : soundActivated ? 'warn' : 'idle';
        $('icon').textContent = active && settings.volume > 0 ? '🔔' : '🔕';
        $('count').hidden = currentOpen.length === 0;
        $('count').textContent = currentOpen.length > 99 ? '99+' : currentOpen.length;
        const healthText = warning || (!active ? 'Натисни дзвіночок або «Тест звуку», щоб увімкнути аудіо' :
            settings.volume === 0 ? 'Моніторинг активний · звук вимкнено (0%)' : 'Моніторинг активний · звук увімкнено');
        $('health').textContent = healthText;
        $('health').dataset.warn = Boolean(warning || !active || settings.volume === 0);
        const diag = 'Остання перевірка: ' + nowText(lastCheck) +
            '\nПеревірок: ' + checks + ' · у фоні: ' + backgroundChecks +
            '\nОстання фонова: ' + nowText(lastBackground) +
            '\nАудіо: ' + (audio?.state || 'не активовано') + ' · у черзі: ' + queue.length;
        $('diag').textContent = diag;
        $('volumeValue').textContent = settings.volume + '%';
        $('minutes').disabled = !settings.reminder;
        $('repeat').disabled = !settings.reminder;
        $('lastAlert').textContent = 'Останнє сповіщення: ' + (lastAlert || '—');
        $('bell').title = healthText + '\n' + diag + '\nOpen: ' + currentOpen.length +
            '\nОстаннє сповіщення: ' + (lastAlert || '—') + '\nНатисни для налаштувань';
        $('bell').setAttribute('aria-label', 'Zendesk Open Alert. ' + healthText);
        if (!$('panel').hidden) {
            const fragment = document.createDocumentFragment();
            if (currentOpen.length === 0) {
                const message = document.createElement('div');
                message.className = 'muted';
                message.textContent = 'Відображених Open немає';
                fragment.appendChild(message);
            }
            currentOpen.sort((a, b) => a[1].openedAt - b[1].openedAt);
            for (const [id, state] of currentOpen) {
                const row = document.createElement('div');
                row.className = 'ticket';
                const number = document.createElement('strong');
                number.textContent = '#' + id;
                const duration = document.createElement('span');
                duration.textContent = elapsed(time - state.openedAt);
                duration.title = 'Час від першого виявлення поточного Open';
                row.append(number, duration);
                fragment.appendChild(row);
            }
            $('tickets').replaceChildren(fragment);
            $('unseen').textContent = hiddenOpen ? 'Ще ' + hiddenOpen + ' Open раніше виявлено, але зараз їхній статус не підтверджено на сторінці.' : '';
        }
    }

    const observer = new MutationObserver(records => {
        if (records.some(record => record.target !== host && !host.contains(record.target))) scheduleScan();
    });
    observer.observe(document.body, { childList:true, subtree:true, characterData:true, attributes:true,
        attributeFilter:['class', 'aria-label', 'data-status', 'title', 'hidden', 'aria-hidden'] });
    setInterval(scan, INTERVAL);
    // Diagnostics and the open-duration display also update between scans.
    setInterval(() => {
        health();
        if (Date.now() - (lastCheck || STARTED) >= INTERVAL) scan();
        else render();
    }, 1000);
    document.addEventListener('visibilitychange', scheduleScan);
    window.addEventListener('focus', scheduleScan);
    window.addEventListener('popstate', scheduleScan);
    scan();
    setTimeout(scan, 3200);
    console.info('[Zendesk Open Alert 4.0] Monitoring started');
})();
