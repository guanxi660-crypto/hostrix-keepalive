// ==UserScript==
// @name         hostrix.website通用任务
// @namespace    rna.desk/hostrix-keepalive
// @version      1.0.0
// @description  hostrix 免费服：广告加时自动领（cutty 三步门禁页自动点完，回跳页对账+自动开机），服务器 启动/停止/强制结束，剩余时长与冷却 HUD。
// @author       R
// @match        https://hostrix.website/*
// @match        https://cuttty.com/*
// @match        https://cuty.io/*
// @grant        none
// @run-at       document-start
// @noframes
// ==/UserScript==

(function () {
  'use strict';
  if (window.top !== window.self) return;

  const HOST = location.hostname;
  const IS_HX = /(^|\.)hostrix\.website$/i.test(HOST);
  const IS_CUTTY = /(^|\.)(cuttty\.com|cuty\.io)$/i.test(HOST);

  /* ============ 公共小工具 ============ */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (a, b) => Math.floor(a + Math.random() * (b - a + 1));
  const hhmmss = () => new Date().toTimeString().slice(0, 8);

  function ssGet(k, d) { try { const v = sessionStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }
  function ssSet(k, v) { try { if (v === null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 忽略 */ } }
  function lsGet(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 忽略 */ } }

  /* 后台标签页照常计时（cutty 的 initBlurListeners 检测切走会暂停倒计时） */
  try {
    Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
    Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
    window.addEventListener('visibilitychange', (e) => e.stopImmediatePropagation(), true);
    window.addEventListener('blur', (e) => e.stopImmediatePropagation(), true);
  } catch (e) { /* 忽略 */ }

  async function waitFn(fn, ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      let ok = false; try { ok = fn(); } catch (e) { /* 忽略 */ }
      if (ok) return true;
      await sleep(200);
    }
    return false;
  }
  async function waitEl(sel, ms) {
    let el = null;
    await waitFn(() => { el = document.querySelector(sel); return !!el; }, ms);
    return el;
  }

  /* ============================================================
   * cutty 门禁页：三步表单自动点完（first → captcha → show/go）
   * 服务端分步 POST 整页重载，每页只做一件事：等按钮解禁 → 提交。
   * 服务端校验真实经过时间，倒计时不可加速，等解禁+1s 提交刚好合规。
   * ============================================================ */
  if (IS_CUTTY) {
    const STEP_KEY = 'rna:hx:cuty';

    /* 广告脚本拦截 + 弹窗灭火 + adblock 伪装（/go/ 主链不吃广告遥测，已 HAR 实证） */
    const AD_DOMAINS = ['vaudona.com', 'wingsmob.com', 'adsboosters.xyz', 'llvpn.com', 'cleverwebserver.com', 'abscloud.org', 'doubleclick.net', 'orbsdiacle.com', 'casalemedia.com', 'adform.net', 'rubiconproject.com', 'taboola.com', 'outbrain.com', 'scorecardresearch.com', 'criteo.net'];
    const docCreate = document.createElement;
    document.createElement = function (tag, opt) {
      const el = docCreate.call(document, tag, opt);
      if (tag && String(tag).toLowerCase() === 'script') {
        const set = el.setAttribute.bind(el);
        el.setAttribute = function (n, v) { if (n === 'src' && AD_DOMAINS.some((d) => String(v).includes(d))) return; return set(n, v); };
        try {
          Object.defineProperty(el, 'src', {
            set(u) { if (AD_DOMAINS.some((d) => String(u).includes(d))) return; set('src', u); },
            get() { return el.getAttribute('src') || ''; },
            configurable: true,
          });
        } catch (e) { /* 忽略 */ }
      }
      return el;
    };
    window.open = () => null;
    try { window.canRunAds = true; window.isAdBlockActive = false; window.adblock = false; window.adBlockerDetected = false; } catch (e) { /* 忽略 */ }

    /* 广告浮层点击盾，防误点劫持导航 */
    const shield = document.createElement('style');
    shield.textContent = 'div[style*="2147483647"],.aspace,[id^="ad-"],[class*="ad-container"]{pointer-events:none!important;display:none!important}';
    (document.head || document.documentElement).appendChild(shield);

    const badge = (t) => { try { document.title = '⚡ ' + t + ' | cuty'; } catch (e) { /* 忽略 */ } };

    let navAt = 0;
    window.addEventListener('pagehide', () => { navAt = Date.now(); }, true);
    function waitNav(ms, t0) {
      const start = t0 || Date.now();
      return new Promise((res) => {
        const tick = () => {
          if (navAt >= start) return res(true);
          if (Date.now() - start >= ms) return res(false);
          setTimeout(tick, 150);
        };
        tick();
      });
    }

    async function main() {
      const path = location.pathname;
      if (!/^\/[A-Za-z0-9_-]{4,24}\/?$/.test(path)) return;                       /* 首页/静态/账户页不碰 */
      if (/^\/(login|register|terms|privacy|api|assets|auth)/i.test(path)) return;

      const now = Date.now();
      let c = ssGet(STEP_KEY, null);
      if (!c || !c.t0 || now - c.t0 > 240000) c = { t0: now, n: 0 };
      c.n += 1; ssSet(STEP_KEY, c);
      if (c.n > 12) { ssSet(STEP_KEY, null); badge('步数异常，停止'); return; }

      const btn = await waitEl('#submit-button, form button[data-ref], form button[type="submit"]', 30000);
      if (!btn) return;                                                           /* 不是门禁页 */
      const ref = btn.getAttribute('data-ref') || '';
      const form = btn.form || btn.closest('form');
      badge(`第 ${c.n} 步 ${ref || 'go'}`);

      if (ref === 'captcha') {
        badge('Turnstile 验证中…');
        const got = await waitFn(() => {
          const i = document.querySelector('[name="cf-turnstile-response"]');
          return i && i.value && String(i.value).trim().length > 10;
        }, 150000);
        if (!got) { badge('150s 未出 token，停止（手动过一次人机框后本页会继续）'); return; }
      }
      if (btn.disabled) await waitFn(() => !btn.disabled || !btn.isConnected, 90000);
      if (!btn.isConnected) return;                                               /* 页面自己在跳了 */
      await sleep(rnd(800, 1600));                                                /* 服务端校验余量 */

      for (let i = 1; i <= 3; i++) {
        if (!btn.isConnected) return;
        badge(`提交第 ${c.n} 步${i > 1 ? ' 重试' + i : ''}`);
        try { btn.click(); } catch (e) { /* 忽略 */ }
        if (await waitNav(4000)) return;                                          /* 最终步 302 回 hostrix */
        if (i === 1 && form && typeof form.requestSubmit === 'function') {
          try { form.requestSubmit(btn); } catch (e) { /* 忽略 */ }
          if (await waitNav(5000)) return;
        }
        await sleep(rnd(700, 1400));
        if (btn.disabled) return;
      }
      badge('提交未跳转');
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main, { once: true });
    else main();
    return;
  }

  /* ============================================================
   * hostrix 面板页：加时槽自动领取 + 回跳对账 + 电源控制 + HUD
   * 回调页 = /servers/<uuid> 本身：领取前写 sessionStorage 标记，
   * claim 302 落回本页后读取标记对账（+Xh），离线则自动开机。
   * ============================================================ */
  if (IS_HX) {
    const CFG_KEY = 'rna:hx:cfg';
    const LOG_KEY = 'rna:hx:log';
    const MARK_KEY = 'rna:hx:claim';
    const cfg = Object.assign({ auto: false, autoStart: false }, lsGet(CFG_KEY, {}));
    const saveCfg = () => lsSet(CFG_KEY, cfg);
    const S = { stats: null, log: lsGet(LOG_KEY, []) };

    function log(msg) {
      S.log.unshift('[' + hhmmss() + '] ' + msg);
      if (S.log.length > 30) S.log.length = 30;
      lsSet(LOG_KEY, S.log);
      renderHud();
    }

    function hp() { try { return window.HP && window.HP.uuid ? window.HP : null; } catch (e) { return null; } }
    function csrf() {
      const m = document.querySelector('meta[name="csrf-token"]');
      return (m && m.content) || (hp() && hp().csrf) || '';
    }

    function parseRemain() {
      const card = document.querySelector('.pella-renew-card');
      if (!card) return null;
      const txt = card.textContent || '';
      let h = null;
      const m = /expiring in\s*(\d+)\s*Hours?(?:\s+(\d+)\s*Minutes?)?/i.exec(txt);
      if (m) h = +m[1] + (m[2] ? +m[2] / 60 : 0);
      if (h == null) {
        const chip = document.querySelector('.time-left');
        const cm = chip && /⏰\s*(\d+)\s*h/i.exec(chip.textContent || '');
        if (cm) h = +cm[1];
      }
      const bar = card.querySelector('.time-left i');
      const pm = bar && /width:\s*([\d.]+)%/.exec(bar.getAttribute('style') || '');
      return { h, pct: pm ? parseFloat(pm[1]) : null };
    }
    function fmtH(h) {
      if (h == null || !isFinite(h)) return '?';
      const H = Math.floor(h), M = Math.round((h - H) * 60);
      return H + 'h' + (M ? M + 'm' : '');
    }

    /* 可领按钮：卡片内非 disabled 的 button / 指向 cuty 的 a（冷却槽是 disabled button，HAR 实证） */
    function claimButtons() {
      const card = document.querySelector('.pella-renew-card');
      if (!card) return [];
      return [...card.querySelectorAll('a, button')].filter((el) => {
        if (el.closest('.rna-hud') || el.closest('form')) return false;
        if (el.tagName === 'BUTTON') return !el.disabled;
        const href = el.getAttribute('href') || '';
        if (!href || href[0] === '#' || href[0] === '/') return false;
        return /cutt|cuty/i.test(href);
      });
    }
    function cooldowns() {
      const card = document.querySelector('.pella-renew-card');
      if (!card) return [];
      return [...card.querySelectorAll('button[disabled]')]
        .map((b) => { const m = /(\d{1,2}:\d{2})/.exec(b.textContent || ''); return m ? m[1] : null; })
        .filter(Boolean);
    }

    let claiming = false;
    function clickClaim(el) {
      if (claiming) return;
      claiming = true;
      const before = parseRemain();
      ssSet(MARK_KEY, { t0: Date.now(), before: before ? before.h : null });
      log('🎫 跳转广告链领加时…');
      let opened = null;
      const orig = window.open;
      try { window.open = function (u) { opened = u; return null; }; } catch (e) { /* 忽略 */ }
      try { el.click(); } catch (e) { /* 忽略 */ }
      setTimeout(() => {
        try { window.open = orig; } catch (e) { /* 忽略 */ }
        if (location.hostname === HOST && opened) location.href = opened;
        else if (location.hostname === HOST) { claiming = false; log('⚠️ 点击未跳转，槽位按钮形态可能变了'); }
      }, 1500);
    }

    async function stats() {
      const h = hp(); if (!h) return null;
      try {
        const r = await fetch(h.api + '/stats', { credentials: 'include', cache: 'no-store' });
        if (!r.ok) return null;
        return await r.json();
      } catch (e) { return null; }
    }
    async function power(action) {
      const h = hp(); if (!h) return null;
      try {
        const r = await fetch(h.api + '/power', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() },
          body: JSON.stringify({ action }),
        });
        let d = {}; try { d = await r.json(); } catch (e) { /* 忽略 */ }
        return { ok: r.ok && d.ok !== false, status: d.status, http: r.status };
      } catch (e) { return { ok: false, http: 0 }; }
    }

    /* 回跳对账：领取标记 → 新剩余时长差值 → 自动开机 */
    async function reconcile() {
      const mark = ssGet(MARK_KEY, null);
      if (!mark) return;
      ssSet(MARK_KEY, null);
      if (Date.now() - mark.t0 > 600000) return;
      const now = parseRemain();
      if (now && now.h != null && mark.before != null) {
        const d = now.h - mark.before;
        if (d > 0.2) log(`✅ 加时成功 +${fmtH(d)}，剩余 ${fmtH(now.h)}${now.pct != null ? ' (' + now.pct + '%)' : ''}`);
        else if (d < -0.2) log(`⚠️ 回跳后变短：${fmtH(mark.before)} → ${fmtH(now.h)}`);
        else log('↩️ 回跳完成，时长未变化 ' + fmtH(now.h));
      } else {
        log('↩️ 回跳完成，剩余 ' + (now ? fmtH(now.h) : '?'));
      }
      if (cfg.autoStart) {
        const s = await stats();
        if (s && s.status === 'offline') {
          const r = await power('start');
          log(r && r.ok ? '🚀 已自动开机（' + (r.status || 'starting') + '）' : '❌ 自动开机失败 HTTP ' + (r && r.http));
        }
      }
    }

    async function autoTick() {
      if (!cfg.auto) return;
      if (ssGet(MARK_KEY, null)) return;                       /* 上一次领取还没回跳 */
      const els = claimButtons();
      if (els.length) { clickClaim(els[0]); return; }
      if (cfg.autoStart) {
        const s = await stats();
        if (s && s.status === 'offline') {
          log('🚀 服务器离线，自动开机…');
          const r = await power('start');
          if (r && r.ok) log('开机指令已发（' + (r.status || 'starting') + '）');
        }
      }
    }

    /* ---------- HUD ---------- */
    let hud = null;
    function fmtUp(s) {
      if (!s) return '';
      if (s < 60) return s + 's';
      const m = Math.floor(s / 60);
      return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h' + (m % 60) + 'm';
    }
    function renderHud() {
      if (!hud || !hud.isConnected) return;
      const st = S.stats;
      const rem = parseRemain();
      const cds = cooldowns();
      const els = claimButtons();
      hud.querySelector('#rna-body').innerHTML = `
        <div class="rna-row">服务器: <b>${st ? st.status : '?'}</b>${st && st.uptime ? ' · up ' + fmtUp(st.uptime) : ''}</div>
        <div class="rna-row">剩余: <b>${rem ? fmtH(rem.h) : '—'}</b>${rem && rem.pct != null ? ' (' + rem.pct + '%)' : ''}</div>
        <div class="rna-row">槽位: ${els.length ? '<b>' + els.length + ' 可领</b>' : (cds.length ? '冷却 ' + cds.join(' / ') : '—')}</div>
        <div class="rna-row rna-btns">
          <button data-a="auto">${cfg.auto ? '✓ ' : ''}自动加时</button>
          <button data-a="autoStart">${cfg.autoStart ? '✓ ' : ''}自动开机</button>
          <button data-a="claim">立即领取</button>
          <button data-a="start">启动</button>
          <button data-a="stop">停止</button>
          <button data-a="kill">强制</button>
        </div>
        <div class="rna-log">${S.log.slice(0, 6).map((l) => '<div>' + l.replace(/</g, '&lt;') + '</div>').join('') || '<div>就绪。</div>'}</div>`;
    }
    function buildHud() {
      if (!hp() || document.querySelector('.rna-hud')) return;
      hud = document.createElement('div');
      hud.className = 'rna-hud';
      hud.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483646;background:rgba(19,19,24,.94);color:#e2e8f0;font:12px/1.5 ui-monospace,Consolas,monospace;padding:10px 12px;border:1px solid rgba(255,255,255,.14);border-radius:10px;min-width:230px;box-shadow:0 8px 24px rgba(0,0,0,.4)';
      hud.innerHTML = `
        <div id="rna-head" style="cursor:move;font-weight:700;margin:0 0 6px;display:flex;justify-content:space-between">Hostrix 保活 <span data-a="hide" style="cursor:pointer">—</span></div>
        <div id="rna-body"></div>`;
      hud.querySelector('#rna-body').style.cssText = 'display:flex;flex-direction:column;gap:3px';
      document.body.appendChild(hud);
      const style = document.createElement('style');
      style.textContent = `.rna-row{white-space:nowrap}.rna-btns{display:flex;flex-wrap:wrap;gap:4px;margin:5px 0 3px}
        .rna-btns button{all:unset;cursor:pointer;background:#1e293b;padding:2px 7px;border-radius:6px;border:1px solid rgba(255,255,255,.12);font-size:11px}
        .rna-btns button:hover{background:#334155}.rna-log{border-top:1px solid rgba(255,255,255,.1);margin-top:5px;padding-top:4px;color:#94a3b8;max-width:260px}
        .rna-log div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`;
      document.head.appendChild(style);

      hud.addEventListener('click', async (e) => {
        const a = e.target.dataset && e.target.dataset.a;
        if (!a) return;
        if (a === 'hide') { hud.style.display = 'none'; return; }
        if (a === 'auto' || a === 'autoStart') { cfg[a] = !cfg[a]; saveCfg(); renderHud(); log(cfg[a] ? a + ' 已开' : a + ' 已关'); return; }
        if (a === 'claim') {
          const els = claimButtons();
          if (!els.length) log('两个槽都在冷却或无加时卡');
          else clickClaim(els[0]);
          return;
        }
        if (a === 'kill' && !confirm('强制结束会丢未保存数据，确定？')) return;
        const r = await power(a);
        log(r && r.ok ? `${a} 已发（${r.status || 'ok'}）` : `${a} 失败 HTTP ${r && r.http}`);
      });

      /* 拖动 */
      const head = hud.querySelector('#rna-head');
      let drag = null;
      head.addEventListener('pointerdown', (e) => {
        if (e.target.dataset.a) return;
        const r = hud.getBoundingClientRect();
        drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
        head.setPointerCapture(e.pointerId);
      });
      head.addEventListener('pointermove', (e) => {
        if (!drag) return;
        hud.style.left = e.clientX - drag.dx + 'px';
        hud.style.top = e.clientY - drag.dy + 'px';
        hud.style.right = 'auto';
      });
      head.addEventListener('pointerup', () => { drag = null; });
      renderHud();
    }

    async function boot() {
      buildHud();
      await reconcile();
      setInterval(async () => { S.stats = await stats(); renderHud(); }, 30000);
      setInterval(autoTick, 300000);
      setTimeout(autoTick, 3000);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else boot();
  }
})();
