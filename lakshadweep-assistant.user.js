// ==UserScript==
// @name         Lakshadweep Booking Assistant
// @namespace    https://lakshadweep.irctc.co.in
// @version      1.8.21
// @description  Personal-use booking helper: waitlist watcher, saved passengers, first vacant seat, stop at payment.
// @author       local
// @match        https://lakshadweep.irctc.co.in/*
// @match        http://lakshadweep.irctc.co.in/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_notification
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  if (window.__lkpAssistantLoaded) return;
  window.__lkpAssistantLoaded = true;

  /* ------------------------------------------------------------------ *
   * Config
   * ------------------------------------------------------------------ */

  function tomorrow() {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm}/${d.getFullYear()}`;
  }

  const DEFAULT_CFG = {
    from: 'Kochi',
    to: 'Minicoy',
    date: tomorrow(),
    travelClass: 'BUNK',
    passengers: '',   // comma separated names; empty = first unchecked saved passenger
    armed: false,
    dryRun: false,
  };

  let CFG = loadCfg();

  function loadCfg() {
    try {
      const raw = typeof GM_getValue === 'function'
        ? GM_getValue('lkp_assistant_cfg', null)
        : localStorage.getItem('lkp_assistant_cfg');
      return raw ? Object.assign({}, DEFAULT_CFG, JSON.parse(raw)) : Object.assign({}, DEFAULT_CFG);
    } catch (e) {
      return Object.assign({}, DEFAULT_CFG);
    }
  }

  function saveCfg() {
    try {
      const s = JSON.stringify(CFG);
      if (typeof GM_setValue === 'function') GM_setValue('lkp_assistant_cfg', s);
      else localStorage.setItem('lkp_assistant_cfg', s);
    } catch (e) { /* storage blocked - settings stay for this tab only */ }
  }

  // v1.8.4: availability bina login bhi aati hai, lekin booking click pe site
  // /login bhej deti hai (seat miss). Isliye ARM pe warn karte hain.
  // v1.8.5: token required nahi — site cookie-session bhi use karti hai, isliye
  // sirf `isAuthenticated` (ya user/token) kaafi hai. Warna logged-in hone pe
  // bhi false "LOGIN KARO" warning aati thi.
  // v1.8.6: agar auth-storage stale/empty ho par header mein Logout dikh raha
  // ho to bhi logged-in maano (cookie session / hydration delay).
  function headerLoggedIn() {
    try {
      return Array.from(document.querySelectorAll('button, a')).some((el) => {
        if (isHidden(el)) return false;
        const t = norm(textOf(el));
        return t === 'logout' || t === 'my bookings';
      });
    } catch (e) { return false; }
  }

  function authState() {
    try {
      const raw = localStorage.getItem('auth-storage');
      if (raw) {
        const s = JSON.parse(raw);
        const st = (s && s.state) ? s.state : s;
        if (st) {
          const loggedIn = st.isAuthenticated === true || !!st.user || !!st.token;
          const desc = 'isAuthenticated=' + !!st.isAuthenticated +
            ' token=' + !!st.token + ' user=' + !!st.user;
          if (loggedIn) return { loggedIn: true, desc: desc };
          if (headerLoggedIn()) return { loggedIn: true, desc: desc + ' + header fallback' };
          return { loggedIn: false, desc: desc };
        }
        if (headerLoggedIn()) return { loggedIn: true, desc: 'auth-storage empty + header fallback' };
        return { loggedIn: false, desc: 'auth-storage empty' };
      }
    } catch (e) {
      if (headerLoggedIn()) return { loggedIn: true, desc: 'auth-storage parse error + header fallback' };
      return { loggedIn: false, desc: 'auth-storage parse error' };
    }
    // Fallback: auth-storage missing ho par header pe logout/my bookings ho to
    // logged-in maano (cookie session).
    if (headerLoggedIn()) return { loggedIn: true, desc: 'header fallback' };
    return { loggedIn: false, desc: 'auth-storage missing' };
  }

  function isLoggedIn() {
    return authState().loggedIn;
  }

  /* ------------------------------------------------------------------ *
   * Runtime state
   * ------------------------------------------------------------------ */

  let running = false;
  let aborted = false;
  let completed = new Set();
  let neededSeats = 1;
  let lastStage = '';
  let stopped = false;
  let lastSeatSig = '';
  let seatWaitN = 0;
  let chosenNames = [];
  let usedNames = new Set();
  let assignedLabels = new Set();
  let fatalStop = false;
  let confirmFails = 0;
  let routeFails = 0;
  // v1.8.0: SEARCH ek hi baar chale (route-mismatch exception ke alawa),
  // waitlist watcher state, payment hold reminders.
  let researchUnlocked = false;
  let watchN = 0;
  let lastWatchAt = 0;
  let holdTimers = [];
  let candStage = '';
  let candN = 0;
  let routeLogged = false;
  // v1.8.3: site khud availability refresh nahi karti (refetchOnWindowFocus/
  // OnMount/OnReconnect sab false, koi polling/websocket nahi). Isliye watcher
  // results page ka in-place refetch karta hai: pencil → "Edit Your Search" →
  // SEARCH (site code: same params → sirf refetchVoyages(), koi reload nahi).
  // Fail hone pe 3 attempts ke baad page reload fallback (auto-resume proven).
  let refreshN = 0;
  let refreshFails = 0;
  let refreshing = false;
  let loginAlerted = false;
  let loginWarned = false;
  let reloadReason = '';

  const PREFIX = 'lkp-';

  /* ------------------------------------------------------------------ *
   * Small helpers
   * ------------------------------------------------------------------ */

  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // v1.8.4: fixed sleep ki jagah readiness ka wait — element ready hote hi
  // aage badho (max timeout tak), warna timeout pe false. Isse premature
  // click nahi hota aur search 2–3x fast ho jata hai.
  async function waitFor(fn, timeoutMs, intervalMs) {
    const t0 = Date.now();
    const limit = timeoutMs || 1200;
    while (Date.now() - t0 < limit) {
      try { if (fn()) return true; } catch (e) { /* ignore */ }
      await sleep(intervalMs || 60);
    }
    return false;
  }
  const humanDelay = () => sleep(120 + Math.floor(Math.random() * 180));

  function isHidden(el) {
    if (!el) return true;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return true;
    return el.getBoundingClientRect().width === 0 && el.getBoundingClientRect().height === 0;
  }

  function textOf(el) {
    return el ? (el.innerText || el.textContent || '') : '';
  }

  function hasWord(text, word) {
    return new RegExp('(^|\\s)' + word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\s|$)', 'i').test(text);
  }

  function findTexts(query, opts) {
    const o = opts || {};
    const selector = o.selector || '*';
    const exact = o.exact !== false;
    const root = o.root || document;
    const q = norm(query);
    const out = [];
    for (const el of root.querySelectorAll(selector)) {
      if (isHidden(el)) continue;
      const t = norm(textOf(el));
      if (!t) continue;
      if (exact ? t === q : t.includes(q)) out.push(el);
    }
    return out;
  }

  // Smallest elements that carry the given text (avoids matching big wrappers).
  function deepest(list) {
    const leaves = list.filter((el) => !list.some((other) => other !== el && el.contains(other)));
    return leaves[leaves.length - 1] || list[0] || null;
  }

  function findButtons(query, root) {
    const q = norm(query);
    const out = [];
    for (const el of (root || document).querySelectorAll('button, a, [role="button"], input[type="submit"]')) {
      if (isHidden(el)) continue;
      const t = norm(textOf(el) || el.value || '');
      if (t.includes(q)) out.push(el);
    }
    return out;
  }

  function clickable(el) {
    if (!el) return null;
    return el.closest('button, a, [role="button"], input') || el.closest('div, li, span, td') || el;
  }

  function describe(el) {
    if (!el) return 'null';
    const q = (k) => el.getAttribute && el.getAttribute(k) ? el.getAttribute(k) : '';
    return [
      el.tagName.toLowerCase(),
      'type=' + (el.type || '-'),
      'role=' + (q('role') || '-'),
      'ph=' + (q('placeholder') || '-'),
      'aria=' + (q('aria-label') || '-'),
      'name=' + (q('name') || '-'),
      'id=' + (q('id') || '-'),
      'cls=' + classOf(el).slice(0, 42),
    ].join(' ');
  }

  // SVG elements pe className ek object hota hai — attribute padho.
  function classOf(el) {
    if (!el) return '';
    const raw = el.getAttribute ? el.getAttribute('class') : '';
    return String(raw || (typeof el.className === 'string' ? el.className : '') || '');
  }

  // Visible ring overlay (outline can be clipped by overflow/scroll containers).
  function highlight(el, label) {
    log('DRY RUN → ' + label + '  [' + describe(el) + ']', 'warn');
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* ignore */ }
    setTimeout(() => {
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) {
        log('highlight: element ka size 0 — hidden ya galat element', 'err');
        return;
      }
      const ring = document.createElement('div');
      Object.assign(ring.style, {
        position: 'fixed', left: (r.left - 4) + 'px', top: (r.top - 4) + 'px',
        width: (r.width + 8) + 'px', height: (r.height + 8) + 'px',
        border: '4px solid #ff9800', borderRadius: '8px',
        background: 'rgba(255,152,0,.18)', zIndex: '2147483647', pointerEvents: 'none',
        boxShadow: '0 0 0 3px rgba(255,152,0,.35)',
      });
      document.body.appendChild(ring);
      setTimeout(() => ring.remove(), 3200);
    }, 120);
  }

  // SVG <g> pe .click() nahi hota aur Firefox synthetic event sequence se chidta hai.
  // Kai tareeke try karo: native → click event → legacy event → andar ke text pe click.
  function fireClick(el) {
    // Tampermonkey sandbox mein `view: window` WebIDL check fail karta hai — view chhod do.
    const opts = { bubbles: true, cancelable: true };
    let err = '';
    try {
      if (typeof el.click === 'function') { el.click(); return ''; }
    } catch (e) { err = String(e && e.message || e); }
    try {
      el.dispatchEvent(new MouseEvent('click', opts));
      return '';
    } catch (e) { err = String(e && e.message || e); }
    try {
      const ev = document.createEvent('MouseEvents');
      ev.initMouseEvent('click', true, true, null, 1, 0, 0, 0, 0,
        false, false, false, false, 0, null);
      el.dispatchEvent(ev);
      return '';
    } catch (e) { err = String(e && e.message || e); }
    try {
      const t = el.querySelector && (el.querySelector('tspan') || el.querySelector('text'));
      if (t) {
        t.dispatchEvent(new MouseEvent('click', opts));
        return '';
      }
    } catch (e) { err = String(e && e.message || e); }
    try {
      const r = el.querySelector && el.querySelector('rect');
      if (r) {
        r.dispatchEvent(new MouseEvent('click', opts));
        return '';
      }
    } catch (e) { err = String(e && e.message || e); }
    return err || 'unknown click error';
  }

  async function clickEl(el, label) {
    if (!el) { log('missing: ' + label, 'err'); return false; }
    const off = el.disabled || el.getAttribute('aria-disabled') === 'true';
    if (CFG.dryRun) {
      highlight(el, off ? label + ' (abhi disabled)' : label);
      return true;
    }
    if (off) { log('disabled hai: ' + label, 'err'); return false; }
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* SVG par nahi hota */ }
    await humanDelay();
    const err = fireClick(el);
    if (err) { log('click failed: ' + label + ' [' + describe(el) + '] · ' + err, 'err'); return false; }
    log('clicked → ' + label);
    return true;
  }

  function setNativeValue(el, value) {
    const proto = el.isContentEditable ? HTMLElement.prototype :
      (el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype);
    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (el.isContentEditable) el.textContent = value;
    else if (setter) setter.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function toIsoDate(ddmmyyyy) {
    const m = String(ddmmyyyy).trim().match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
    return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
  }

  function findInputNear(labels) {
    const list = Array.isArray(labels) ? labels : [labels];
    for (const label of list) {
      const candidates = findTexts(label, {
        exact: false,
        selector: 'label, span, div, p, td, th, small',
      });
      for (const c of candidates) {
        if (textOf(c).length > 60) continue;
        if (!hasWord(textOf(c), label.split(' ')[0])) continue;
        const box = c.closest('div, li, tr, label') || c.parentElement;
        if (!box) continue;
        const input = box.querySelector('input:not([type=checkbox]):not([type=radio]), textarea, [contenteditable="true"]');
        if (input && !isHidden(input)) return input;
      }
    }
    return null;
  }

  function popoverRoots() {
    return Array.from(document.querySelectorAll(
      '[role="dialog"], [data-radix-popper-content-wrapper], [role="listbox"], [cmdk-root]'
    )).filter((el) => !isHidden(el) && !el.closest('#' + PREFIX + 'panel'));
  }

  function popoverInput() {
    for (const r of popoverRoots()) {
      const i = r.querySelector('input:not([type="checkbox"]):not([type="radio"])');
      if (i && !isHidden(i)) return i;
    }
    return null;
  }

  function comboboxes() {
    return Array.from(document.querySelectorAll('[role="combobox"]'))
      .filter((el) => !isHidden(el) && !el.closest('#' + PREFIX + 'panel'));
  }

  // Sirf asli option elements (role=option / cmdk-item). Arbitrary div/li pe click
  // se portal galat port select kar let hai (kiltan bug) — isliye yahan kabhi nahi.
  function findOptionIn(root, value) {
    if (!root) return null;
    const q = norm(value).toLowerCase();
    if (!q) return null;
    const items = Array.from(root.querySelectorAll(
      '[role="option"], [cmdk-item], [data-radix-collection-item]'
    )).filter((el) => !isHidden(el));
    if (!items.length) return null;
    const text = (el) => norm(textOf(el)).toLowerCase();
    const exact = items.filter((el) => text(el) === q);
    if (exact.length) return exact[0];
    const partial = items.filter((el) => text(el).includes(q));
    if (partial.length === 1) return partial[0];
    log('option ambiguous (' + partial.length + '/' + items.length + '): ' +
      items.slice(0, 6).map(text).join(', '), 'warn');
    return null;
  }

  // waitFor ke andar log spam na ho — silent check (asli click se pehle
  // findOptionIn ek baar chalta hai).
  function optionReady(root, value) {
    if (!root) return false;
    const q = norm(value).toLowerCase();
    if (!q) return false;
    const items = Array.from(root.querySelectorAll(
      '[role="option"], [cmdk-item], [data-radix-collection-item]'
    )).filter((el) => !isHidden(el));
    if (!items.length) return false;
    return items.some((el) => norm(textOf(el)).toLowerCase().includes(q));
  }

  // Radix Select ka popover uske trigger button ke aria-controls se milta hai —
  // isse galat (ya stale) dropdown mein option click hone se bachte hain.
  function popoverFor(combo) {
    try {
      const id = combo && combo.getAttribute && combo.getAttribute('aria-controls');
      if (id) {
        const el = document.getElementById(id);
        if (el && !isHidden(el)) return el;
        const wrap = document.querySelector('[data-radix-popper-content-wrapper] [id="' + id + '"]');
        if (wrap && !isHidden(wrap)) return wrap;
      }
    } catch (e) { /* ignore */ }
    // Fallback: jismein asli options dikh rahe hon (stale calendar wrapper se bachne ke liye).
    const roots = popoverRoots();
    return roots.find((r) => r.querySelector('[role="option"], [cmdk-item], [data-radix-collection-item]')) ||
      roots[0] || null;
  }

  function popoverInputIn(root) {
    if (root) {
      const i = root.querySelector('input:not([type="checkbox"]):not([type="radio"])');
      if (i && !isHidden(i)) return i;
    }
    return popoverInput();
  }

  // Combo ke aas-paas ka label ("From"/"To") — DOM order ke andaza se bachne ke liye.
  function comboLabelOf(combo) {
    let cur = combo;
    for (let i = 0; i < 4 && cur; i++) {
      const t = norm(textOf(cur));
      if (t.length < 60) {
        if (/\bfrom\b/i.test(t)) return 'from';
        if (/\bto\b/i.test(t)) return 'to';
      }
      cur = cur.parentElement;
    }
    return '';
  }

  function comboByLabel(label) {
    const want = label.toLowerCase();
    return comboboxes().find((c) => comboLabelOf(c) === want) || null;
  }

  // From/To are Radix combobox buttons; click, type in the popover, pick the option.
  // Rules:
  //  - sirf usi combo ko click karo jiska label From/To hai (dusra kabhi nahi)
  //  - sirf [role=option] element click hota hai, scope = uska apna popover
  //  - click ke baad LABLE wale combo ki value verify hoti hai (kiltan bug guard)
  async function fillLocation(label, value) {
    if (!value) return false;
    const want = norm(value).toLowerCase();
    const combos = comboboxes();
    if (!combos.length) {
      log(label + ' combobox nahi mila — input fallback', 'warn');
      const input = findInputNear([label, label + ' Port']);
      if (!input) { log(label + ' input bhi nahi mila', 'err'); return false; }
      if (!CFG.dryRun) { input.focus(); setNativeValue(input, value); await sleep(500); }
      else highlight(input, label + ' = ' + value);
      return true;
    }

    const wantLabel = label.toLowerCase();
    const target = comboByLabel(label) ||
      combos[wantLabel === 'from' ? 0 : 1] || combos[0];
    // Verify hamesha label wale combo se — galat combo ki value se nahi.
    const readVal = () => norm(textOf(comboByLabel(label) || target));

    if (CFG.dryRun) { highlight(target, label + ' port dropdown'); return true; }

    if (readVal().toLowerCase() === want) { log(label + ' ✓ pehle se = ' + value); return true; }

    for (let attempt = 1; attempt <= 2; attempt++) {
      const t0 = Date.now();
      log(label + ' combo: ' + describe(target) + ' · ab="' + readVal() +
        '" · label=' + (comboLabelOf(target) || '?') + (attempt > 1 ? ' · retry' : ''));

      await clickEl(target, label + ' port dropdown');
      // v1.8.4: fixed 750ms ki jagah popover ready hone ka wait.
      const popReady = await waitFor(() => !!popoverFor(target), 1200, 60);
      const pop = popReady ? popoverFor(target) : null;
      if (!pop) {
        log(label + ' popover khula hi nahi — retry', 'warn');
        await clickEl(target, label + ' dropdown band');
        await sleep(250);
        continue;
      }
      const input = popoverInputIn(pop);
      if (input) {
        input.focus();
        setNativeValue(input, value);
        // Filter hone ka wait — matching option dikhte hi aage.
        await waitFor(() => optionReady(popoverFor(target) || pop, value), 1200, 60);
      } else {
        await waitFor(() => optionReady(popoverFor(target) || pop, value), 800, 60);
      }
      const opt = findOptionIn(popoverFor(target) || pop, value);
      if (!opt) {
        log(label + ': "' + value + '" ka option nahi mila (popover scope)', 'warn');
        await clickEl(target, label + ' dropdown band');
        await sleep(250);
        continue;
      }
      log(label + ' option: ' + describe(opt));
      await clickEl(opt, label + ' = ' + value);
      // v1.8.4: selection commit hone ka wait (fixed 750ms nahi).
      await waitFor(() => readVal().toLowerCase().includes(want), 1000, 60);

      const got = readVal();
      if (got.toLowerCase().includes(want)) {
        log(label + ' ✓ set = ' + got + ' (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)');
        return true;
      }
      log(label + ' verify fail: "' + got + '" ≠ "' + value + '" — retry', 'warn');
      if (popoverFor(target)) { await clickEl(target, label + ' dropdown band'); await sleep(250); }
    }
    log(label + ' set nahi ho paya (' + value + ')', 'err');
    return false;
  }

  function monthName(num) {
    return ['january', 'february', 'march', 'april', 'may', 'june', 'july',
      'august', 'september', 'october', 'november', 'december'][Number(num) - 1] || '';
  }

  async function pickCalendarDay(value) {
    const p = value.split(/[\/\-.]/);
    if (p.length < 3) return false;
    const day = String(Number(p[0]));
    let scope = document.querySelector('[role="grid"]');
    if (!scope) scope = popoverRoots()[0] || null;
    if (!scope) { log('calendar grid nahi mila', 'err'); return false; }
    const head = norm(textOf(scope.closest('[role="dialog"]') || scope.parentElement || scope));
    if (!head.includes(monthName(p[1])) || !head.includes(String(p[2]))) {
      log('calendar month check: "' + head.slice(0, 70) + '"', 'warn');
    }
    const cells = Array.from(scope.querySelectorAll('button, [role="gridcell"], td, div, span'))
      .filter((el) => !isHidden(el) && norm(textOf(el)) === day);
    if (!cells.length) { log('day ' + day + ' calendar mein nahi mila', 'err'); return false; }
    cells.sort((a, b) => textOf(a).length - textOf(b).length);
    await clickEl(cells[0], 'calendar day ' + day);
    return true;
  }

  async function fillDate(value) {
    if (!value) { log('date config khaali hai', 'warn'); return false; }
    const input = document.querySelector('input[placeholder="Select date"]') ||
      findInputNear(['Departure Date', 'Boarding Date', 'Date']);
    if (!input) { log('date input nahi mila', 'err'); return false; }
    log('date input: ' + describe(input) + ' readOnly=' + input.readOnly);
    if (CFG.dryRun) { highlight(input, 'date = ' + value); return true; }
    if (!input.readOnly) {
      const t0 = Date.now();
      input.focus();
      setNativeValue(input, value);
      const typed = await waitFor(
        () => norm(input.value).includes(norm(value)) || norm(input.value).length >= 8,
        350, 40
      );
      if (typed) {
        log('date typed ✓ → ' + input.value + ' (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)');
        return true;
      }
    }
    const t0 = Date.now();
    log('date type nahi chala — calendar khol raha hoon');
    await clickEl(input, 'date field');
    await waitFor(() => !!document.querySelector('[role="grid"], [role="dialog"] button'), 500, 40);
    const ok = await pickCalendarDay(value);
    if (ok) await waitFor(() => norm(input.value).length >= 8, 400, 40);
    if (ok) log('date ✓ set = ' + (input.value || value) + ' (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)');
    return ok;
  }

  /* ------------------------------------------------------------------ *
   * Stage detection + handlers
   * ------------------------------------------------------------------ */

  function sectionWith(text) {
    const q = norm(text);
    const out = [];
    for (const el of document.querySelectorAll('div, section, fieldset')) {
      if (isHidden(el)) continue;
      if (norm(textOf(el)).includes(q)) out.push(el);
    }
    out.sort((a, b) => textOf(a).length - textOf(b).length);
    return out.find((el) => findButtons('proceed', el).length) || out[0] || null;
  }

  function seatCounter() {
    const t = norm(pageText());
    const m = t.match(/(\d+)\s*\/\s*(\d+)[^.]{0,16}seats?/) || t.match(/(\d+)\s*\/\s*(\d+)\s*selected/);
    return m ? { selected: Number(m[1]), needed: Number(m[2]) } : null;
  }

  function parseSeatCounter() {
    const c = seatCounter();
    return c ? c.needed : null;
  }

  // Results ka class card + uska state (v1.8.0):
  //   OPEN   → "79 available" (seat khali)
  //   WL     → "WL0"/"waitlist" (full, waitlist seat 0)
  //   WL1+   → waitlist seat khula
  //   FULL   → "not available" / "0 available"
  // Chhota wrapper pehle — text na mile to parent pe climb hote jao.
  function classCardInfo(name) {
    const q = norm(name);
    // HSC vessel ka card "HSC GENERAL" / "HSC" likh sakta hai.
    const qs = q === 'hsc general' ? [q, 'hsc'] : [q];
    const out = [];
    for (const el of document.querySelectorAll('button, a, [role="button"], li, div, section')) {
      if (isHidden(el)) continue;
      const t = norm(textOf(el));
      if (!t || t.length > 320 || !qs.some((x) => t.includes(x))) continue;
      out.push(el);
    }
    out.sort((a, b) => textOf(a).length - textOf(b).length ||
      (a.tagName === 'A' ? 0 : 1) - (b.tagName === 'A' ? 0 : 1));
    // State parse chhote wrapper se, click ke liye asli clickable card pakdo.
    // Single-class vessel me wrapper div.grid ka text card jaisa hi hota hai —
    // tab anchor wrapper ke ANDAR hota hai, isliye neeche bhi dhoondho.
    const pack = (el, state, count, t) => {
      let cur = el;
      let anchor = null;
      let clickable = null;
      for (let hop = 0; cur && hop < 7; hop++) {
        const cls = classOf(cur);
        const st = getComputedStyle(cur);
        const isAnchor = cur.tagName === 'A' && !!cur.getAttribute('href');
        if (isAnchor && !anchor) anchor = cur;
        if (!clickable && (cur.tagName === 'BUTTON' || isAnchor ||
            cur.getAttribute('role') === 'button' || st.cursor === 'pointer' ||
            /card|select|option|book|fare|details/i.test(cls))) {
          clickable = cur;
        }
        cur = cur.parentElement;
      }
      if (!anchor && el.querySelectorAll) {
        const links = Array.from(el.querySelectorAll('a[href]')).filter((a) => {
          if (isHidden(a)) return false;
          const at = norm(textOf(a));
          return qs.some((x) => at.includes(x));
        });
        if (links.length) {
          links.sort((a, b) => textOf(a).length - textOf(b).length);
          anchor = links[0];
        }
      }
      const target = anchor || clickable || el;
      return { el: target, state, count, text: t };
    };
    for (const el of out) {
      const t = norm(textOf(el));
      const avail = t.match(/(\d+)\s*available\b/);
      const wl = t.match(/\bwl\s*(\d+)\b/i);
      if (avail && !/not available/.test(t)) {
        const n = Number(avail[1]);
        return pack(el, n > 0 ? 'OPEN' : 'FULL', n, t);
      }
      if (wl) {
        const n = Number(wl[1]);
        return pack(el, n > 0 ? 'WL_OPEN' : 'WL', n, t);
      }
      if (/\bwaitlist\b/.test(t)) return pack(el, 'WL', null, t);
      if (/not available/.test(t)) return pack(el, 'FULL', 0, t);
    }
    return out.length ? pack(out[0], 'UNKNOWN', null, norm(textOf(out[0]))) : null;
  }

  /* --- v1.8.3: results availability refresh ------------------------- *
   * Site ka code: results page pe pencil → "Edit Your Search" dialog →
   * same params pe SEARCH dabane se sirf refetchVoyages() chalta hai
   * (koi navigation/reload nahi). Isse DOM fresh hota hai, login safe
   * rehta hai aur log bhi nahi udta.
   * ------------------------------------------------------------------ */

  // Results header ka pencil button (mobile "Edit Your Search" trigger).
  function findEditSearchBtn() {
    const own = (el) => el.closest('#' + PREFIX + 'panel') || el.closest('#' + PREFIX + 'bubble');
    for (const svg of Array.from(document.querySelectorAll('svg'))) {
      if (own(svg) || isHidden(svg)) continue;
      const isPencil = /pencil/i.test(classOf(svg)) ||
        Array.from(svg.querySelectorAll('path'))
          .some((p) => /^M21\.174/i.test(p.getAttribute('d') || ''));
      if (!isPencil) continue;
      const btn = svg.closest('button, a, [role="button"]');
      if (btn && !isHidden(btn)) return btn;
    }
    return null;
  }

  function dialogSearchBtn(dlg) {
    if (!dlg) return null;
    const btns = Array.from(dlg.querySelectorAll('button, [role="button"], input[type="submit"]'))
      .filter((el) => !isHidden(el));
    const byText = btns.find((el) => {
      const t = norm(textOf(el) || el.value || '');
      return /search|खोज|शोध/.test(t) && !/searching|checking/.test(t);
    });
    if (byText) return byText;
    return btns.find((el) => (el.type || el.getAttribute('type')) === 'submit') || null;
  }

  async function refreshAvailability() {
    if (refreshing) return false;
    refreshing = true;
    try {
      refreshN++;
      if (CFG.dryRun) {
        log('refresh #' + refreshN + ' (dry) — in-place refetch skip, sirf DOM poll', 'warn');
        return true;
      }
      const pencil = findEditSearchBtn();
      if (!pencil) {
        log('refresh #' + refreshN + ': pencil (Edit Your Search) nahi mila', 'warn');
        return false;
      }
      await clickEl(pencil, 'refresh pencil');
      let dlg = null;
      for (let i = 0; i < 12; i++) {
        await sleep(250);
        dlg = findDialog();
        if (dlg) break;
      }
      if (!dlg) {
        log('refresh #' + refreshN + ': Edit Your Search dialog nahi khula', 'warn');
        return false;
      }
      let btn = dialogSearchBtn(dlg);
      for (let i = 0; i < 10 && btn && (btn.disabled || btn.getAttribute('aria-disabled') === 'true'); i++) {
        await sleep(300);
        const dNow = findDialog() || dlg;
        btn = dialogSearchBtn(dNow);
      }
      if (!btn) {
        log('refresh #' + refreshN + ': dialog mein SEARCH nahi mila', 'warn');
        const d0 = findDialog();
        if (d0) { try { await closeDialog(d0); } catch (e) { /* ignore */ } }
        return false;
      }
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
        log('refresh #' + refreshN + ': SEARCH abhi disabled (site busy) — next tick', 'warn');
        const d2 = findDialog();
        if (d2) { try { await closeDialog(d2); } catch (e) { /* ignore */ } }
        return true; // fail count nahi badhao — warna busy site pe reload ho jayega
      }
      await clickEl(btn, 'refresh SEARCH');
      // Site: onClose() → refetchVoyages() — dialog band hona = submit chala.
      let closed = false;
      for (let i = 0; i < 12; i++) {
        await sleep(250);
        if (!findDialog()) { closed = true; break; }
      }
      if (!closed) {
        log('refresh #' + refreshN + ': SEARCH ke baad dialog band nahi hua', 'warn');
        const d1 = findDialog();
        if (d1) { try { await closeDialog(d1); } catch (e) { /* ignore */ } }
        return false;
      }
      await sleep(900); // refetch/render ko thoda time
      log('refresh #' + refreshN + ' (in-place) — availability fresh', 'warn');
      return true;
    } catch (e) {
      log('refresh #' + refreshN + ' error: ' + (e && e.message ? e.message : e), 'err');
      return false;
    } finally {
      refreshing = false;
    }
  }

  // Fallback: in-place refresh 3 baar fail → page reload (v1.8.1 auto-resume
  // se loop khud wapas chalu ho jata hai). Login localStorage token se safe.
  function reloadForRefresh() {
    if (CFG.dryRun) { log('reload fallback (dry) — skip', 'warn'); return; }
    try { sessionStorage.setItem('lkp_reload_reason', 'refresh fallback'); } catch (e) { /* ignore */ }
    log('reload → fresh availability (auto-resume chalega)', 'warn');
    setTimeout(() => { try { location.reload(); } catch (e) { /* ignore */ } }, 500);
  }

  function isLoginPage() {
    return /\/login\b/.test(location.pathname.toLowerCase());
  }

  // Waitlist watcher: seat full ho toh 4s pe poll — log throttled, seat
  // khulte hi RESULTS handler notify + aage badhta hai (yeh sirf pacing hai).
  async function watchTick(state) {
    const elapsed = Date.now() - lastWatchAt;
    if (lastWatchAt && elapsed < 4000) await sleep(4000 - elapsed);
    lastWatchAt = Date.now();
    watchN++;
    const loggedIn = isLoggedIn();
    setWatchStatus((loggedIn ? '' : 'LOGIN? ') + state + ' · #' + watchN);
    if (watchN === 1) {
      log(CFG.travelClass + ' full/waitlist — watcher ON (4s poll)', 'warn');
      if (!loggedIn && !loginWarned) {
        loginWarned = true;
        notify('🔐 LOGIN KARO',
          'Availability watch chal rahi hai, par seat khulte hi site login maangegi — abhi login kar lo.');
      }
    } else if (watchN % 6 === 0) log('watch #' + watchN + ' · ' + state + ' — abhi seat nahi', 'warn');

    // Har 3rd tick (~12s) availability fresh karo (pencil -> Edit Your Search -> SEARCH).
    if (watchN % 3 !== 0) return;
    const ok = await refreshAvailability();
    if (ok) { refreshFails = 0; return; }
    refreshFails++;
    if (refreshFails < 3) return;
    refreshFails = 0;
    reloadForRefresh();
  }

  // Seat map: SVG <g> groups ke andar <text> me "1 L", "2 U" labels.
  // Clickable unit = <g>. Plain digits ("0", "5") legend/fare ke hote hain.
  function seatUnit(el) {
    try { return (el.closest && el.closest('g')) || el; } catch (e) { return el; }
  }

  function seatLabelOf(el) {
    return norm(textOf(seatUnit(el)));
  }

  function seatCandidates() {
    // v1.8.19: FIRST CLASS / naye layouts me label 2-letter suffix ("11 RL",
    // "11 LL") hota hai — pehle sirf single letter match hota tha, isliye
    // seat map empty lagta tha (total=0) aur booking aage nahi badhti thi.
    const re = /^(\d{1,3})\s*-?\s*([a-z]{1,2})(\s+(vacant|available|booked|selected|sold|occupied|unavailable|reserved))?$/i;
    const numOnly = /^(\d{1,3})$/;
    const map = new Map();
    for (const el of document.querySelectorAll('g, button, a, [role="button"], rect, text, tspan, image, div, span')) {
      if (isHidden(el) || el.closest('#' + PREFIX + 'panel') || el.closest('#' + PREFIX + 'bubble')) continue;
      const t = norm(textOf(el));
      if (!t || t.length > 30) continue;
      const aria = norm(el.getAttribute && el.getAttribute('aria-label'));
      const inSvg = !!(el.closest && el.closest('svg'));
      let ok = re.test(t) || (/\d/.test(t) && /seat/.test(aria));
      // FIRST CLASS / kuch layouts me sirf number hota hai ("11") — SVG seat map ke andar allow.
      if (!ok && inSvg && numOnly.test(t)) {
        const n = Number(t);
        ok = n > 0 && n <= 300;
      }
      if (!ok) continue;
      const unit = seatUnit(el);
      if (!map.has(unit)) map.set(unit, t);
    }
    const found = Array.from(map.keys());
    // Prefer real buttons, then drop nested duplicates.
    found.sort((a, b) => (b.tagName === 'BUTTON' ? 1 : 0) - (a.tagName === 'BUTTON' ? 1 : 0));
    return found.filter((el) => !found.some((other) => other !== el && el.contains(other)));
  }

  function isGrayish(rgb) {
    const s = String(rgb || '').trim().toLowerCase();
    let r, g, b;
    const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (m) {
      [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
    } else {
      const h = s.match(/^#([0-9a-f]{6})$/);
      if (!h) return false;
      const n = parseInt(h[1], 16);
      r = (n >> 16) & 255; g = (n >> 8) & 255; b = n & 255;
    }
    return Math.max(r, g, b) - Math.min(r, g, b) < 22 && r > 120 && r < 235;
  }

  // Selected seat teal fill hota hai — HTML tile ke bg pe bhi check karo.
  function isTealish(c) {
    const s = String(c || '').trim().toLowerCase();
    const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    let r, g, b;
    if (m) {
      [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
    } else {
      const h = s.match(/^#([0-9a-f]{6})$/);
      if (!h) return false;
      const n = parseInt(h[1], 16);
      r = (n >> 16) & 255; g = (n >> 8) & 255; b = n & 255;
    }
    return r < 60 && g > 120 && b > 150;
  }

  // HTML seat tile (non-SVG): label span ke upar wala box jisme background/
  // border hota hai. SVG me seatUnit (g) hi tile hai.
  function seatTile(el) {
    const unit = seatUnit(el);
    if (!unit || (unit.closest && unit.closest('svg'))) return unit;
    let cur = unit;
    for (let i = 0; i < 3 && cur; i++) {
      const st = getComputedStyle(cur);
      const bg = st.backgroundColor;
      if ((bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') ||
          st.borderTopWidth !== '0px' || cur.tagName === 'BUTTON' ||
          cur.getAttribute('role') === 'button') return cur;
      cur = cur.parentElement;
    }
    return unit;
  }

  function isVacantSeat(el) {
    const unit = seatUnit(el);
    const tile = seatTile(el);
    const isOff = (x) => !!x && (x.disabled || x.getAttribute('aria-disabled') === 'true');
    if (isOff(unit) || isOff(tile)) return false;
    // Selected seat map pe number ki jagah ✓ dikhata hai.
    if (/[✓✔]/.test(seatLabelOf(el))) return false;
    const st = getComputedStyle(tile);
    const ust = getComputedStyle(unit);
    // SVG seat: booked seat pe cursor not-allowed + gray rect hota hai.
    if (st.cursor === 'not-allowed' || ust.cursor === 'not-allowed') return false;
    if (Number(st.opacity) < 0.55 || Number(ust.opacity) < 0.55) return false;
    const rects = [];
    for (const x of [unit, tile]) {
      if (x && x.querySelector && !rects.includes(x)) {
        const r = x.querySelector('rect');
        if (r) rects.push(r);
      }
    }
    for (const rect of rects) {
      const fill = norm(rect.getAttribute('fill') || getComputedStyle(rect).fill || '');
      if (!fill || fill === 'none') continue;
      // Booked seat gray fill (hex ya rgb dono).
      if (fill === 'gray' || fill === 'grey' || isGrayish(fill)) return false;
      // Selected seat solid teal fill hota hai (vacant = white/none fill).
      if (isTealish(fill)) return false;
    }
    const cls = [tile, unit, tile.parentElement, unit.parentElement]
      .map((x) => classOf(x)).join(' ');
    if (/booked|selected|occupied|sold|disabled|taken|unavailable|reserved/i.test(cls)) return false;
    if (isTealish(st.backgroundColor) || isTealish(ust.backgroundColor)) return false;
    return !isGrayish(st.backgroundColor) && !isGrayish(ust.backgroundColor);
  }

  // Kitne seats already selected hain — map pe ✓ mark hota hai (ye seats
  // seatCandidates ke regex mein aate nahi, isliye seedha g dhoondho).
  function selectedSeatCount() {
    let n = 0;
    for (const g of document.querySelectorAll('g')) {
      if (isHidden(g)) continue;
      if (/[✓✔]/.test(norm(textOf(g)))) n++;
    }
    return n;
  }

  // Portal ke chhupe hue "Payment options" text aur hamare apne panel/banner
  // ko stage detection se bahar rakho, warna galat PAYMENT trigger hota hai.
  function pageText() {
    const copy = document.body.cloneNode(true);
    for (const id of ['bubble', 'panel', 'stop', 'notify']) {
      const own = copy.querySelector('#' + PREFIX + id);
      if (own) own.remove();
    }
    return norm(copy.innerText || copy.textContent || '');
  }

  function checkboxes() {
    return Array.from(document.querySelectorAll('input[type="checkbox"], [role="checkbox"]'))
      .filter((el) => !isHidden(el) && !el.closest('#' + PREFIX + 'panel'));
  }

  function isChecked(el) {
    if (el.tagName === 'INPUT') return el.checked;
    return el.getAttribute('aria-checked') === 'true' || el.getAttribute('data-state') === 'checked';
  }

  // Checkbox ke aas-paas ka text (passenger ka naam) dhoondho.
  function rowTextNear(el) {
    let cur = el;
    for (let i = 0; i < 5 && cur; i++) {
      const t = textOf(cur).replace(/\s+/g, ' ').trim();
      if (t.length > 0 && t.length < 200) return t;
      cur = cur.parentElement;
    }
    return '';
  }

  // Sirf woh checkboxes jo asli passenger row hain (naam wale), filter/toggle nahi.
  function passengerRows() {
    return checkboxes()
      .map((el) => ({ el, text: rowTextNear(el).replace(/\s+/g, ' ').trim() }))
      .filter((r) => /[a-z]{2,}/i.test(r.text));
  }

  function logPassengerRows(tag) {
    const rows = passengerRows();
    log((tag || '') + 'passenger rows: ' + rows.length, 'warn');
    rows.slice(0, 10).forEach((r, i) => log(
      'P' + i + ' ' + (isChecked(r.el) ? '☑' : '☐') + ' "' + r.text.slice(0, 52) + '"'
    ));
    return rows;
  }

  // Config ke hisaab se kaun se passenger tick karne hain.
  function pickPassengerEls() {
    const wanted = CFG.passengers.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const rows = passengerRows();
    let picks = [];
    if (wanted.length) {
      picks = rows.filter((r) => wanted.some((n) => norm(r.text).includes(n))).map((r) => r.el);
    }
    if (!picks.length) picks = rows.filter((r) => !isChecked(r.el)).map((r) => r.el).slice(0, 1);
    return { rows, picks };
  }

  // Ek checkbox tick karo + verify karo (row click fallback).
  async function tickPassenger(b) {
    if (isChecked(b)) return true;
    const label = 'passenger: ' + rowTextNear(b).slice(0, 34);
    await clickEl(b, label);
    await waitFor(() => isChecked(b), 500, 60);
    if (!CFG.dryRun && !isChecked(b)) {
      const row = b.closest('label, li, tr') || b.parentElement;
      if (row) { await clickEl(row, 'row retry: ' + label); await waitFor(() => isChecked(b), 500, 60); }
    }
    if (CFG.dryRun) return true;
    const ok = isChecked(b);
    log('tick check → ' + (ok ? 'ok ✓' : 'nahi hua') + ' · ' + label, ok ? 'warn' : 'err');
    return ok;
  }

  // Diye gaye heading ke sabse kareeb wala PROCEED button.
  function findProceedNear(header) {
    const heads = findTexts(header, {
      exact: false,
      selector: 'h1, h2, h3, h4, h5, p, span, div',
    }).filter((el) => textOf(el).length < 120);
    for (const h of heads) {
      let cur = h;
      for (let hop = 0; hop < 6 && cur; hop++) {
        const btn = findButtons('proceed', cur)[0];
        if (btn) return btn;
        cur = cur.parentElement;
      }
    }
    return findButtons('proceed')[0] || null;
  }

  /* --- Notifications (v1.8.0 waitlist watcher) ---------------------- */

  // In-page banner — hamesha chalta hai (system permission na ho tab bhi).
  function showBanner(title, body) {
    let b = document.getElementById(PREFIX + 'notify');
    if (!b) {
      b = document.createElement('div');
      b.id = PREFIX + 'notify';
      Object.assign(b.style, {
        position: 'fixed', left: '50%', top: '9%', transform: 'translateX(-50%)',
        zIndex: '2147483647', background: '#0b6b58', color: '#fff',
        padding: '14px 18px', borderRadius: '12px', maxWidth: '92vw',
        boxShadow: '0 8px 30px rgba(0,0,0,.45)',
        font: '700 15px/1.45 system-ui,sans-serif', cursor: 'pointer', display: 'none',
      });
      b.title = 'Tap to close';
      b.onclick = () => { b.style.display = 'none'; };
      document.body.appendChild(b);
    }
    b.textContent = '🔔 ' + title + (body ? ' — ' + body : '') + '  (tap = band)';
    b.style.display = 'block';
    clearTimeout(showBanner.t);
    showBanner.t = setTimeout(() => { b.style.display = 'none'; }, 12000);
  }

  // WebAudio beep — notification permission ki zaroorat nahi.
  function beep() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!beep.ctx) beep.ctx = new Ctx();
      const ctx = beep.ctx;
      if (ctx.state === 'suspended') ctx.resume();
      const t0 = ctx.currentTime;
      for (let i = 0; i < 3; i++) {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = 880;
        const s = t0 + i * 0.22;
        g.gain.setValueAtTime(0.0001, s);
        g.gain.exponentialRampToValueAtTime(0.28, s + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, s + 0.18);
        o.connect(g); g.connect(ctx.destination);
        o.start(s); o.stop(s + 0.2);
      }
    } catch (e) { /* audio blocked - banner/vibrate still kaam karte hain */ }
  }

  // Fire-and-forget alert: banner + beep + vibrate + system notification.
  // Booking flow ko KABHI block nahi karta.
  function fireAlert(title, body) {
    const msg = body || '';
    try { showBanner(title, msg); } catch (e) { /* ignore */ }
    try { if (navigator.vibrate) navigator.vibrate([350, 160, 350]); } catch (e) { /* ignore */ }
    try { beep(); } catch (e) { /* ignore */ }
    try {
      if (typeof GM_notification === 'function') {
        GM_notification({
          title: '⚓ ' + title,
          text: msg,
          timeout: 10000,
          onclick: () => { try { window.focus(); } catch (e) { /* ignore */ } },
        });
        return;
      }
    } catch (e) { /* fallback neeche */ }
    try {
      if ('Notification' in window) {
        if (Notification.permission === 'granted') new Notification('⚓ ' + title, { body: msg });
        else if (Notification.permission !== 'denied') {
          Notification.requestPermission().then((p) => {
            if (p === 'granted') { try { new Notification('⚓ ' + title, { body: msg }); } catch (e) {} }
          }).catch(() => {});
        }
      }
    } catch (e) { /* banner+beep+vibrate ho gaye */ }
  }

  function notify(title, body) {
    log('🔔 ' + title + (body ? ' — ' + body : ''), 'warn');
    fireAlert(title, body);
  }

  /* --- Seat allocation dialog helpers ------------------------------- */

  // "Husnudheen N. M MALE ADULT Self ..." → "husnudheen" (dialog mein sirf naam hota hai)
  function firstNameKey(t) {
    const parts = norm(t).replace(/[^a-z\s.]/g, ' ').split(/\s+/).filter(Boolean);
    return parts.find((p) => p.replace(/\./g, '').length >= 4) || parts[0] || '';
  }

  function findDialog() {
    return Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [data-radix-dialog-content]'))
      .filter((el) => !isHidden(el) && !el.closest('#' + PREFIX + 'panel'))[0] || null;
  }

  // Portal ki error toast (react-hot-toast / role=alert) pakdo —
  // jaise "bookings are currently unavailable. please try again later."
  // v1.8.0: waitlist rejections bhi pakdo (video se):
  //   "cannot add 1 waitlist passenger(s). only 0 waitlist seat(s) available."
  //   "one or more selected seats are unavailable or not eligible"
  const TOAST_ERR_RE = /(unavailable|try again|something went wrong|went wrong|failed|failure|not able|unable to|expired|already (been )?book|session (is )?(expired|invalid)|too many|rate limit|waitlist|not eligible)/i;
  let lastErrToast = '';
  let lastToastAlertAt = 0;

  function findErrorToast() {
    const sels = ['[id$="_rht_toaster"]', '[role="alert"]', '[class*="toast" i]', '[class*="Toaster"]'];
    const seen = new Set();
    for (const sel of sels) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch (e) { continue; }
      for (const el of nodes) {
        if (isHidden(el)) continue;
        if (el.id === PREFIX + 'stop' || el.id === PREFIX + 'notify' ||
            el.closest('#' + PREFIX + 'panel') || el.closest('#' + PREFIX + 'bubble')) continue;
        const t = norm(textOf(el));
        if (!t || t.length > 200 || seen.has(t)) continue;
        seen.add(t);
        if (TOAST_ERR_RE.test(t)) return t;
      }
    }
    return '';
  }

  function isBookingUnavailableToast(t) {
    return /bookings?\s+(are\s+)?(currently\s+)?unavailable|booking\s+is\s+not\s+available|service\s+unavailable/i.test(String(t || ''));
  }

  function logErrorToast(tag) {
    const t = findErrorToast();
    if (!t) return '';
    const key = t.slice(0, 60);
    if (key !== lastErrToast) {
      lastErrToast = key;
      log((tag || '') + 'portal error toast: "' + t.slice(0, 160) + '"', 'err');
      // v1.8.2: reject pe sirf red line nahi — beep/vibrate/banner bhi
      // (15s debounce taaki toast spam pe awaaz na chalti rahe).
      if (Date.now() - lastToastAlertAt > 15000) {
        lastToastAlertAt = Date.now();
        fireAlert('⛔ PORTAL NE REJECT KIYA', t.slice(0, 110));
      }
    }
    return t;
  }

  // Jab tak error toast screen se na chala jaye, wait karo. Return: abhi toast maujood hai?
  async function waitToastClear(maxMs) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      if (!findErrorToast()) return false;
      await sleep(400);
    }
    return !!findErrorToast();
  }

  function allConfirmSeatsBtns() {
    return Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'))
      .filter((el) => !isHidden(el))
      .filter((el) => {
        const t = norm(textOf(el) || el.value || '');
        return /confirm/.test(t) && /seat/.test(t);
      });
  }

  function logConfirmSeatsBtns(tag) {
    const btns = allConfirmSeatsBtns();
    log((tag || '') + 'confirm-seat buttons: ' + btns.length, 'warn');
    btns.forEach((el, i) => log(
      'C' + i + ' "' + norm(textOf(el)).slice(0, 30) + '" disabled=' + !!el.disabled + ' ' + describe(el)
    ));
    return btns;
  }

  function findConfirmSeatsBtn() {
    // Kai baar disabled duplicate pehle aata hai — enabled wala prefer karo.
    const btns = allConfirmSeatsBtns();
    return btns.find((el) => !el.disabled) || btns[0] || null;
  }

  // "Select Passenger" dialog mein passenger checkbox hota hai:
  // <input type="checkbox"> + <span>Name</span> — span pe click se checkbox nahi badalta.
  function dialogCheckboxes(dlg) {
    return Array.from(dlg.querySelectorAll('input[type="checkbox"], input[type="radio"]'))
      .filter((el) => !isHidden(el));
  }

  // Dialog mein ek baar passenger checkbox click karo.
  // Return: 'tick' (click hua), 'already' (pehle se checked),
  //         'disabled' (passenger ki seat pehle se assigned), 'none' (checkbox hi nahi).
  let lastPickedName = '';

  function dialogBoxName(box) {
    const row = box.closest('span, label, div') || box.parentElement;
    const t = row ? norm(textOf(row)).toLowerCase() : '';
    return t.slice(0, 40);
  }

  function tickDialogPassenger(dlg) {
    lastPickedName = '';
    const boxes = dialogCheckboxes(dlg);
    if (!boxes.length) return 'none';
    if (boxes.some((b) => b.checked)) {
      lastPickedName = dialogBoxName(boxes.find((b) => b.checked));
      return 'already';
    }
    const enabled = boxes.filter((b) => !b.disabled);
    if (!enabled.length) return 'disabled';
    // 2+ passengers: usi passenger ko prefer karo jiski seat abhi nahi lagi.
    const free = enabled.filter((b) => {
      const t = dialogBoxName(b);
      return !t || !chosenNames.some((n) => usedNames.has(n) && t.includes(n));
    });
    const box = free[0] || enabled[0];
    lastPickedName = dialogBoxName(box);
    log('tick dialog passenger checkbox' + (lastPickedName ? ' → ' + lastPickedName : ''));
    try { box.click(); } catch (e) { log('checkbox click fail: ' + (e && e.message), 'err'); return 'none'; }
    return 'tick';
  }

  // Tick ke baad React dialog ko re-render karta hai — tab tak wait karo.
  // Success signal: dialog band, ya "Seat No - -" (number khaali), ya checkbox disabled.
  async function waitForSeatAssign() {
    for (let i = 0; i < 20; i++) {
      await sleep(150);
      const d = findDialog();
      if (!d) return true;
      const t = norm(textOf(d));
      if (/seat no\s*-\s*-/i.test(t)) return true;
      if (d.querySelector('input[type="checkbox"][disabled]')) return true;
    }
    return false;
  }

  async function closeDialog(dlg, why) {
    const closeBtn = findButtons('close', dlg)[0] || dlg.querySelector('button');
    if (closeBtn) await clickEl(closeBtn, 'dialog close' + (why ? ' (' + why + ')' : ''));
    await sleep(150);
  }
  // Kai UIs mein onClick naam ke parent div pe hota hai, isliye har level try karte hain.
  function dialogPassengerCandidates(dlg) {
    const names = (chosenNames.length ? chosenNames : [firstNameKey(CFG.passengers)]).filter(Boolean);
    const scope = Array.from(dlg.querySelectorAll('*')).filter((el) => !isHidden(el));
    const out = [];
    const add = (el) => { if (el && el !== dlg && !out.includes(el)) out.push(el); };
    for (const n of names) {
      if (usedNames.has(n)) continue;
      const cands = scope.filter((el) => {
        const t = norm(textOf(el));
        return t.includes(n) && t.length <= 46 && !/select passenger|seat no|close/.test(t);
      }).sort((a, b) => textOf(a).length - textOf(b).length);
      for (const leaf of cands.slice(0, 3)) {
        let cur = leaf;
        for (let hop = 0; hop < 4 && cur && cur !== dlg; hop++) {
          add(cur);
          cur = cur.parentElement;
        }
      }
      if (out.length) return out;
    }
    // Naam match nahi hua (manual flow) — dialog ka pehla clickable short item.
    scope.filter((el) => {
      const t = norm(textOf(el));
      return t && t.length <= 34 &&
        !/close|select passenger|seat no|bunk|confirm/.test(t) &&
        (getComputedStyle(el).cursor === 'pointer' || el.tagName === 'BUTTON' ||
         el.getAttribute('role') || el.querySelector('input, button'));
    }).sort((a, b) => textOf(a).length - textOf(b).length).slice(0, 4).forEach(add);
    return out;
  }

  function currentStage() {
    const t = pageText();
    const path = location.pathname.toLowerCase();
    if (path.includes('payment') || path.includes('/pay') ||
        findButtons('proceed to pay').length || findButtons('pay now').length) return 'PAYMENT';

    // Passenger pehle: unticked boxes + passenger-list markers.
    // "Travelling Passengers" contact page pe bhi dikhta hai, isliye ADD NEW / counter use karo.
    const pending = checkboxes().filter((b) => !isChecked(b) && !b.disabled);
    if (pending.length && (t.includes('add new') || /passengers?\s*selected/.test(t))) return 'PASSENGERS';

    // Sirf button se, warna contact page ka "14U" seat label galat SEATS trigger karta hai.
    if (findConfirmSeatsBtn()) return 'SEATS';
    if (t.includes('contact information') && findButtons('proceed').length) return 'CONTACT';
    if (comboboxes().length >= 2 && findButtons('search').length) return 'SEARCH';
    // WL badge wala card bhi RESULTS hai (video: yellow "WL0" badge).
    if (/bunk|second class|first class|hsc/.test(t) &&
        (t.includes('available') || /\bwl\d+\b/.test(t) || t.includes('waitlist'))) return 'RESULTS';
    // Fallback: results page par route pill + class card dikhe (text pattern miss ho jaye) to bhi RESULTS.
    if (!/contact information|travelling passengers/.test(t)) {
      const route = routeHeader();
      const clsInfo = classCardInfo(CFG.travelClass);
      if (route && clsInfo) return 'RESULTS';
      if (/\/app\/trip\/search/.test(path) && (route || clsInfo)) return 'RESULTS';
    }
    return 'UNKNOWN';
  }

  // Results page ka route pill: "Kiltan – Kochi" (From – To).
  // Isi se confirm karte hain ki galat port pe search to nahi ho gaya.
  function routeHeader() {
    for (const el of document.querySelectorAll('div, span, p, h1, h2, h3')) {
      if (isHidden(el)) continue;
      const t = norm(textOf(el));
      if (!t || t.length > 44) continue;
      if (!/\s[–—-]\s/.test(t)) continue;
      const parts = t.split(/\s[–—-]\s/);
      if (parts.length !== 2) continue;
      if (!/^[a-z][a-z .]*$/i.test(parts[0]) || !/^[a-z][a-z .]*$/i.test(parts[1])) continue;
      return t;
    }
    return '';
  }

  // Seat selection loop — SEATS handler aur CONFIRM-reject recovery dono
  // isko chalate hain (v1.8.0). assignedLabels = is booking mein already try
  // ki seats — reject ke baad unhe chhod ke agla vacant seat pick hota hai.
  async function selectSeats(target) {
    usedNames = new Set();
    let selected = Math.max((seatCounter() || { selected: 0 }).selected, selectedSeatCount());
    log('select: selected ' + selected + '/' + target + ' (map ✓ = ' + selectedSeatCount() + ')');
    let guard = 0;
    let fails = 0;

    while (selected < target && guard++ < 30) {
      // 1) Agar naam-picker dialog khula hai — usme passenger choose karo.
      const dlg = findDialog();
      if (dlg) {
        const dTxt = norm(textOf(dlg));
        log('seat dialog: "' + dTxt.slice(0, 70) + '"');
        if (/no seats?|not available|sold/i.test(dTxt)) {
          log('dialog: seat available nahi — dusra seat', 'warn');
          await closeDialog(dlg);
          continue;
        }
        const boxes = dialogCheckboxes(dlg);
        // "Seat No - -" ya disabled checkbox = is passenger ki seat pehle se assigned hai.
        if (/seat no\s*-\s*-/i.test(dTxt) || (boxes.length && boxes.every((b) => b.disabled))) {
          log('dialog: passenger already assigned — close karke next', 'warn');
          const hit = chosenNames.find((n) => dTxt.includes(n));
          if (hit) usedNames.add(hit);
          selected = Math.max(selected, selectedSeatCount(), usedNames.size);
          log('counted → ' + selected + '/' + target);
          await closeDialog(dlg);
          continue;
        }

        let assigned = false;
        const tick = tickDialogPassenger(dlg);
        if (tick === 'tick') {
          assigned = await waitForSeatAssign();
        } else if (tick === 'already') {
          assigned = true;
        } else {
          // Fallback: checkbox na ho to naam row pe click (purana flow).
          const cands = dialogPassengerCandidates(dlg);
          if (cands.length) {
            for (const el of cands.slice(0, 6)) {
              await clickEl(el, 'dialog passenger: ' + norm(textOf(el)).slice(0, 26));
              if (await waitForSeatAssign()) { assigned = true; break; }
            }
          } else {
            log('dialog mein passenger nahi mila — Scan dabao', 'err');
          }
        }

        if (!assigned) {
          // Aakhri try: span/label pe click (unchecked checkbox ko tick kar deta hai).
          const box = dlg.querySelector('input[type="checkbox"]');
          const lab = box && box.parentElement;
          if (lab && findDialog()) {
            await clickEl(lab, 'passenger label (last try)');
            assigned = await waitForSeatAssign();
          }
        }

        if (findDialog()) await closeDialog(dlg, 'after assign');

        if (assigned || !findDialog()) {
          const hit = lastPickedName && chosenNames.find((n) => lastPickedName.includes(n));
          if (hit) usedNames.add(hit);
          else {
            const remaining = chosenNames.filter((n) => !usedNames.has(n));
            if (remaining.length) usedNames.add(remaining[0]);
            else usedNames.add('first');
          }
          const c = seatCounter();
          selected = Math.max(selected + 1, c ? c.selected : 0, selectedSeatCount(), usedNames.size);
          log('seat assigned ✓ · ' + (hit || lastPickedName || '?') + ' · ' + selected + '/' + target);
          continue;
        }
        log('dialog mein seat assign nahi hua — rukh raha hoon', 'err');
        fatalStop = true;
        stop();
        return Math.max(selected, (seatCounter() || { selected: 0 }).selected, selectedSeatCount());
      }

      // 2) Agla vacant seat click karo (pehle try ki seats chhod ke).
      // v1.8.16: center/middle preference — edge/first seats par race zyada hoti hai.
      let allSeats = seatCandidates();
      let seats = allSeats.filter(isVacantSeat)
        .filter((s) => !assignedLabels.has(seatLabelOf(s)));
      if (!seats.length && assignedLabels.size) {
        log('excluded seats bhi khatam — full re-pick', 'warn');
        assignedLabels.clear();
        seats = allSeats.filter(isVacantSeat);
      }
      if (!seats.length) {
        log('vacant seats khatam — ' + selected + '/' + target + ' (total=' + allSeats.length + ')', 'err');
        if (allSeats.length === 0) {
          seatDump();
          envDump();
        }
        return selected;
      }
      const mid = Math.floor((seats.length - 1) / 2);
      const ranked = seats.map((el, i) => ({ el, i, d: Math.abs(i - mid) }))
        .sort((a, b) => a.d - b.d || a.i - b.i);
      const s = ranked[0].el;
      const label = seatLabelOf(s);
      assignedLabels.add(label);
      log('seat try → ' + label + ' (' + selected + '/' + target + ')');
      const ok = await clickEl(s, 'seat ' + label);
      if (!ok) {
        fails++;
        if (fails >= 3) {
          fatalStop = true;
          log('3 baar click fail — assistant band (Esc dabao)', 'err');
          stop();
          return selected;
        }
      } else fails = 0;
      // Dialog ya seat-count change ka fast wait.
      await waitFor(() => !!findDialog() || selectedSeatCount() > selected, 1200, 80);
    }

    return Math.max(selected, (seatCounter() || { selected: 0 }).selected, selectedSeatCount());
  }

  const handlers = {
    SEARCH: async function () {
      const fromOk = await fillLocation('From', CFG.from);
      const toOk = await fillLocation('To', CFG.to);
      const dateOk = await fillDate(CFG.date);
      if (!fromOk || !toOk || !dateOk) {
        log('From/To/Date set nahi hua — SEARCH nahi dabaya (retry hoga)', 'err');
        return false;
      }
      const btn = findButtons('search')[0];
      if (!btn) { log('SEARCH button nahi mila', 'err'); return false; }
      await clickEl(btn, 'SEARCH');
      watchN = 0;       // nayi search — watcher ka purana count hatao
      lastWatchAt = 0;
      routeLogged = false;
      setWatchStatus('');
      return true;
    },

    RESULTS: async function () {
      // Safety: route pill check — galat From/To pe search hua to aage mat badho.
      const route = routeHeader();
      if (route) {
        const parts = route.split(/\s[–—-]\s/);
        const left = norm(parts[0]).toLowerCase();
        const right = norm(parts[1]).toLowerCase();
        const from = norm(CFG.from).toLowerCase();
        const to = norm(CFG.to).toLowerCase();
        if (left !== from || right !== to) {
          routeFails++;
          log('ROUTE GALAT: "' + route + '" ≠ ' + CFG.from + ' → ' + CFG.to +
            ' (try ' + routeFails + '/3)', 'err');
          if (routeFails >= 3) {
            fatalStop = true;
            log('3 baar route galat — assistant band (Esc dabao)', 'err');
            stop();
          } else {
            completed.delete('SEARCH'); // SEARCH dobara chalega — From/To theek hoga
            researchUnlocked = true;    // (SEARCH-skip rule ki exception)
          }
          return false;
        }
        // Watch ke har tick pe log mat karo — ek baar kaafi hai.
        if (!routeLogged) { log('route ✓ ' + route); routeLogged = true; }
      }

      const info = classCardInfo(CFG.travelClass);
      if (!info) { await watchTick('card nahi mila'); return false; }

      // Seat khali (OPEN) ya waitlist slot khula (WL1+) — booking aage.
      const bookable = info.state === 'OPEN' || info.state === 'WL_OPEN';
      if (bookable) {
        if (watchN > 0) {
          setWatchStatus('');
          notify('🚢 SEAT KHULA!',
            CFG.travelClass + ' ' + info.state +
            (info.count != null ? ' ' + info.count : '') + ' — booking aage badha raha hoon');
          watchN = 0;
        }
        log('card text: "' + info.text.slice(0, 90) + '"');
        await clickEl(info.el, CFG.travelClass + ' class');
        if (CFG.dryRun) return true;
        // Click ke baad stage badalne ka wait (fast poll, max 4s).
        const moved = await waitFor(() => currentStage() !== 'RESULTS', 4000, 120);
        const st = currentStage();
        if (!moved && st === 'RESULTS') {
          log('click ke baad bhi RESULTS — seat gaya, dobara watch', 'warn');
          return false;
        }
        return true;
      }

      // FULL / WL0 / UNKNOWN → waitlist watcher (5s poll, throttled log).
      await watchTick(info.state + (info.count != null ? info.count : ''));
      return false;
    },

    PASSENGERS: async function () {
      const rows = logPassengerRows('');
      if (!rows.length) {
        log('koi named passenger row nahi mili — filter checkbox chhod diye', 'err');
        return false;
      }
      const { picks } = pickPassengerEls();
      if (!picks.length) { log('passenger checkbox nahi mila', 'err'); return false; }
      log('picks: ' + picks.length);

      let okCount = 0;
      for (const b of picks) {
        if (await tickPassenger(b)) okCount++;
      }
      chosenNames = picks.map((b) => firstNameKey(rowTextNear(b))).filter(Boolean);
      log('chosen passengers: ' + chosenNames.join(', '));
      neededSeats = picks.length;
      if (!CFG.dryRun) {
        const after = logPassengerRows('after: ');
        log('selected count: ' + after.filter((r) => isChecked(r.el)).length + ' · tick ok: ' + okCount);
      }

      // PROCEED: click + stage-advance verify + reject retry (v1.8.2).
      // "bookings are currently unavailable" jaise reject pe script idle nahi
      // hoga — toast clear → dobara click (×3), phir 🔔 + manual stop.
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (attempt > 1) {
          const stNow = currentStage();
          if (stNow !== 'PASSENGERS') {
            if (stNow === 'UNKNOWN') { log('stage UNKNOWN — chhod do, loop dobara detect karega', 'warn'); return false; }
            log('PROCEED ✓ (page already → ' + stNow + ')');
            return true;
          }
        }
        // Tick hone ke baad PROCEED enable hota hai — thoda wait karo.
        let btn = findProceedNear('travelling passengers');
        for (let i = 0; i < 12 && btn && (btn.disabled || btn.getAttribute('aria-disabled') === 'true'); i++) {
          await sleep(250);
          btn = findProceedNear('travelling passengers');
        }
        if (!btn) { log('PROCEED nahi mila', 'err'); return false; }
        if (btn.disabled && !CFG.dryRun) { log('PROCEED abhi bhi disabled', 'err'); return false; }
        await clickEl(btn, 'PROCEED (passengers)' + (attempt > 1 ? ' retry ' + attempt + '/3' : ''));
        if (CFG.dryRun) return true;

        let fail = '';
        let next = '';
        for (let i = 0; i < 20; i++) {
          await sleep(250);
          const st = currentStage();
          if (st !== 'PASSENGERS' && st !== 'UNKNOWN') { next = st; break; }
          fail = logErrorToast();
          if (fail && i >= 6) break; // toast aaya aur stage nahi badla
        }
        if (next) { log('PROCEED ✓ → ' + next); return true; }
        if (fail) {
          if (isBookingUnavailableToast(fail)) {
            log('PROCEED reject server-side: "' + fail.slice(0, 140) + '" — retry bekaar (booking API unavailable)', 'err');
            notify('🛑 BOOKING UNAVAILABLE', 'Portal/booking API ne reject kiya. Manual bhi same aayega — RVE/support check (traceId DevTools me).');
            fatalStop = true;
            stop();
            return false;
          }
          log('PROCEED reject: "' + fail.slice(0, 140) + '" — retry hoga', 'err');
          await waitToastClear(6000);
        } else {
          log('PROCEED ke baad page aage nahi badha — retry', 'warn');
        }
      }
      notify('🛑 PROCEED FAIL', 'Passengers ke baad page aage nahi badha (3 try) — ab aap khud dabao');
      fatalStop = true;
      stop();
      return false;
    },

    SEATS: async function () {
      const target = parseSeatCounter() || neededSeats || 1;

      // Dry run: jitni seats chahiye utni highlight + CONFIRM SEATS.
      if (CFG.dryRun) {
        const all0 = seatCandidates();
        const vacant0 = all0.filter(isVacantSeat);
        log('seats: total ' + all0.length + ' · vacant ' + vacant0.length + ' · need ' + target);
        if (!vacant0.length) { log('koi vacant seat nahi mila', 'err'); return false; }
        const n = Math.min(target, vacant0.length);
        for (let i = 0; i < n; i++) {
          await clickEl(vacant0[i], 'seat ' + seatLabelOf(vacant0[i]) + ' (' + (i + 1) + '/' + target + ')');
        }
        const cbtn = findConfirmSeatsBtn();
        if (cbtn) await clickEl(cbtn, 'CONFIRM SEATS');
        else log('CONFIRM SEATS nahi mila', 'err');
        return true;
      }

      assignedLabels = new Set(); // is round mein try ki seats (recovery ke liye)
      let selected = await selectSeats(target);
      if (selected < target) {
        log('seats select nahi hue (' + selected + '/' + target + ')', 'err');
        return false;
      }
      log('seats ready ✓ · ' + selected + '/' + target);

      // CONFIRM SEATS: ruk ke click, phir verify CONTACT/PAYMENT.
      // v1.8.0: reject ("waitlist"/"not eligible" toast) pe recovery —
      //   toast clear → stage settle → failed seat chhod ke fresh pick → retry.
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (attempt === 1) {
          // Seat assign ke turant baad server sync ka chhota wait (poll).
          await sleep(400);
          await waitFor(() => !findErrorToast(), 1200, 120);
          if (logErrorToast('pehle se: ')) {
            log('toast ka wait (max 4s)', 'warn');
            await waitToastClear(4000);
          }
        } else {
          log('CONFIRM SEATS retry ' + attempt + '/3 (fresh seat pick)', 'warn');
          if (await waitToastClear(8000)) log('toast abhi bhi hai — 3s aur', 'warn');
          await sleep(600);
          logErrorToast('retry pe: ');
          let stNow = currentStage();
          if (stNow === 'CONTACT' || stNow === 'PAYMENT') { log('CONFIRM SEATS ✓ → ' + stNow); return true; }
          // Reject ke baad site kabhi /trip/cart ya UNKNOWN transition me chali jati hai;
          // thoda wait karo — SEATS wapas aaye to fresh seat pick karo.
          if (stNow !== 'SEATS') {
            log('stage abhi ' + stNow + ' — SEATS wapas aane ka wait (max 10s)', 'warn');
            const back = await waitFor(() => {
              const s = currentStage();
              return s === 'SEATS' || s === 'CONTACT' || s === 'PAYMENT';
            }, 10000, 250);
            stNow = currentStage();
            if (!back) log('SEATS wapas nahi aaya (' + stNow + ')', 'warn');
          }
          if (stNow === 'CONTACT' || stNow === 'PAYMENT') { log('CONFIRM SEATS ✓ → ' + stNow); return true; }
          if (stNow === 'SEATS') {
            log('failed seats chhod ke dobara pick (' + assignedLabels.size + ' exclude)', 'warn');
            selected = await selectSeats(target);
            if (selected < target) {
              log('re-select nahi hua (' + selected + '/' + target + ') — wapas try', 'err');
              continue;
            }
            log('seats ready ✓ · ' + selected + '/' + target);
            await sleep(400);
          } else {
            log('stage abhi ' + stNow + ' — seat re-pick skip', 'warn');
          }
        }

        let btn = findConfirmSeatsBtn();
        for (let i = 0; i < 30 && btn && btn.disabled; i++) {
          await sleep(150);
          btn = findConfirmSeatsBtn();
        }
        if (!btn) { logConfirmSeatsBtns(''); log('CONFIRM SEATS nahi mila', 'err'); return false; }
        if (btn.disabled) {
          logConfirmSeatsBtns('');
          const c = seatCounter();
          log('seat counter: ' + (c ? c.selected + '/' + c.needed : 'nahi mila'), 'warn');
          log('CONFIRM SEATS abhi bhi disabled [' + describe(btn) + ']', 'err');
          return false;
        }

        await humanDelay();
        await clickEl(btn, 'CONFIRM SEATS');

        let fail = '';
        for (let i = 0; i < 24; i++) {
          await sleep(250);
          const st = currentStage();
          if (st === 'CONTACT' || st === 'PAYMENT') { log('CONFIRM SEATS ✓ → ' + st); return true; }
          fail = logErrorToast();
          if (fail) break;
        }
        if (fail) log('portal ne reject kiya: "' + fail.slice(0, 140) + '" — recovery hoga', 'err');
        else log('CONTACT page nahi aaya — recovery hoga', 'err');
        confirmFails++;
      }
      log('CONFIRM SEATS 3 baar fail — ab aap khud dabao (Esc ready)', 'err');
      fatalStop = true;
      stop();
      return false;
    },

    CONTACT: async function () {
      if (CFG.dryRun) {
        const dbtn = findProceedNear('contact information');
        if (!dbtn) { log('PROCEED (contact) nahi mila', 'err'); return false; }
        await clickEl(dbtn, 'PROCEED (contact)');
        log('DRY RUN → yahin payment pe rukna tha', 'warn');
        return true;
      }
      // Verify (v1.8.2): asli payment hold timer dikhe tabhi stop banner —
      // PROCEED reject pe bhi pehle jaisa galat "payment ready" nahi dikhega.
      const paymentReady = () => {
        if (currentStage() === 'PAYMENT') return true;
        return /seats? (?:are )?safe for\s*\d|reserved for the next\s*\d/.test(pageText());
      };
      for (let attempt = 1; attempt <= 3; attempt++) {
        const btn = findProceedNear('contact information');
        if (!btn) {
          // Button gayab ho gaya — ho sakta hai payment/loading me chala gaya.
          for (let i = 0; i < 10; i++) {
            if (paymentReady()) { log('CONTACT ✓ → PAYMENT'); stopAtPayment(); return true; }
            await sleep(500);
          }
          log('PROCEED (contact) nahi mila', 'err');
          return false;
        }
        await clickEl(btn, 'PROCEED (contact)' + (attempt > 1 ? ' retry ' + attempt + '/3' : ''));
        let fail = '';
        let okPay = false;
        for (let i = 0; i < 20; i++) {
          await sleep(500);
          if (paymentReady()) { okPay = true; break; }
          fail = logErrorToast();
          if (fail && i >= 3) break;
        }
        if (okPay) { log('CONTACT ✓ → PAYMENT'); stopAtPayment(); return true; }
        if (fail) {
          if (isBookingUnavailableToast(fail)) {
            log('CONTACT reject server-side: "' + fail.slice(0, 140) + '" — retry bekaar (booking API unavailable)', 'err');
            notify('🛑 BOOKING UNAVAILABLE', 'Portal/booking API ne reject kiya. Manual bhi same aayega — RVE/support check (traceId DevTools me).');
            fatalStop = true;
            stop();
            return false;
          }
          log('CONTACT PROCEED reject: "' + fail.slice(0, 140) + '" — retry hoga', 'err');
          await waitToastClear(6000);
        } else {
          // Button gayab but payment marker abhi nahi — thoda aur wait.
          for (let i = 0; i < 8; i++) {
            if (paymentReady()) { okPay = true; break; }
            await sleep(500);
          }
          if (okPay) { log('CONTACT ✓ → PAYMENT'); stopAtPayment(); return true; }
          log('PROCEED (contact) ke baad payment nahi aaya — retry', 'warn');
        }
        await humanDelay();
      }
      notify('🛑 CONTACT FAIL', 'Payment page nahi aaya (3 try) — ab aap khud dabao');
      fatalStop = true;
      stop();
      return false;
    },

    PAYMENT: async function () {
      stopAtPayment();
      return true;
    },
  };

  /* ------------------------------------------------------------------ *
   * Main loop
   * ------------------------------------------------------------------ */

  async function loop() {
    if (running) return;
    running = true;
    aborted = false;
    log('Assistant started' + (CFG.dryRun ? ' (DRY RUN)' : ''));
    while (!aborted && CFG.armed && !fatalStop) {
      // v1.8.3: session expire hone pe site khud /login bhej deti hai. Wahan
      // watcher kabhi reload/refresh na kare (warna login loop) — sirf alert.
      if (isLoginPage()) {
        if (!loginAlerted) {
          loginAlerted = true;
          setWatchStatus('LOGIN chahiye');
          notify('🔐 LOGIN CHAHIYE',
            'Session expire ho gaya — manually login karo. Login ke baad auto-resume ho jayega.');
        }
        await sleep(2000);
        continue;
      }
      const s = currentStage();
      // Stage hysteresis (v1.8.0): naya stage 2 consecutive ticks same ho
      // tabhi act karo — transition ke beech ka ek-tick blip ignore hota hai
      // (10:30 test mein isse hi SEARCH tak wapas bounce hua tha).
      if (s === candStage) candN++;
      else { candStage = s; candN = 1; }
      logErrorToast();
      if (candN < 2) { await sleep(250); continue; }
      const stage = s;
      const stageChanged = stage !== lastStage;
      if (stageChanged) { log('Stage → ' + stage); lastStage = stage; }
      if (stage === 'UNKNOWN') {
        if (!loop._unkN) loop._unkN = 0;
        loop._unkN++;
        if (loop._unkN === 1 || loop._unkN % 25 === 0) {
          const route = routeHeader();
          const cls = classCardInfo(CFG.travelClass);
          log('UNKNOWN debug: route=' + (route || '-') + ' class=' + (cls ? cls.state : '-') + ' url=' + location.pathname, 'warn');
        }
        await sleep(800);
        continue;
      }
      loop._unkN = 0;
      // SEARCH ek hi baar: PASSENGERS/SEATS ke baad kabhi dobara nahi
      // (sirf route-mismatch wali exception — researchUnlocked).
      if (stage === 'SEARCH' && !researchUnlocked &&
          ['PASSENGERS', 'SEATS', 'CONTACT', 'PAYMENT'].some((k) => completed.has(k))) {
        if (stageChanged) log('SEARCH skip — pehle se aage badh chuke hain (route mismatch chhod ke)', 'warn');
        await sleep(2500);
        continue;
      }
      if (completed.has(stage)) { await sleep(700); continue; }
      try {
        const ok = await handlers[stage]();
        if (ok && !aborted) { completed.add(stage); log('done ✓ ' + stage); }
      } catch (e) {
        log('error: ' + (e && e.message ? e.message : e), 'err');
      }
      await sleep(500);
    }
    running = false;
    if (aborted) log('stopped');
  }

  function start() {
    CFG.armed = true;
    aborted = false;
    fatalStop = false;
    confirmFails = 0;
    lastErrToast = '';
    routeFails = 0;
    researchUnlocked = false;
    watchN = 0;
    lastWatchAt = 0;
    routeLogged = false;
    candStage = '';
    candN = 0;
    stopped = false;
    refreshN = 0;
    refreshFails = 0;
    refreshing = false;
    loginAlerted = false;
    holdTimers.forEach(clearTimeout);
    holdTimers = [];
    setWatchStatus('');
    completed = new Set();
    lastStage = '';
    saveCfg();
    syncUI();
    const auth = authState();
    loginWarned = false;
    if (!auth.loggedIn) {
      loginWarned = true;
      log('⚠ logged out (' + auth.desc + ') — availability watch chalegi, par booking pe site login maangegi (abhi login kar lo)', 'err');
      notify('🔐 LOGIN KARO', 'ARM se pehle login kar lo — warna seat khulte hi login page aayega.');
    }
    loop();
  }

  function stop() {
    CFG.armed = false;
    aborted = true;
    setWatchStatus('');
    saveCfg();
    syncUI();
  }

  // Payment hold ke liye reminder (v1.8.0): ~4:00 aur ~1:00 pe notification —
  // background tab mein bhi awaaz/vibrate se pata chalega.
  function scheduleHoldReminders(mmss) {
    holdTimers.forEach(clearTimeout);
    holdTimers = [];
    const p = String(mmss).split(':');
    const total = Number(p[0]) * 60 + Number(p[1]);
    if (!isFinite(total) || total <= 0) return;
    [240, 60].forEach((sec) => {
      if (total <= sec + 20) return; // itna time hi nahi bacha
      holdTimers.push(setTimeout(() => {
        notify('⏳ PAY KARO — ' + Math.round(sec / 60) + ' MIN BACHA',
          'Seat chali jayegi — abhi pay karo (payment main kabhi nahi karunga)');
      }, (total - sec) * 1000));
    });
    log('payment reminders set: ~4:00 aur ~1:00 pe (hold ' + mmss + ')', 'warn');
  }

  function stopAtPayment() {
    if (stopped) return;
    stopped = true;
    stop();
    const t = norm(textOf(document.body));
    const m = t.match(/(?:reserved for the next|seats? (?:are )?safe for)\s*(\d{1,2}:\d{2})/);
    const timer = m ? ' · bacha hua time: ' + m[1] : '';
    const box = document.createElement('div');
    box.id = PREFIX + 'stop';
    box.innerHTML =
      '<div style="font-size:20px;font-weight:800;margin-bottom:6px">🛑 PAYMENT — AB AAP KHUD KARO</div>' +
      '<div style="font-size:14px">Sab fill ho gaya. Main payment/captcha/OTP kabhi nahi chhoota.' + timer + '</div>' +
      '<button id="' + PREFIX + 'stop-close" style="margin-top:12px;padding:9px 16px;border:0;border-radius:8px;background:#fff;color:#b3261e;font-weight:700">OK, samajh gaya</button>';
    Object.assign(box.style, {
      position: 'fixed', left: '50%', top: '18%', transform: 'translateX(-50%)',
      width: 'min(92vw, 420px)', zIndex: '2147483646', background: '#b3261e', color: '#fff',
      padding: '18px', borderRadius: '14px', boxShadow: '0 8px 30px rgba(0,0,0,.45)',
      fontFamily: 'system-ui, sans-serif', textAlign: 'center',
    });
    document.body.appendChild(box);
    box.querySelector('#' + PREFIX + 'stop-close').onclick = () => box.remove();
    notify('🛑 PAYMENT — AB AAP KHUD KARO',
      'Sab fill ho gaya. Payment/captcha/OTP kabhi nahi chhoota.' + timer);
    if (m) scheduleHoldReminders(m[1]);
  }

  /* ------------------------------------------------------------------ *
   * UI
   * ------------------------------------------------------------------ */

  const CSS = `
    #${PREFIX}bubble{position:fixed;right:14px;bottom:18px;z-index:2147483645;width:56px;height:56px;
      border-radius:50%;background:#0b6b58;color:#fff;border:2px solid #fff;box-shadow:0 4px 18px rgba(0,0,0,.35);
      font-size:26px;line-height:52px;text-align:center;cursor:pointer;user-select:none;touch-action:none}
    #${PREFIX}status{position:absolute;bottom:calc(100% + 8px);right:0;white-space:nowrap;
      background:#17212b;color:#fff;font:700 11px/1.2 system-ui,sans-serif;padding:5px 9px;
      border-radius:999px;box-shadow:0 2px 8px rgba(0,0,0,.3);display:none;pointer-events:none}
    #${PREFIX}status.on{display:block}
    #${PREFIX}panel{position:fixed;right:12px;bottom:84px;z-index:2147483645;width:min(94vw,340px);
      max-height:74vh;overflow:auto;background:#fff;color:#17212b;border-radius:14px;padding:14px;
      box-shadow:0 10px 34px rgba(0,0,0,.35);font:13px/1.4 system-ui,sans-serif;display:none}
    #${PREFIX}panel.open{display:block}
    #${PREFIX}panel h3{margin:0 0 4px;font-size:16px}
    #${PREFIX}panel .sub{font-size:11px;color:#667;margin-bottom:10px}
    #${PREFIX}panel label{display:block;font-size:11px;font-weight:700;margin:8px 0 3px;color:#445}
    #${PREFIX}panel input[type=text],#${PREFIX}panel select{width:100%;box-sizing:border-box;padding:8px;
      border:1px solid #ccd;border-radius:7px;font-size:13px;background:#fff;color:#17212b}
    #${PREFIX}panel .row{display:flex;gap:8px}
    #${PREFIX}panel .row>*{flex:1}
    #${PREFIX}panel .toggles{display:flex;gap:8px;margin-top:10px}
    #${PREFIX}panel .toggles button{flex:1;padding:9px;border:0;border-radius:8px;font-weight:700;cursor:pointer}
    #${PREFIX}arm{background:#0b6b58;color:#fff}#${PREFIX}arm.off{background:#e8ecef;color:#333}
    #${PREFIX}dry{background:#e8ecef;color:#333}#${PREFIX}dry.on{background:#ff9800;color:#fff}
    #${PREFIX}panel .actions{display:flex;gap:8px;margin-top:8px}
    #${PREFIX}panel .actions button{flex:1;padding:9px;border:1px solid #ccd;border-radius:8px;background:#fff;cursor:pointer;font-weight:600}
    #${PREFIX}log{margin-top:10px;background:#f4f6f8;border-radius:8px;padding:8px;font:11px/1.5 monospace;
      max-height:130px;overflow:auto;white-space:pre-wrap}
    #${PREFIX}panel .warn{font-size:10px;color:#a4400c;margin-top:8px}
  `;

  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  const bubble = document.createElement('div');
  bubble.id = PREFIX + 'bubble';
  bubble.textContent = '⚓';
  bubble.title = 'Lakshadweep Assistant';
  document.body.appendChild(bubble);

  // v1.8.1: watcher live status chip — bubble ke upar, drag ke saath chalta hai.
  // Log throttled hoti hai (#6 ke baad hi), isliye chip se pata chalta hai
  // ki watcher abhi zinda hai ya nahi (jaise "WL0 · #12").
  const statusChip = document.createElement('div');
  statusChip.id = PREFIX + 'status';
  bubble.appendChild(statusChip);

  function setWatchStatus(text) {
    if (!text) { statusChip.classList.remove('on'); statusChip.textContent = ''; return; }
    statusChip.textContent = text;
    statusChip.classList.add('on');
  }

  const PORTS = ['Agatti','Amini','Androth','Bangaram','Beypore','Bitra','Chetlat','Kadmat','Kalpeni','Kavaratti','Kiltan','Kochi','Mangalore','Minicoy'];
  const portOptions = (sel) => '<option value="">Select port</option>' +
    PORTS.map((p) => '<option value="' + p.toLowerCase() + '"' + (sel === p.toLowerCase() ? ' selected' : '') + '>' + p + '</option>').join('');

  const panel = document.createElement('div');
  panel.id = PREFIX + 'panel';
  panel.innerHTML =
    '<h3>⚓ Lakshadweep Assistant</h3>' +
    '<div class="sub">Waitlist watcher · payment aap karoge</div>' +
    '<label>From</label><select id="' + PREFIX + 'from">' + portOptions(norm(CFG.from)) + '</select>' +
    '<label>To</label><select id="' + PREFIX + 'to">' + portOptions(norm(CFG.to)) + '</select>' +
    '<div class="row"><div><label>Date (DD/MM/YYYY)</label><input type="text" id="' + PREFIX + 'date"></div>' +
    '<div><label>Class</label><select id="' + PREFIX + 'cls">' +
      '<option>BUNK</option><option>SECOND CLASS</option><option>FIRST CLASS</option><option>HSC GENERAL</option></select></div></div>' +
    '<label>Passengers (comma names, blank = first)</label><input type="text" id="' + PREFIX + 'pax" placeholder="chhod do to pehla"> ' +
    '<div class="toggles"><button id="' + PREFIX + 'arm">ARM</button><button id="' + PREFIX + 'dry">DRY RUN</button></div>' +
    '<div class="actions"><button id="' + PREFIX + 'paxonly">Pax only</button><button id="' + PREFIX + 'fill">Fill only</button></div>' +
    '<div class="actions"><button id="' + PREFIX + 'run">Run now</button><button id="' + PREFIX + 'halt">Stop (Esc)</button></div>' +
    '<div class="actions"><button id="' + PREFIX + 'copylog">Copy log</button><button id="' + PREFIX + 'dump">Dump DOM</button><button id="' + PREFIX + 'scan">Scan</button></div>' +
    '<div id="' + PREFIX + 'log"></div>' +
    '<div class="warn">Note: IRCTC ToS automated access allow nahi karte. Slow, personal use hi karo.</div>';
  document.body.appendChild(panel);

  // Panel ke andar ke events portal tak na jayein — warna portal ke document handlers
  // (popover/payment bar close) trigger ho jate hain.
  // Capture phase mein nahi rokna, warna panel ke andar ke buttons tak event hi nahi
  // pahunchta (v1.5.0 ka bug). Bubble phase mein roko — target handlers pehle chal jate hain.
  ['pointerdown', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend', 'contextmenu']
    .forEach((type) => panel.addEventListener(type, (e) => e.stopPropagation(), false));

  const $ = (id) => document.getElementById(PREFIX + id);

  // v1.8.3: log sessionStorage mein bhi save — reload fallback ke baad bhi
  // Copy log poori history deti hai (refresh → auto-resume → watch chain).
  const LOG_KEY = 'lkp_assistant_log';
  const LOG_MAX = 200;

  function renderLogLine(time, msg, kind) {
    const el = $('log');
    if (!el) return;
    const color = kind === 'err' ? '#c62828' : kind === 'warn' ? '#e65100' : '#264';
    const line = document.createElement('div');
    line.style.color = color;
    line.textContent = time + '  ' + msg;
    el.appendChild(line);
    while (el.childNodes.length > 120) el.removeChild(el.firstChild);
    el.scrollTop = el.scrollHeight;
  }

  function log(msg, kind) {
    const time = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    renderLogLine(time, msg, kind);
    try {
      const raw = sessionStorage.getItem(LOG_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      arr.push({ t: time, m: msg, k: kind || '' });
      while (arr.length > LOG_MAX) arr.shift();
      sessionStorage.setItem(LOG_KEY, JSON.stringify(arr));
    } catch (e) { /* storage full/blocked — panel log phir bhi chalta hai */ }
  }

  function restoreLog() {
    try {
      const raw = sessionStorage.getItem(LOG_KEY);
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return;
      arr.forEach((x) => renderLogLine(x.t, x.m, x.k));
    } catch (e) { /* ignore */ }
  }

  /* --- v1.8.21: diagnostic network spy (read-only) ------------------- *
   * Sirf site ke apne /api/v1/voyage-route + /api/v1/booking responses
   * padh ke log karta hai — koi extra request nahi, request/response
   * chhedta nahi. "bookings are currently unavailable" ka asli server
   * response / payload diff / x-token timing pakadne ke liye.
   * ------------------------------------------------------------------ */
  const NET_RE = /\/api\/v1\/(voyage-route|booking)(?:[/?]|$)/;
  let netTokenSeen = '';
  try { netTokenSeen = sessionStorage.getItem('x-token') || ''; } catch (e) { /* ignore */ }

  function netMask(v) {
    const s = String(v || '');
    return s ? '…' + s.slice(-6) + '#' + s.length : '(none)';
  }

  // Site ke useRequest jaisa hi decrypt (encrypted response readable banane ke liye).
  function netDecode(raw) {
    if (raw == null || raw === '') return null;
    let j = raw;
    if (typeof raw === 'string') {
      try { j = JSON.parse(raw); } catch (e) { return raw; }
    }
    try {
      if (j && j.isEncrypted && typeof j.data === 'string') {
        const t = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
        const d = j.data;
        const off = t.indexOf(d[0]) - 25;
        const bin = atob(d.slice(1, off + 1) + d.slice(2 * off + 1));
        const s = bin.indexOf('{');
        return JSON.parse(s >= 0 ? bin.slice(s) : bin);
      }
    } catch (e) { /* decode fail → raw hi dikhao */ }
    return j;
  }

  function netShort(v, max) {
    let s;
    try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch (e) { s = String(v); }
    s = String(s == null ? '' : s).replace(/\s+/g, ' ');
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function netReqInfo(url, body) {
    const bits = [];
    let obj = body;
    if (typeof obj === 'string') { try { obj = JSON.parse(obj); } catch (e) { /* raw */ } }
    if (obj && typeof obj === 'object') {
      if (Array.isArray(obj.passengerAndShipSeatDetails)) {
        bits.push('routeIds=' + JSON.stringify(obj.routeIds) + ' class=' + obj.seatClass +
          ' type=' + obj.bookingType + '/' + obj.bookingSource);
        bits.push('fp=' + (obj.fingerprint ? 'yes' : 'MISSING'));
        bits.push('pax=[' + obj.passengerAndShipSeatDetails.map((d) => {
          let x = (d.passengerId != null ? 'id' + d.passengerId : 'id-') + ':' + (d.shipSeatId || 'noseat');
          if (d.waitlistPreference) x += ':WL';
          if (d.waitlistPriority != null) x += ':wp' + d.waitlistPriority;
          if (d.position != null) x += ':pos' + d.position;
          return x;
        }).join(', ') + ']');
        if (obj.permitApplicationNo) bits.push('permit=' + obj.permitApplicationNo);
      } else if (obj.bookingId || obj.contactInfo) {
        bits.push('bookingId=' + (obj.bookingId || '?'));
        if (obj.contactInfo) {
          bits.push('contact=' + (obj.contactInfo.name ? 'Y' : 'N') + '/' +
            (obj.contactInfo.email ? 'Y' : 'N') + '/' + (obj.contactInfo.mobileNumber ? 'Y' : 'N'));
        }
        if (obj.paymentDetails) bits.push('pay=' + (obj.paymentDetails.paymentMode || '-'));
        bits.push('allConfirmed=' + String(obj.bookOnlyIfAllConfirmed));
      } else {
        bits.push('body=' + netShort(obj, 180));
      }
    } else if (body != null && body !== '') {
      bits.push('body=' + netShort(body, 140));
    }
    return bits.join(' ');
  }

  function netResInfo(url, status, raw, headers) {
    const bits = [];
    const xt = (headers && (headers['x-token'] || headers['X-Token'])) || '';
    if (xt) {
      const changed = xt !== netTokenSeen;
      netTokenSeen = xt;
      bits.push('x-token=' + netMask(xt) + (changed ? '(new)' : '(same)'));
    }
    const dec = netDecode(raw);
    return { bits, dec, xt };
  }

  function netLog(method, url, body, xtReq, status, raw, resHeaders, ms) {
    try {
      if (!NET_RE.test(String(url || ''))) return;
      const path = String(url || '').replace(/^https?:\/\/[^/]+/i, '');
      const info = netResInfo(url, status, raw, resHeaders);
      const ok = status >= 200 && status < 300 && !(info.dec && info.dec.error);
      // Calendar availability ka har-refresh success noise hai — sirf error log karo.
      if (ok && /calendar-availability/.test(path)) return;
      const out = ['NET', method, path.slice(0, 170), '→', String(status), Math.round(ms) + 'ms'];
      const req = netReqInfo(url, body);
      if (req) out.push('req{' + req + '}');
      if (xtReq) out.push('hdr.x-token=' + netMask(xtReq));
      if (info.bits.length) out.push(info.bits.join(' '));
      const dec = info.dec;
      if (ok) {
        if (dec && typeof dec === 'object') {
          if (/\/seats\/layout/.test(path)) {
            let js = '';
            try { js = JSON.stringify(dec); } catch (e) { /* ignore */ }
            const av = (js.match(/"status":"AVAILABLE"/g) || []).length;
            const m = js.match(/"totalNonPwdAvailableSeatCount":(\d+)[^}]*"totalPwdAvailableSeatCount":(\d+)/);
            out.push('ok availSeats=' + av + (m ? ' nonPwd=' + m[1] + ' pwd=' + m[2] : ''));
          } else if (/\/v1\/booking/.test(path)) {
            out.push('ok ' + netShort(dec, 600));
          } else {
            out.push('ok');
          }
        }
      } else if (dec && typeof dec === 'object' && dec.error) {
        out.push('ERR ' + netShort(dec.error, 500));
      } else {
        out.push('ERR raw=' + netShort(dec != null ? dec : raw, 320));
      }
      // Response headers me trace/request id ho to alag line me (masked nahi — debugging ke liye).
      const hk = Object.keys(resHeaders || {}).filter((k) => /trace|request-id|ray|server|date|content-type/i.test(k));
      if (!ok && hk.length) out.push('rh{' + hk.map((k) => k + '=' + String(resHeaders[k]).slice(0, 60)).join('; ') + '}');
      log(out.join(' '), ok ? '' : 'err');
    } catch (e) { /* spy kabhi booking flow na tode */ }
  }

  function installNetSpy() {
    if (window.__lkpNetSpy) return;
    window.__lkpNetSpy = true;
    if (typeof window.fetch === 'function') {
      const origFetch = window.fetch;
      window.fetch = function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        let body = init && init.body;
        let xt = '';
        try {
          const hs = (init && init.headers) || (input && input.headers);
          if (hs) {
            if (typeof hs.forEach === 'function' && !Array.isArray(hs)) {
              hs.forEach((v, k) => { if (/^x-token$/i.test(k)) xt = v; });
            } else if (Array.isArray(hs)) {
              hs.forEach((h) => { if (h && /^x-token$/i.test(h[0])) xt = h[1]; });
            } else {
              Object.keys(hs).forEach((k) => { if (/^x-token$/i.test(k)) xt = hs[k]; });
            }
          }
        } catch (e) { /* ignore */ }
        const watched = NET_RE.test(String(url || ''));
        const t0 = performance.now();
        const p = origFetch.apply(this, arguments);
        if (watched) {
          p.then((res) => {
            try {
              const h = {};
              res.headers.forEach((v, k) => { h[String(k).toLowerCase()] = v; });
              res.clone().text().then(
                (txt) => netLog(method, url, body, xt, res.status, txt, h, performance.now() - t0),
                () => netLog(method, url, body, xt, res.status, '', h, performance.now() - t0)
              );
            } catch (e) { /* ignore */ }
          }, () => {
            netLog(method, url, body, xt, 0, 'network error', {}, performance.now() - t0);
          });
        }
        return p;
      };
    }
    if (typeof XMLHttpRequest !== 'undefined') {
      const XP = XMLHttpRequest.prototype;
      const origOpen = XP.open;
      const origSend = XP.send;
      const origSet = XP.setRequestHeader;
      XP.open = function (method, url) {
        this.__lkpNet = { method: String(method || 'GET').toUpperCase(), url: String(url || ''), xt: '', body: null };
        return origOpen.apply(this, arguments);
      };
      XP.setRequestHeader = function (name, value) {
        try { if (this.__lkpNet && /^x-token$/i.test(String(name))) this.__lkpNet.xt = value; } catch (e) { /* ignore */ }
        return origSet.apply(this, arguments);
      };
      XP.send = function (body) {
        const meta = this.__lkpNet;
        if (meta) meta.body = body;
        if (meta && NET_RE.test(meta.url)) {
          const t0 = performance.now();
          let done = false;
          this.addEventListener('loadend', () => {
            if (done) return;
            done = true;
            try {
              let raw = '';
              try {
                if (!this.responseType || this.responseType === 'text') raw = this.responseText;
                else if (this.responseType === 'json') raw = JSON.stringify(this.response);
              } catch (e) { /* ignore */ }
              const h = {};
              try {
                String(this.getAllResponseHeaders() || '').split(/\r?\n/).forEach((ln) => {
                  const i = ln.indexOf(':');
                  if (i > 0) h[ln.slice(0, i).trim().toLowerCase()] = ln.slice(i + 1).trim();
                });
              } catch (e) { /* ignore */ }
              netLog(meta.method, meta.url, meta.body, meta.xt, this.status, raw, h, performance.now() - t0);
            } catch (e) { /* ignore */ }
          });
        }
        return origSend.apply(this, arguments);
      };
    }
  }

  // Debug: page pe jo bhi visible inputs/buttons hain unki detail log karo.
  // Isse selectors fix karne mein help milti hai.
  function debugDump() {
    const own = (el) => el.closest('#' + PREFIX + 'panel') || el.closest('#' + PREFIX + 'bubble');
    log('--- DUMP start ---', 'warn');
    const inputs = Array.from(document.querySelectorAll('input, textarea, select'))
      .filter((el) => !isHidden(el) && !own(el));
    log('inputs: ' + inputs.length, 'warn');
    inputs.slice(0, 20).forEach((el, i) => log('I' + i + ' ' + describe(el)));
    const pops = popoverRoots();
    log('popovers: ' + pops.length, 'warn');
    pops.slice(0, 6).forEach((r, i) => log('P' + i + ' "' + norm(textOf(r)).slice(0, 90) + '"'));
    const opts = Array.from(document.querySelectorAll('[role="option"], [cmdk-item]'))
      .filter((el) => !isHidden(el) && !own(el));
    log('options: ' + opts.length, 'warn');
    opts.slice(0, 20).forEach((el, i) => log('O' + i + ' "' + norm(textOf(el)).slice(0, 34) + '" ' + describe(el)));
    const btns = Array.from(document.querySelectorAll('button, a, [role="button"]'))
      .filter((el) => !isHidden(el) && !own(el));
    log('buttons: ' + btns.length, 'warn');
    btns.slice(0, 22).forEach((el, i) => log('B' + i + ' "' + norm(textOf(el)).slice(0, 34) + '" ' + describe(el)));
    log('--- DUMP end ---', 'warn');
  }

  // Seat map ke asli elements dikhao — label format, class, colour, cursor.
  function seatDump() {
    log('--- SEAT DUMP ---', 'warn');
    const short = Array.from(document.querySelectorAll('button, a, [role="button"], div, span, li, td, text, tspan'))
      .filter((el) => !isHidden(el) && !el.closest('#' + PREFIX + 'panel'))
      .map((el) => ({ el, t: String(el.textContent || '').replace(/\s+/g, ' ').trim() }))
      .filter((x) => x.t.length > 0 && x.t.length <= 14 && /\d/.test(x.t));
    log('short numeric elements: ' + short.length, 'warn');
    short.slice(0, 16).forEach((x, i) => {
      const st = getComputedStyle(x.el);
      const rect = x.el.querySelector && x.el.querySelector('rect');
      const fill = rect ? norm(rect.getAttribute('fill') || getComputedStyle(rect).fill || '') : '';
      log('S' + i + ' "' + x.t + '" ' + describe(x.el) +
        ' cur=' + st.cursor + ' bg=' + st.backgroundColor +
        (fill ? ' fill=' + fill : '') +
        ' w=' + Math.round(x.el.getBoundingClientRect().width));
    });
    log('buttons/role=button total: ' + document.querySelectorAll('button, [role="button"]').length);
    const seats = seatCandidates().slice(0, 3);
    seats.forEach((el, i) => {
      const attrs = Array.from(el.attributes || [])
        .map((a) => a.name + '=' + String(a.value).slice(0, 26)).join(' ');
      log('G' + i + ' attrs: ' + attrs.slice(0, 150));
      log('G' + i + ' html: ' + String(el.outerHTML || '').replace(/\s+/g, ' ').slice(0, 170));
    });
    log('--- SEAT DUMP end ---', 'warn');
  }

  // Tailwind modals pe role=dialog nahi hota — fixed/absolute overlay + z-index se pakdo.
  function findOverlays() {
    const out = [];
    for (const el of document.body.querySelectorAll('div, section, form, aside, dialog')) {
      if (el.id === PREFIX + 'stop' || el.id === PREFIX + 'notify') continue; // apne banner
      if (el.closest('#' + PREFIX + 'panel') || el.closest('#' + PREFIX + 'bubble')) continue;
      if (isHidden(el)) continue;
      const st = getComputedStyle(el);
      if (st.position !== 'fixed' && st.position !== 'absolute') continue;
      if (!(Number(st.zIndex) >= 10)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 160 || r.height < 70) continue;
      const btns = el.querySelectorAll('button, [role="button"], [role="option"], [role="radio"]').length;
      if (!btns && norm(textOf(el)).length < 12) continue;
      out.push(el);
    }
    return out.filter((el) => !out.some((o) => o !== el && o.contains(el)));
  }

  function dumpOverlays(roots) {
    log('--- MODAL DUMP ---', 'warn');
    log('overlays: ' + roots.length, 'warn');
    roots.slice(0, 3).forEach((r, i) => {
      log('M' + i + ' ' + describe(r) + ' · text="' + norm(textOf(r)).slice(0, 90) + '"');
      const items = Array.from(r.querySelectorAll('button, [role="button"], [role="option"], [role="radio"], label, li'))
        .filter((el) => !isHidden(el));
      items.slice(0, 10).forEach((b, j) => log(
        '  M' + i + 'B' + j + ' "' + norm(textOf(b)).slice(0, 36) + '" ' + describe(b)
      ));
      if (/select passenger|seat no/i.test(norm(textOf(r)))) {
        log('M' + i + ' full text: "' + norm(textOf(r)) + '"');
        log('M' + i + ' html: ' + String(r.innerHTML || '').replace(/\s+/g, ' ').slice(0, 900));
        const shorts = Array.from(r.querySelectorAll('*')).filter((el) => {
          if (isHidden(el)) return false;
          const tt = norm(textOf(el));
          return tt && tt.length <= 26;
        }).slice(0, 10);
        shorts.forEach((el, j) => log(
          'M' + i + 'E' + j + ' <' + el.tagName.toLowerCase() + '> "' + norm(textOf(el)) +
          '" cur=' + getComputedStyle(el).cursor + ' cls=' + classOf(el).slice(0, 28)
        ));
      }
    });
    log('--- MODAL DUMP end ---', 'warn');
  }

  function modalDump() {
    const roots = findOverlays();
    dumpOverlays(roots);
  }

  function shouldDumpOverlay(root) {
    const txt = norm(textOf(root));
    if (!txt) return false;
    // Refresh dialog — hum khud kholte hain, dump bekaar.
    if (/edit your search/.test(txt)) return false;
    // Port dropdown / combobox list (sirf options) — noisy.
    const opts = root.querySelectorAll('[role="option"], [cmdk-item], [data-radix-collection-item]').length;
    const btns = root.querySelectorAll('button, [role="button"], [role="radio"]').length;
    if (opts > 0 && btns === 0 && !/confirm|proceed|select passenger|seat no|payment|waitlist|not eligible|sold/.test(txt)) return false;
    // Toast / notification (react-hot-toast etc.) — chhota info, dump nahi.
    if (root.id === '_rht_toaster' || root.closest('[id*="toaster"]') || root.getAttribute('role') === 'status') return false;
    if (/login successful|redirecting|copied|saved|updated successfully/.test(txt) && txt.length < 140) return false;
    // Header/menu drawer (logout/my bookings etc.) — actionable nahi.
    if (/logout/.test(txt) && /my bookings|passengers|home/.test(txt) && !/confirm|proceed|payment|seat/.test(txt)) return false;
    return true;
  }

  // Seat tap ke baad modal khud khulta hai — us waqt auto-capture karo.
  // Isse ⚓ dabane ki zaroorat nahi (tap se modal band ho sakta hai).
  function watchModals() {
    let lastSig = '';
    let lastAt = 0;
    let timer = null;
    const mo = new MutationObserver(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        const roots = findOverlays();
        if (!roots.length) { lastSig = ''; return; }
        // v1.8.4+: apna refresh dialog ya noisy overlay dump na karo.
        if (refreshing) { lastSig = ''; return; }
        const actionable = roots.filter(shouldDumpOverlay);
        if (!actionable.length) { lastSig = ''; return; }
        // Countdown ("safe for 04:59") jaise badalte text ignore — digits hata do.
        const sig = actionable.map((r) => norm(textOf(r)).slice(0, 120).replace(/\d+/g, '#')).join(' || ');
        const now = Date.now();
        if (!sig || sig === lastSig) return;
        if (now - lastAt < 5000) return; // spam control
        lastSig = sig;
        lastAt = now;
        log('modal pakda — auto dump', 'warn');
        dumpOverlays(actionable);
      }, 600);
    });
    try { mo.observe(document.body, { childList: true, subtree: true }); } catch (e) { /* ignore */ }
  }

  // Seats agar main document mein nahi hain — iframe / shadow DOM / SVG check karo.
  function envDump() {
    log('--- ENV DUMP ---', 'warn');
    const frames = Array.from(document.querySelectorAll('iframe, frame'));
    log('iframes: ' + frames.length, 'warn');
    frames.slice(0, 6).forEach((f, i) => {
      let info = '';
      try {
        const d = f.contentDocument;
        info = d
          ? 'same-origin · nodes=' + d.querySelectorAll('*').length +
            ' · buttons=' + d.querySelectorAll('button,[role="button"]').length
          : 'contentDocument null';
      } catch (e) { info = 'CROSS-ORIGIN (' + e.name + ')'; }
      log('F' + i + ' src=' + (f.getAttribute('src') || '(none)').slice(0, 70) + ' · ' + info);
    });
    const hosts = Array.from(document.querySelectorAll('*')).filter((el) => el.shadowRoot);
    log('shadow hosts: ' + hosts.length, 'warn');
    hosts.slice(0, 6).forEach((h, i) => {
      const sr = h.shadowRoot;
      log('H' + i + ' <' + h.tagName.toLowerCase() + '> nodes=' + sr.querySelectorAll('*').length +
        ' buttons=' + sr.querySelectorAll('button,[role="button"]').length);
    });
    log('canvases: ' + document.querySelectorAll('canvas').length);
    const seatCls = Array.from(document.querySelectorAll('[class*="seat" i], [id*="seat" i], [data-seat]'));
    log('seat-named elements: ' + seatCls.length, 'warn');
    seatCls.slice(0, 8).forEach((el, i) => log('C' + i + ' <' + el.tagName.toLowerCase() + '> ' + describe(el)));
    const seatish = Array.from(document.querySelectorAll('*')).filter((el) => {
      const t = norm(textOf(el));
      return (/^\d{1,3}\s*-?\s*[a-z]{1,2}$/.test(t)) || /seat/.test(norm(el.getAttribute && el.getAttribute('aria-label')));
    });
    log('seat-like (any tag): ' + seatish.length, 'warn');
    seatish.slice(0, 10).forEach((el, i) => log(
      'T' + i + ' <' + el.tagName.toLowerCase() + '> "' + norm(textOf(el)).slice(0, 18) + '" ' + describe(el)
    ));
    log('--- ENV DUMP end ---', 'warn');
  }

  function syncUI() {
    $('from').value = norm(CFG.from);
    $('to').value = norm(CFG.to);
    $('date').value = CFG.date;
    $('cls').value = CFG.travelClass;
    $('pax').value = CFG.passengers;
    const arm = $('arm');
    arm.textContent = CFG.armed ? 'ARMED ✓' : 'ARM';
    arm.classList.toggle('off', !CFG.armed);
    const dry = $('dry');
    dry.textContent = CFG.dryRun ? 'DRY ON' : 'DRY RUN';
    dry.classList.toggle('on', CFG.dryRun);
  }

  // Bubble ka apna toggle — click kabhi portal tak na jaye, aur touch pe bhi khule.
  let toggleAt = 0;
  function togglePanel(e) {
    if (e) e.stopPropagation();
    const now = Date.now();
    if (now - toggleAt < 350) return;
    toggleAt = now;
    panel.classList.toggle('open');
  }
  bubble.addEventListener('click', togglePanel);
  bubble.addEventListener('touchend', (e) => {
    // Synthetic click suppress karo, warna double toggle ho jayega.
    e.preventDefault();
    togglePanel(e);
  }, { passive: false });

  function bind(id, key) {
    $(id).addEventListener('change', (e) => {
      CFG[key] = e.target.value;
      saveCfg();
      log(key + ' = ' + CFG[key]);
    });
  }
  bind('from', 'from');
  bind('to', 'to');
  bind('date', 'date');
  bind('cls', 'travelClass');
  bind('pax', 'passengers');

  $('arm').onclick = () => { CFG.armed ? stop() : start(); syncUI(); };
  $('dry').onclick = () => { CFG.dryRun = !CFG.dryRun; saveCfg(); syncUI(); log('dry run: ' + CFG.dryRun); };
  $('run').onclick = () => { stopped = false; const b = $('stop'); if (b) b.remove(); start(); };
  $('halt').onclick = () => stop();
  $('dump').onclick = () => debugDump();
  $('scan').onclick = () => {
    log('--- SCAN start ---', 'warn');
    log('Stage → ' + currentStage(), 'warn');
    log('checkboxes (panel chhod ke): ' + checkboxes().length);
    logPassengerRows('');
    const seats = seatCandidates();
    const c = seatCounter();
    log('seats total: ' + seats.length + ' · vacant: ' + seats.filter(isVacantSeat).length);
    log('seat counter: ' + (c ? c.selected + '/' + c.needed + ' selected' : 'nahi mila'));
    seatDump();
    envDump();
    modalDump();
    log('--- SCAN end ---', 'warn');
  };
  $('fill').onclick = async () => {
    log('fill only — SEARCH nahi dabaunga');
    await fillLocation('From', CFG.from);
    await fillLocation('To', CFG.to);
    await fillDate(CFG.date);
    log('fill complete — ab khud SEARCH dabao');
  };
  $('paxonly').onclick = async () => {
    log('pax only — sirf tick, PROCEED nahi', 'warn');
    if (CFG.dryRun) log('Dry Run ON hai → sirf ring dikhegi, tick nahi hoga', 'err');
    const rows = logPassengerRows('');
    if (!rows.length) { log('passenger row nahi mili', 'err'); return; }
    const { picks } = pickPassengerEls();
    if (!picks.length) { log('koi unticked passenger nahi mila', 'err'); return; }
    for (const b of picks) await tickPassenger(b);
    chosenNames = picks.map((b) => firstNameKey(rowTextNear(b))).filter(Boolean);
    log('chosen passengers: ' + (chosenNames.join(', ') || '—'));
    neededSeats = picks.length;
    const after = logPassengerRows('after: ');
    log('selected: ' + after.filter((r) => isChecked(r.el)).length + '/' + after.length);
    const btn = findProceedNear('travelling passengers');
    if (btn) log('PROCEED abhi ' + (btn.disabled ? 'disabled hai' : 'enabled hai ✓'), 'warn');
  };
  $('copylog').onclick = async () => {
    const txt = $('log').innerText || '';
    try {
      await navigator.clipboard.writeText(txt);
      log('log copied ✓');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = txt;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); log('log copied ✓'); }
      catch (err) { log('copy fail — log manually select karo', 'err'); }
      document.body.removeChild(ta);
    }
  };

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && CFG.armed) { stop(); log('ESC → kill switch', 'warn'); }
  });

  // Background tab mein timers throttle hote hain — foreground aate hi
  // loop ko turant chalu karo (best-effort, v1.8.0).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (CFG.armed && !aborted && !fatalStop && !running) {
      log('tab foreground — loop dobara chalu', 'warn');
      loop();
    }
  });

  watchModals();

  // Simple drag for the bubble.
  let dragging = false;
  bubble.addEventListener('pointerdown', (e) => {
    dragging = true;
    bubble.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  bubble.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    bubble.style.right = 'auto';
    bubble.style.left = Math.max(4, Math.min(window.innerWidth - 60, e.clientX - 28)) + 'px';
    bubble.style.top = Math.max(4, Math.min(window.innerHeight - 60, e.clientY - 28)) + 'px';
    bubble.style.bottom = 'auto';
  });
  bubble.addEventListener('pointerup', () => { dragging = false; });

  syncUI();
  restoreLog();
  installNetSpy();
  try {
    reloadReason = sessionStorage.getItem('lkp_reload_reason') || '';
    if (reloadReason) sessionStorage.removeItem('lkp_reload_reason');
  } catch (e) { /* ignore */ }
  if (reloadReason) log('page reload hua (' + reloadReason + ') — purana log restore', 'warn');
  log('ready · ' + CFG.from + ' → ' + CFG.to + ' · ' + CFG.travelClass);

  // v1.8.1: reload ke baad armed state mila toh loop khud chalu —
  // watch/recovery beech mein na ruke (Esc/Stop = armed false = koi auto-run nahi).
  if (CFG.armed) {
    log('auto-resume: ARMED hai — loop apne aap chalu (Esc ready)', 'warn');
    setTimeout(() => { loop(); }, 800);
  }
})();
