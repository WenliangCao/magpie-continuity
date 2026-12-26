import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isGPT } from './model.js';
import { configDir, discoverAllTargets, listAllKnownProviderIds, mergeFoldProviders, probeProviders, resolveApiKey, resolveGateway, } from './probe.js';
import { findPlugin, writePluginOptions } from './setup.js';
export const DEFAULT_PORT = 3486;
const DEFAULT_MAX_TURNS = 85;
const DEFAULT_KEEP_TURNS = 30;
const TOKEN_HEADER = 'x-continuity-token';
const MAX_BODY_BYTES = 64 * 1024;
function safeOrigin(raw) {
    if (!raw)
        return undefined;
    try {
        const u = new URL(raw);
        if (u.protocol === 'http:' || u.protocol === 'https:')
            return u.origin;
    }
    catch {
        // ignore invalid origin
    }
    return undefined;
}
function hostOK(req, port) {
    const host = String(req.headers.host || '').toLowerCase();
    return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}
function originOK(req, port) {
    const origin = req.headers.origin;
    if (origin === undefined || origin === 'null')
        return true;
    if (origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`)
        return true;
    // Allow Magpie web proxy origin if Host is loopback (proxied by Magpie server).
    return /^https?:\/\/[^/\s]+$/i.test(origin) && Boolean(req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers['x-forwarded-proto']);
}
function corsHeaders(req) {
    if (req.headers.origin !== 'null')
        return {};
    return {
        'access-control-allow-origin': 'null',
        'access-control-allow-headers': `content-type, ${TOKEN_HEADER}`,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        vary: 'Origin',
    };
}
function tokenOK(req, expected) {
    const raw = req.headers[TOKEN_HEADER];
    const got = Buffer.from(typeof raw === 'string' ? raw : '');
    const want = Buffer.from(expected);
    return want.length > 0 && got.length === want.length && timingSafeEqual(got, want);
}
async function readBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > MAX_BODY_BYTES)
            throw Error('Request body too large');
        chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
}
function sendJson(res, status, data, extraHeaders = {}) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        ...extraHeaders,
    });
    res.end(body);
}
function normalizeIdList(raw, field) {
    if (!Array.isArray(raw) || !raw.every(x => typeof x === 'string')) {
        throw Error(`Invalid ${field} list`);
    }
    return [...new Set(raw.map(x => x.trim()).filter(Boolean))].sort();
}
export function sanitizeOptionsPatch(current, patch) {
    const next = { ...current };
    if ('foldHistory' in patch && patch.foldHistory !== undefined) {
        if (typeof patch.foldHistory !== 'boolean')
            throw Error('foldHistory must be a boolean');
        next.foldHistory = patch.foldHistory;
    }
    if ('filterBlanks' in patch && patch.filterBlanks !== undefined) {
        if (typeof patch.filterBlanks !== 'boolean')
            throw Error('filterBlanks must be a boolean');
        next.filterBlanks = patch.filterBlanks;
    }
    if ('logCounts' in patch && patch.logCounts !== undefined) {
        if (typeof patch.logCounts !== 'boolean')
            throw Error('logCounts must be a boolean');
        next.logCounts = patch.logCounts;
    }
    if ('maxTurns' in patch && patch.maxTurns !== undefined) {
        if (typeof patch.maxTurns !== 'number' || !Number.isInteger(patch.maxTurns) || patch.maxTurns < 4 || patch.maxTurns > 99) {
            throw Error('maxTurns must be an integer between 4 and 99');
        }
        next.maxTurns = patch.maxTurns;
    }
    if ('keepTurns' in patch && patch.keepTurns !== undefined) {
        if (typeof patch.keepTurns !== 'number' || !Number.isInteger(patch.keepTurns) || patch.keepTurns < 1) {
            throw Error('keepTurns must be an integer >= 1');
        }
        next.keepTurns = patch.keepTurns;
    }
    const effMax = typeof next.maxTurns === 'number' ? next.maxTurns : DEFAULT_MAX_TURNS;
    const effKeep = typeof next.keepTurns === 'number' ? next.keepTurns : DEFAULT_KEEP_TURNS;
    if ('maxTurns' in patch || 'keepTurns' in patch) {
        if (!Number.isInteger(effKeep) || effKeep < 1 || effKeep >= effMax) {
            throw Error(`keepTurns must be an integer between 1 and ${effMax - 1}`);
        }
    }
    if ('port' in patch && patch.port !== undefined) {
        if (typeof patch.port !== 'number' || !Number.isInteger(patch.port) || patch.port < 1024 || patch.port > 65535) {
            throw Error('port must be an integer between 1024 and 65535');
        }
        next.port = patch.port;
    }
    if ('foldProviders' in patch && patch.foldProviders !== undefined) {
        if (patch.foldProviders === null) {
            delete next.foldProviders;
        }
        else {
            next.foldProviders = normalizeIdList(patch.foldProviders, 'foldProviders');
        }
    }
    if ('textProviders' in patch && patch.textProviders !== undefined) {
        next.textProviders = normalizeIdList(patch.textProviders, 'textProviders');
    }
    return next;
}
function renderHtml(csrfToken, uiOrigin, initialLang, initialTheme, initialWall) {
    const connectSrc = uiOrigin ? `'self' ${uiOrigin}` : `'self'`;
    const zh = (initialLang || '').toLowerCase().startsWith('zh');
    const langAttr = zh ? 'zh-CN' : 'en';
    const themeAttr = initialTheme === 'dark' ? 'dark' : 'light';
    const wallAttr = initialWall ? ' data-magpie-wall' : '';
    return `<!doctype html>
<html lang="${langAttr}" data-theme="${themeAttr}"${wallAttr}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="continuity-token" content="${csrfToken}">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src ${connectSrc}; img-src 'self' data:;">
<title>${zh ? '长聊续航 · 探测与可视化设置' : 'Continuity · Probe & Settings'}</title>
<style>
:root {
  color-scheme: light dark;
  --bg: var(--magpie-bg, Canvas);
  --fg: var(--magpie-fg, CanvasText);
  --muted: var(--magpie-muted, GrayText);
  --card: var(--magpie-pane, var(--magpie-card, color-mix(in srgb, Canvas 94%, CanvasText 6%)));
  --line: var(--magpie-line, color-mix(in srgb, CanvasText 15%, transparent));
  --accent: var(--magpie-accent, #2563eb);
  --accent-soft: var(--magpie-accent-soft, color-mix(in srgb, #2563eb 13%, transparent));
  --ok: #16a34a;
  --warn: #d97706;
  --bad: #dc2626;
}
* { box-sizing: border-box; }
html { background: var(--bg); color: var(--fg); font: 13px/1.5 var(--magpie-font, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif); -webkit-font-smoothing: antialiased; }
html[data-magpie-wall], html[data-magpie-wall] > body { background: transparent; }
body { margin: 0; padding: 20px 24px 32px; max-width: 1020px; }
h1 { font-size: 20px; font-weight: 600; margin: 0 0 6px; letter-spacing: -.01em; }
h2 { font-size: 14px; font-weight: 600; margin: 0 0 8px; }
h3 { font-size: 13px; font-weight: 600; margin: 0 0 6px; }
p { margin: 0 0 10px; }
.muted { color: var(--muted); }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 15px 16px; margin-bottom: 14px; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.spacer { flex: 1; }
button, input, select { font: inherit; color: inherit; }
button { background: var(--card); border: 1px solid var(--line); border-radius: 7px; padding: 5px 12px; cursor: pointer; }
button:hover:not(:disabled) { border-color: var(--muted); }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 500; }
button.primary:hover:not(:disabled) { filter: brightness(1.06); }
button:disabled { opacity: .48; cursor: not-allowed; }
input[type="number"], input[type="text"], select {
  background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 4px 8px;
}
input[type="number"] { width: 82px; }
input[type="text"] { width: 100%; max-width: 340px; }
select { max-width: 220px; padding-right: 22px; }
.tabs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; border-bottom: 1px solid var(--line); padding-bottom: 10px; }
.tab-btn { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 6px 14px; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
.tab-btn[aria-selected="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }
.tab-panel[hidden] { display: none; }
.table-wrap { overflow-x: auto; margin-top: 8px; }
table { width: 100%; border-collapse: collapse; min-width: 680px; }
th, td { text-align: left; padding: 8px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: 12px; font-weight: 500; color: var(--muted); white-space: nowrap; }
code { font-family: var(--magpie-code, ui-monospace, Menlo, monospace); font-size: 12px; }
.badge { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; white-space: nowrap; }
.b-capped, .b-truncated { background: color-mix(in srgb, var(--bad) 15%, transparent); color: var(--bad); }
.b-uncapped { background: color-mix(in srgb, var(--ok) 15%, transparent); color: var(--ok); }
.b-auth_error, .b-unavailable { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
.b-idle { background: color-mix(in srgb, var(--muted) 14%, transparent); color: var(--muted); }
.reason { display: block; font-size: 11.5px; color: var(--muted); margin-top: 3px; max-width: 320px; overflow-wrap: anywhere; }
.banner { padding: 10px 13px; border-radius: 8px; border: 1px solid var(--line); background: var(--accent-soft); margin-bottom: 14px; font-size: 12.5px; }
.banner.warn { background: color-mix(in srgb, var(--warn) 12%, transparent); border-color: color-mix(in srgb, var(--warn) 35%, transparent); }
.status { font-size: 12.5px; color: var(--muted); min-height: 18px; }
.pill { display: inline-block; font-size: 11px; padding: 0 5px; border-radius: 4px; border: 1px solid var(--line); color: var(--muted); margin-left: 4px; vertical-align: middle; }
.pill.native { color: var(--ok); background: color-mix(in srgb, var(--ok) 13%, transparent); border-color: color-mix(in srgb, var(--ok) 40%, transparent); font-weight: 600; }
.reason.ok { color: var(--ok); }

/* Visual settings controls */
.settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; margin-top: 10px; }
.setting-item { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: color-mix(in srgb, var(--bg) 55%, var(--card) 45%); }
.setting-title { font-weight: 600; font-size: 13px; }
.setting-desc { font-size: 12px; color: var(--muted); margin-top: 2px; }
.setting-group { padding: 12px; border: 1px solid var(--line); border-radius: 8px; margin-top: 12px; background: color-mix(in srgb, var(--bg) 55%, var(--card) 45%); }
.setting-group.dim { opacity: .62; }
.switch { position: relative; display: inline-block; width: 36px; height: 20px; flex: 0 0 auto; margin-top: 2px; }
.switch input { opacity: 0; width: 0; height: 0; }
.slider { position: absolute; inset: 0; background: color-mix(in srgb, var(--muted) 35%, transparent); border-radius: 999px; transition: .15s; cursor: pointer; }
.slider::before { content: ""; position: absolute; height: 14px; width: 14px; left: 3px; top: 3px; background: #fff; border-radius: 50%; transition: .15s; box-shadow: 0 1px 2px rgba(0,0,0,.25); }
.switch input:checked + .slider { background: var(--accent); }
.switch input:checked + .slider::before { transform: translateX(16px); }
.radio-row { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 8px; }
.radio-opt { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; padding: 6px 10px; border: 1px solid var(--line); border-radius: 7px; background: var(--bg); }
.radio-opt.active { border-color: var(--accent); background: var(--accent-soft); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line); background: var(--bg); font-size: 12px; }
.chip button { border: none; background: transparent; padding: 0 2px; font-size: 13px; line-height: 1; color: var(--muted); }
.chip button:hover { color: var(--bad); }
.check-chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); font-size: 12px; cursor: pointer; }
.formula { margin-top: 10px; padding: 8px 10px; border-radius: 7px; font-size: 12px; background: var(--accent-soft); border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent); }
.formula.err { background: color-mix(in srgb, var(--bad) 12%, transparent); border-color: color-mix(in srgb, var(--bad) 38%, transparent); color: var(--bad); }
details { margin-top: 12px; border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; background: color-mix(in srgb, var(--bg) 45%, var(--card) 55%); }
summary { cursor: pointer; font-weight: 600; font-size: 13px; user-select: none; }
pre.json-preview { margin: 8px 0 0; padding: 10px; border-radius: 7px; background: var(--bg); border: 1px solid var(--line); font: 11.5px/1.45 var(--magpie-code, ui-monospace, Menlo, monospace); overflow-x: auto; max-height: 220px; }
.save-bar {
  position: sticky; bottom: 10px; z-index: 20; margin-top: 14px;
  background: color-mix(in srgb, var(--card) 94%, var(--bg) 6%);
  backdrop-filter: blur(8px);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 10px 16px;
  box-shadow: 0 4px 18px rgba(0,0,0,.14);
}
.save-bar-inner { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.dirty-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--warn); margin-right: 6px; vertical-align: middle; }
.clean-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--ok); margin-right: 6px; vertical-align: middle; }
</style>
</head>
<body>
<header style="margin-bottom:14px">
  <h1 id="h-title"></h1>
  <p id="h-sub" class="muted"></p>
</header>

<div id="scope-banner" class="banner"></div>

<div class="tabs" role="tablist">
  <button id="tab-probe" class="tab-btn" type="button" role="tab" aria-selected="true"></button>
  <button id="tab-settings" class="tab-btn" type="button" role="tab" aria-selected="false"></button>
  <span class="spacer"></span>
  <span id="status" class="status" role="status" aria-live="polite"></span>
</div>

<section id="panel-probe" class="card tab-panel">
  <h2 id="h-probe"></h2>
  <div class="row">
    <label for="turns-input" id="lbl-turns"></label>
    <input id="turns-input" type="number" min="20" max="500" value="105">
    <button id="btn-probe" class="primary" type="button"></button>
    <button id="btn-refresh" type="button"></button>
    <button id="btn-use-rec" type="button" disabled></button>
  </div>
  <p id="probe-note" class="muted" style="font-size:12px;margin:8px 0 6px"></p>
  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th id="th-fold"></th>
          <th id="th-provider"></th>
          <th id="th-model"></th>
          <th id="th-live"></th>
          <th id="th-msg"></th>
          <th id="th-tool"></th>
          <th id="th-verdict"></th>
        </tr>
      </thead>
      <tbody id="tbody"></tbody>
    </table>
  </div>
</section>

<section id="panel-settings" class="card tab-panel" hidden>
  <h2 id="h-settings"></h2>
  <p id="settings-sub" class="muted" style="font-size:12px"></p>

  <div class="settings-grid">
    <label class="setting-item">
      <div>
        <div class="setting-title" id="lbl-fold-history"></div>
        <div class="setting-desc" id="desc-fold-history"></div>
      </div>
      <span class="switch"><input id="opt-fold-history" type="checkbox"><span class="slider"></span></span>
    </label>

    <label class="setting-item">
      <div>
        <div class="setting-title" id="lbl-filter-blanks"></div>
        <div class="setting-desc" id="desc-filter-blanks"></div>
      </div>
      <span class="switch"><input id="opt-filter-blanks" type="checkbox"><span class="slider"></span></span>
    </label>

    <label class="setting-item">
      <div>
        <div class="setting-title" id="lbl-log-counts"></div>
        <div class="setting-desc" id="desc-log-counts"></div>
      </div>
      <span class="switch"><input id="opt-log-counts" type="checkbox"><span class="slider"></span></span>
    </label>
  </div>

  <div id="group-scope" class="setting-group">
    <div class="setting-title" id="lbl-scope"></div>
    <div class="setting-desc" id="desc-scope"></div>
    <div class="radio-row">
      <label class="radio-opt" id="radio-sel-wrap">
        <input type="radio" name="fold-scope" id="scope-selective" value="selective">
        <span id="lbl-scope-selective"></span>
      </label>
      <label class="radio-opt" id="radio-all-wrap">
        <input type="radio" name="fold-scope" id="scope-all" value="all">
        <span id="lbl-scope-all"></span>
      </label>
    </div>
    <div id="fold-chips" class="chips"></div>
  </div>

  <div id="group-turns" class="setting-group">
    <div class="setting-title" id="lbl-turns-group"></div>
    <div class="setting-desc" id="desc-turns-group"></div>
    <div class="row" style="margin-top:10px;gap:18px">
      <label class="row" style="gap:6px">
        <span id="lbl-max-turns"></span>
        <input id="opt-max-turns" type="number" min="4" max="99" value="85">
      </label>
      <label class="row" style="gap:6px">
        <span id="lbl-keep-turns"></span>
        <input id="opt-keep-turns" type="number" min="1" max="98" value="30">
      </label>
    </div>
    <div id="turns-formula" class="formula"></div>
  </div>

  <details id="adv-details">
    <summary id="lbl-advanced"></summary>

    <div style="margin-top:12px">
      <h3 id="lbl-text-providers"></h3>
      <p id="desc-text-providers" class="muted" style="font-size:12px;margin-bottom:6px"></p>
      <div id="text-providers-list" class="chips"></div>
      <div class="row" style="margin-top:8px">
        <input id="text-provider-extra" type="text">
        <button id="btn-add-text-provider" type="button"></button>
      </div>
    </div>

    <div style="margin-top:14px">
      <h3 id="lbl-port"></h3>
      <p id="desc-port" class="muted" style="font-size:12px;margin-bottom:6px"></p>
      <input id="opt-port" type="number" min="1024" max="65535" value="3486">
    </div>

    <div id="configured-wrap" style="margin-top:14px;display:none">
      <h3 id="lbl-configured"></h3>
      <p id="desc-configured" class="muted" style="font-size:12px;margin-bottom:6px"></p>
      <div id="configured-chips" class="chips"></div>
    </div>

    <details style="margin-top:14px">
      <summary id="lbl-json-preview"></summary>
      <pre id="json-preview" class="json-preview"></pre>
    </details>
  </details>
</section>

<div class="save-bar">
  <div class="save-bar-inner">
    <span id="dirty-indicator" class="status"></span>
    <span class="spacer"></span>
    <button id="btn-revert" type="button" disabled></button>
    <button id="btn-save" class="primary" type="button" disabled></button>
  </div>
</div>

<script>
(() => {
  // Minimal Magpie page bridge (connects to parent frame when hosted inside Magpie).
  const pending = new Map();
  let seq = 0;
  let bridgeConnected = false;
  function rpc(method, params) {
    if (window.parent === window) return Promise.reject(new Error('standalone'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('bridge timeout')); }, 2500);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      window.parent.postMessage({magpie: 1, id, method, params}, '*');
    });
  }
  function applyTheme(t) {
    if (!t || typeof t !== 'object') return;
    const root = document.documentElement;
    if (typeof t.dark === 'boolean') {
      root.dataset.theme = t.dark ? 'dark' : 'light';
      root.style.colorScheme = t.dark ? 'dark' : 'light only';
    }
    if (t.lang) setLang(t.lang);
    root.toggleAttribute('data-magpie-wall', Boolean(t.wall));
    for (const [k, v] of Object.entries(t.tokens || {})) {
      root.style.setProperty('--magpie-' + k, String(v));
    }
  }
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent) return;
    const d = e.data;
    if (!d || d.magpie !== 1) return;
    if (d.event === 'theme') { applyTheme(d.data); return; }
    const p = pending.get(d.id);
    if (p) {
      pending.delete(d.id);
      if (d.error) p.reject(new Error(d.error));
      else p.resolve(d.result);
    }
  });

  // Report document height to Magpie parent host so the plugin iframe auto-expands instead of clipping.
  let lastHeight = -1;
  function reportSize() {
    if (window.parent === window) return;
    const h = Math.ceil(document.documentElement.getBoundingClientRect().height);
    if (h > 0 && h !== lastHeight) {
      lastHeight = h;
      window.parent.postMessage({magpie: 1, method: 'size', params: {height: h}}, '*');
    }
  }
  if (typeof ResizeObserver === 'function') {
    let roGuard = false;
    const ro = new ResizeObserver(() => {
      if (!roGuard) {
        roGuard = true;
        setTimeout(() => { roGuard = false; }, 0);
      }
      reportSize();
    });
    ro.observe(document.documentElement);
    if (document.body) ro.observe(document.body);
  }
  window.addEventListener('resize', reportSize);

  const I18N = {
    zh: {
      title: '长聊续航 · 探测与可视化设置',
      sub: '自动用各供应商最新 GPT 模型实测是否卡 100 轮限制，并在此页可视化管理全部插件参数，无需手改 JSON。',
      tabProbe: '上游轮数探测',
      tabSettings: '插件全部设置',
      hProbe: '上游 100 轮限制探测',
      turns: '测试轮数',
      probe: '检测所有上游',
      probing: '检测中…',
      refresh: '刷新渠道',
      useRec: '按检测结果更新勾选',
      note: '说明：默认自动选用每家供应商最新 GPT 模型（多模型时可下拉切换）；检测包含 1 轮存活 + N 轮消息 + N 次工具调用（含首轮口令校验），并同步做 /v1/responses/compact 云端原生压缩闭环回放校验——仅实测通过的供应商会标出「原生压缩」标签。',
      thFold: '纳入折叠',
      thProvider: '供应商',
      thModel: '探测模型（自动最新）',
      thLive: '1 轮对照',
      thMsg: '消息轮数',
      thTool: '工具调用',
      thVerdict: '判定与建议',
      empty: '未发现已启用的 GPT Responses 渠道。',
      vIdle: '未检测',
      vCapped: '卡轮数 · 建议加入',
      vTruncated: '静默截断 · 建议加入',
      vUncapped: '不卡 · 无需加入',
      vAuth: '鉴权失败 · 保持原状',
      vUnavail: '暂不可用 · 保持原状',
      unlisted: '未列出',
      nativeComp: '原生压缩',
      cmpSupported: '云端原生压缩：已实测支持（闭环回放校验通过）',
      cmpMagpie: '云端原生压缩：不支持（仅返回 magpie1 文本摘要）',
      cmpReplayFail: (reason) => '云端原生压缩：回放校验失败（' + reason + '）',
      cmpUnsupported: (st) => '云端原生压缩：不支持' + (st ? '（HTTP ' + st + '）' : ''),
      cmpUnknown: (reason) => '云端原生压缩：未确认（' + reason + '）',
      latestTag: '最新',
      foldAllTip: '当前为全局折叠模式；勾选任意渠道会切换为精准白名单模式',
      hSettings: '插件全部设置',
      settingsSub: '以下设置对应 Magpie 插件选项 JSON，修改后点击底部「保存全部设置」即刻热生效。',
      lblFoldHistory: '启用旧历史折叠（foldHistory）',
      descFoldHistory: '对话超出阈值时自动压缩早期轮次以避开 100 轮限制；关闭后仍保留空白过滤与 /compact 续聊。',
      lblFilterBlanks: '过滤空白进度行（filterBlanks）',
      descFilterBlanks: '隐藏 Codex 流式输出中仅含空白字符的中间进度气泡，不影响代码缩进与最终回复。',
      lblLogCounts: '记录折叠计数日志（logCounts）',
      descLogCounts: '在本地 Magpie 日志中记录折叠前后轮数，不记录任何消息正文。',
      lblScope: '折叠作用范围（foldProviders）',
      descScope: '推荐先跑上方检测，仅把卡轮数的渠道加入白名单，让无限制渠道保留完整原生上下文与高缓存命中。',
      scopeSel: '仅折叠已勾选渠道（精准白名单，推荐）',
      scopeAll: '折叠全部 GPT 渠道（兼容模式）',
      chipsEmpty: '当前白名单为空（0 家渠道会被折叠）。',
      chipsAllNote: '当前为兼容模式：保存后不写 foldProviders，对所有 GPT Responses 渠道折叠。',
      lblTurnsGroup: '折叠阈值与保留轮数（maxTurns / keepTurns）',
      descTurnsGroup: '按助手消息 + 工具调用累计计数。工具调用与返回结果会自动成对保留，不会被拆断。',
      lblMaxTurns: '触发阈值 maxTurns（4–99）',
      lblKeepTurns: '保留近轮 keepTurns（1 至 阈值-1）',
      formulaOk: (m, k) => '生效节奏：累计超过 ' + m + ' 轮时触发折叠，保留最近约 ' + k + ' 轮，之后每新增 ' + (m - k) + ' 轮再折叠一次。',
      formulaOff: '旧历史折叠已关闭，以上轮数仅在重新开启后生效。',
      errMax: '触发阈值 maxTurns 须为 4–99 之间的整数。',
      errKeep: (m) => '保留近轮 keepTurns 须为 1 至 ' + Math.max(1, m - 1) + ' 之间的整数（必须小于 maxTurns）。',
      errPort: '服务端口 port 须为 1024–65535 之间的整数。',
      lblAdvanced: '高级设置（混合供应商回退、服务端口与 JSON 预览）',
      lblTextProv: '混合供应商非 GPT 回退（textProviders）',
      descTextProv: '仅当某供应商同时提供 GPT 和非 GPT 模型、且开启了 compaction=native 时使用，让其非 GPT 模型执行 /compact 时仍走文本摘要。此项不控制 GPT 折叠名单，一般留空即可。',
      extraPlaceholder: '手动添加供应商 ID（逗号分隔）',
      addBtn: '添加',
      lblPort: '本页本地服务端口（port）',
      descPort: '仅监听 127.0.0.1 回环地址（默认 3486）。修改端口后需在 Magpie 中停用再启用插件生效。',
      lblConfigured: '批量配置托管列表（configuredProviders · 只读）',
      descConfigured: '由 setup.js apply 自动维护，保存设置时原样保留。',
      lblJsonPreview: '查看待保存的 JSON 预览',
      bannerOff: '当前生效：旧历史折叠已关闭（仅保留空白进度过滤与 /compact 续聊）。',
      bannerList: (list, m, k) => list.length
        ? '当前生效：精准白名单（仅折叠 ' + list.length + ' 家：' + list.join('、') + '）；超过 ' + m + ' 轮折叠并保留 ' + k + ' 轮（步进 ' + (m - k) + ' 轮）。'
        : '当前生效：精准白名单为空（0 家折叠，全部 GPT 渠道保持原生完整上下文）。',
      bannerAll: (m, k) => '当前生效：全局折叠模式（对全部 GPT 渠道折叠，超过 ' + m + ' 轮保留 ' + k + ' 轮）。建议先检测并切换为精准白名单。',
      dirtyYes: '有未保存修改',
      dirtyNo: '当前设置已与 Magpie 同步',
      btnRevert: '还原修改',
      btnSave: '保存全部设置',
      saved: '已保存全部设置，下一次请求立即生效。',
      savedPort: '已保存全部设置（端口变更需停用再启用插件生效）。',
      probeDone: (n, c) => '检测完成：共 ' + n + ' 家，建议纳入折叠 ' + c + ' 家（已同步到下方勾选，请点击「保存全部设置」生效）。',
      errPrefix: '操作失败：',
    },
    en: {
      title: 'Continuity · Probe & Visual Settings',
      sub: 'Auto-probe each provider with its newest GPT model for 100-turn caps and configure every plugin option visually—no JSON editing required.',
      tabProbe: 'Turn-Limit Probe',
      tabSettings: 'All Plugin Settings',
      hProbe: 'Upstream 100-Turn Limit Probe',
      turns: 'Probe turns',
      probe: 'Probe all providers',
      probing: 'Probing…',
      refresh: 'Refresh',
      useRec: 'Apply probe recommendations',
      note: 'Each provider auto-selects its newest GPT model (changeable via dropdown when multiple exist), runs 1 liveness turn + N messages + N tool calls with turn-1 canary recall, and performs a closed-loop /v1/responses/compact + sealed replay check—only verified providers display the "native compact" badge.',
      thFold: 'Fold',
      thProvider: 'Provider',
      thModel: 'Probe model (auto newest)',
      thLive: '1-turn',
      thMsg: 'Messages',
      thTool: 'Tool calls',
      thVerdict: 'Verdict',
      empty: 'No enabled GPT Responses providers found.',
      vIdle: 'Not probed',
      vCapped: 'Capped · Add',
      vTruncated: 'Truncated · Add',
      vUncapped: 'Uncapped · Skip',
      vAuth: 'Auth error · Keep',
      vUnavail: 'Unavailable · Keep',
      unlisted: 'unlisted',
      nativeComp: 'native compact',
      cmpSupported: 'Cloud native compact: verified (sealed replay recall passed)',
      cmpMagpie: 'Cloud native compact: unsupported (returned magpie1 text summary)',
      cmpReplayFail: (reason) => 'Cloud native compact: replay failed (' + reason + ')',
      cmpUnsupported: (st) => 'Cloud native compact: unsupported' + (st ? ' (HTTP ' + st + ')' : ''),
      cmpUnknown: (reason) => 'Cloud native compact: unverified (' + reason + ')',
      latestTag: 'newest',
      foldAllTip: 'Currently in fold-all mode; checking any provider switches to selective allowlist mode',
      hSettings: 'All Plugin Settings',
      settingsSub: 'Visual controls for all Continuity plugin options. Click "Save all settings" at the bottom to apply.',
      lblFoldHistory: 'Fold old history (foldHistory)',
      descFoldHistory: 'Compress older turns past the threshold to avoid 100-turn hard caps. Explicit /compact and blank filtering still work when off.',
      lblFilterBlanks: 'Filter blank progress rows (filterBlanks)',
      descFilterBlanks: 'Hide whitespace-only intermediate Codex progress rows while preserving code indentation and final replies.',
      lblLogCounts: 'Log fold counts (logCounts)',
      descLogCounts: 'Log before/after turn counts locally in Magpie logs without logging any message text.',
      lblScope: 'Fold scope (foldProviders)',
      descScope: 'Probe first and fold only capped providers so uncapped upstreams keep full native context and prompt cache.',
      scopeSel: 'Fold checked providers only (allowlist, recommended)',
      scopeAll: 'Fold all GPT providers (legacy mode)',
      chipsEmpty: 'Allowlist is empty (0 providers will be folded).',
      chipsAllNote: 'Legacy fold-all mode: foldProviders is omitted so every GPT Responses route is folded.',
      lblTurnsGroup: 'Threshold & retention (maxTurns / keepTurns)',
      descTurnsGroup: 'Counts assistant messages + tool calls conservatively; paired tool calls and outputs are kept intact.',
      lblMaxTurns: 'Threshold maxTurns (4–99)',
      lblKeepTurns: 'Keep recent keepTurns (1 to max-1)',
      formulaOk: (m, k) => 'Schedule: fold once past ' + m + ' turns, keeping ~' + k + ' recent turns (re-folds every +' + (m - k) + ' turns).',
      formulaOff: 'History folding is disabled; thresholds take effect when re-enabled.',
      errMax: 'maxTurns must be an integer between 4 and 99.',
      errKeep: (m) => 'keepTurns must be an integer between 1 and ' + Math.max(1, m - 1) + ' (must be < maxTurns).',
      errPort: 'port must be an integer between 1024 and 65535.',
      lblAdvanced: 'Advanced (mixed-provider /compact fallback, service port & JSON preview)',
      lblTextProv: 'Mixed-provider non-GPT /compact fallback (textProviders)',
      descTextProv: 'Only for providers serving both GPT and non-GPT models with compaction=native, so non-GPT /compact falls back to text summary. Does NOT control GPT folding.',
      extraPlaceholder: 'Add provider IDs (comma-separated)',
      addBtn: 'Add',
      lblPort: 'Local UI service port (port)',
      descPort: 'Listens on 127.0.0.1 only (default 3486). Changing port requires disabling & re-enabling the plugin in Magpie.',
      lblConfigured: 'Managed providers (configuredProviders · read-only)',
      descConfigured: 'Maintained by setup.js apply and preserved automatically on save.',
      lblJsonPreview: 'Inspect JSON payload to be saved',
      bannerOff: 'Active: history folding is OFF (blank filtering & /compact remain active).',
      bannerList: (list, m, k) => list.length
        ? 'Active: selective allowlist (' + list.length + ': ' + list.join(', ') + '); folds past ' + m + ' turns keeping ' + k + ' (step ' + (m - k) + ').'
        : 'Active: selective allowlist with 0 providers (all GPT routes keep full native context).',
      bannerAll: (m, k) => 'Active: fold ALL GPT providers (past ' + m + ' turns keeping ' + k + '). Run a probe to switch to selective allowlist.',
      dirtyYes: 'Unsaved changes',
      dirtyNo: 'Synced with Magpie options',
      btnRevert: 'Revert',
      btnSave: 'Save all settings',
      saved: 'All settings saved; active on the next request.',
      savedPort: 'Settings saved (re-enable plugin in Magpie for the new port to take effect).',
      probeDone: (n, c) => 'Probed ' + n + ' provider(s); ' + c + ' recommended for folding. Click "Save all settings" to apply.',
      errPrefix: 'Error: ',
    },
  };

  let lang = document.documentElement.lang.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  const T = () => I18N[lang] || I18N.en;
  function setLang(l) {
    lang = String(l || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    renderAll();
  }

  let state = {targets: [], knownProviders: [], options: {}, results: {}, recommended: null};
  let selectedModels = {};
  let draft = null;
  let activeTab = 'probe';
  let busy = false;
  let tokenTaken = false;
  const csrf = () => document.querySelector('meta[name="continuity-token"]')?.content || '';

  function reloadForToken() {
    const u = new URL(location.href);
    if (u.searchParams.has('reauth') && !tokenTaken) return false;
    u.searchParams.set('reauth', String(Date.now()));
    location.replace(u.href);
    return true;
  }

  async function api(path, method = 'GET', body = undefined) {
    const res = await fetch(new URL(path, location.href), {
      method,
      headers: method === 'POST'
        ? {'content-type': 'application/json', '${TOKEN_HEADER}': csrf()}
        : {'${TOKEN_HEADER}': csrf()},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 403 && reloadForToken()) throw new Error('Reloading session token…');
    if (res.ok) tokenTaken = true;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function optionsToDraft(opts) {
    const o = opts || {};
    const foldSelective = Array.isArray(o.foldProviders);
    return {
      foldHistory: o.foldHistory !== false,
      filterBlanks: o.filterBlanks !== false,
      logCounts: Boolean(o.logCounts),
      foldScope: foldSelective ? 'selective' : 'all',
      foldProviders: new Set(foldSelective ? o.foldProviders.filter(x => typeof x === 'string' && x.trim()) : []),
      maxTurns: Number.isInteger(o.maxTurns) ? o.maxTurns : ${DEFAULT_MAX_TURNS},
      keepTurns: Number.isInteger(o.keepTurns) ? o.keepTurns : ${DEFAULT_KEEP_TURNS},
      textProviders: new Set(Array.isArray(o.textProviders) ? o.textProviders.filter(x => typeof x === 'string' && x.trim()) : []),
      port: Number.isInteger(o.port) ? o.port : ${DEFAULT_PORT},
    };
  }

  function validateDraft(d) {
    const t = T();
    if (!Number.isInteger(d.maxTurns) || d.maxTurns < 4 || d.maxTurns > 99) return t.errMax;
    if (!Number.isInteger(d.keepTurns) || d.keepTurns < 1 || d.keepTurns >= d.maxTurns) return t.errKeep(d.maxTurns);
    if (!Number.isInteger(d.port) || d.port < 1024 || d.port > 65535) return t.errPort;
    return null;
  }

  function buildNextOptions(d) {
    const next = {...(state.options || {})};
    next.foldHistory = Boolean(d.foldHistory);
    next.filterBlanks = Boolean(d.filterBlanks);
    next.logCounts = Boolean(d.logCounts);
    next.maxTurns = d.maxTurns;
    next.keepTurns = d.keepTurns;
    next.textProviders = [...d.textProviders].sort();
    next.port = d.port;
    if (d.foldScope === 'selective') next.foldProviders = [...d.foldProviders].sort();
    else delete next.foldProviders;
    return next;
  }

  function buildPatch(d) {
    return {
      foldHistory: Boolean(d.foldHistory),
      filterBlanks: Boolean(d.filterBlanks),
      logCounts: Boolean(d.logCounts),
      maxTurns: d.maxTurns,
      keepTurns: d.keepTurns,
      textProviders: [...d.textProviders].sort(),
      port: d.port,
      foldProviders: d.foldScope === 'selective' ? [...d.foldProviders].sort() : null,
    };
  }

  function sameSet(a, b) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }

  function isDirty() {
    if (!draft) return false;
    const base = optionsToDraft(state.options);
    return (
      draft.foldHistory !== base.foldHistory ||
      draft.filterBlanks !== base.filterBlanks ||
      draft.logCounts !== base.logCounts ||
      draft.foldScope !== base.foldScope ||
      (draft.foldScope === 'selective' && !sameSet(draft.foldProviders, base.foldProviders)) ||
      draft.maxTurns !== base.maxTurns ||
      draft.keepTurns !== base.keepTurns ||
      !sameSet(draft.textProviders, base.textProviders) ||
      draft.port !== base.port
    );
  }

  function renderStatic() {
    const t = T();
    document.title = t.title;
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('h-title', t.title);
    set('h-sub', t.sub);
    set('tab-probe', t.tabProbe);
    set('tab-settings', t.tabSettings);
    set('h-probe', t.hProbe);
    set('lbl-turns', t.turns);
    set('btn-probe', busy ? t.probing : t.probe);
    set('btn-refresh', t.refresh);
    set('btn-use-rec', t.useRec);
    set('probe-note', t.note);
    set('th-fold', t.thFold);
    set('th-provider', t.thProvider);
    set('th-model', t.thModel);
    set('th-live', t.thLive);
    set('th-msg', t.thMsg);
    set('th-tool', t.thTool);
    set('th-verdict', t.thVerdict);
    set('h-settings', t.hSettings);
    set('settings-sub', t.settingsSub);
    set('lbl-fold-history', t.lblFoldHistory);
    set('desc-fold-history', t.descFoldHistory);
    set('lbl-filter-blanks', t.lblFilterBlanks);
    set('desc-filter-blanks', t.descFilterBlanks);
    set('lbl-log-counts', t.lblLogCounts);
    set('desc-log-counts', t.descLogCounts);
    set('lbl-scope', t.lblScope);
    set('desc-scope', t.descScope);
    set('lbl-scope-selective', t.scopeSel);
    set('lbl-scope-all', t.scopeAll);
    set('lbl-turns-group', t.lblTurnsGroup);
    set('desc-turns-group', t.descTurnsGroup);
    set('lbl-max-turns', t.lblMaxTurns);
    set('lbl-keep-turns', t.lblKeepTurns);
    set('lbl-advanced', t.lblAdvanced);
    set('lbl-text-providers', t.lblTextProv);
    set('desc-text-providers', t.descTextProv);
    set('btn-add-text-provider', t.addBtn);
    set('lbl-port', t.lblPort);
    set('desc-port', t.descPort);
    set('lbl-configured', t.lblConfigured);
    set('desc-configured', t.descConfigured);
    set('lbl-json-preview', t.lblJsonPreview);
    set('btn-revert', t.btnRevert);
    set('btn-save', t.btnSave);
    const extra = document.getElementById('text-provider-extra');
    if (extra) extra.placeholder = t.extraPlaceholder;
  }

  function renderBanner() {
    const t = T();
    const el = document.getElementById('scope-banner');
    const opts = state.options || {};
    const m = Number.isInteger(opts.maxTurns) ? opts.maxTurns : ${DEFAULT_MAX_TURNS};
    const k = Number.isInteger(opts.keepTurns) ? opts.keepTurns : ${DEFAULT_KEEP_TURNS};
    if (opts.foldHistory === false) {
      el.className = 'banner';
      el.textContent = t.bannerOff;
    } else if (Array.isArray(opts.foldProviders)) {
      el.className = 'banner';
      el.textContent = t.bannerList(opts.foldProviders, m, k);
    } else {
      el.className = 'banner warn';
      el.textContent = t.bannerAll(m, k);
    }
  }

  function fmtStep(step, checkRecall) {
    if (!step) return '—';
    if (step.ok) {
      if (checkRecall && step.recalled === false) return '200 (lost) · ' + step.ms + 'ms';
      return '200 · ' + step.ms + 'ms';
    }
    return (step.status ? 'HTTP ' + step.status : 'ERR') + ' · ' + step.ms + 'ms';
  }

  function verdictBadge(r) {
    const t = T();
    if (!r) return ['b-idle', t.vIdle];
    if (r.verdict === 'capped') return ['b-capped', t.vCapped];
    if (r.verdict === 'truncated') return ['b-truncated', t.vTruncated];
    if (r.verdict === 'uncapped') return ['b-uncapped', t.vUncapped];
    if (r.verdict === 'auth_error') return ['b-auth_error', t.vAuth];
    return ['b-unavailable', t.vUnavail];
  }

  function renderTable() {
    const t = T();
    const d = draft || optionsToDraft(state.options);
    const tbody = document.getElementById('tbody');
    tbody.replaceChildren();
    document.getElementById('btn-use-rec').disabled = busy || !Array.isArray(state.recommended);

    if (!state.targets.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7;
      td.className = 'muted';
      td.textContent = t.empty;
      tr.append(td);
      tbody.append(tr);
      return;
    }

    for (const target of state.targets) {
      const r = state.results[target.providerId];
      const tr = document.createElement('tr');

      const tdCb = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = d.foldScope === 'selective' && d.foldProviders.has(target.providerId);
      cb.disabled = busy;
      if (d.foldScope === 'all') {
        cb.title = t.foldAllTip;
        cb.style.opacity = '0.55';
      }
      cb.addEventListener('change', () => {
        if (d.foldScope === 'all') d.foldScope = 'selective';
        if (cb.checked) d.foldProviders.add(target.providerId);
        else d.foldProviders.delete(target.providerId);
        renderTable();
        renderSettings();
      });
      tdCb.append(cb);

      const tdProv = document.createElement('td');
      const strong = document.createElement('strong');
      strong.textContent = target.providerId;
      tdProv.append(strong);
      if (target.providerName && target.providerName !== target.providerId) {
        const sub = document.createElement('span');
        sub.className = 'muted';
        sub.textContent = ' (' + target.providerName + ')';
        tdProv.append(sub);
      }
      if (target.unlisted) {
        const pill = document.createElement('span');
        pill.className = 'pill';
        pill.textContent = t.unlisted;
        tdProv.append(pill);
      }
      if (r?.nativeCompaction?.supported) {
        const pill = document.createElement('span');
        pill.className = 'pill native';
        pill.textContent = t.nativeComp;
        pill.title = r.nativeCompaction.reason || t.cmpSupported;
        tdProv.append(pill);
      }

      const tdModel = document.createElement('td');
      const models = Array.isArray(target.models) && target.models.length ? target.models : [target.model];
      const chosen = selectedModels[target.providerId] && models.includes(selectedModels[target.providerId])
        ? selectedModels[target.providerId]
        : models[0];
      selectedModels[target.providerId] = chosen;
      if (models.length > 1) {
        const sel = document.createElement('select');
        sel.disabled = busy;
        models.forEach((m, idx) => {
          const opt = document.createElement('option');
          opt.value = m;
          opt.textContent = idx === 0 ? (m + ' (' + t.latestTag + ')') : m;
          if (m === chosen) opt.selected = true;
          sel.append(opt);
        });
        sel.addEventListener('change', () => {
          selectedModels[target.providerId] = sel.value;
        });
        tdModel.append(sel);
      } else {
        const code = document.createElement('code');
        code.textContent = chosen;
        tdModel.append(code);
      }

      const tdLive = document.createElement('td');
      tdLive.textContent = fmtStep(r?.live, false);

      const tdMsg = document.createElement('td');
      tdMsg.textContent = fmtStep(r?.messages, true);

      const tdTool = document.createElement('td');
      tdTool.textContent = fmtStep(r?.tools, true);

      const tdVerdict = document.createElement('td');
      const [cls, label] = verdictBadge(r);
      const badge = document.createElement('span');
      badge.className = 'badge ' + cls;
      badge.textContent = label;
      tdVerdict.append(badge);
      if (r?.reason) {
        const reason = document.createElement('span');
        reason.className = 'reason';
        reason.textContent = r.reason;
        tdVerdict.append(reason);
      }
      if (r?.nativeCompaction) {
        const nc = r.nativeCompaction;
        const cmpEl = document.createElement('span');
        cmpEl.className = nc.supported ? 'reason ok' : 'reason';
        if (nc.verdict === 'supported') cmpEl.textContent = t.cmpSupported;
        else if (nc.verdict === 'magpie_summary') cmpEl.textContent = t.cmpMagpie;
        else if (nc.verdict === 'replay_failed') cmpEl.textContent = t.cmpReplayFail(nc.reason);
        else if (nc.verdict === 'unsupported') cmpEl.textContent = t.cmpUnsupported(nc.status);
        else cmpEl.textContent = t.cmpUnknown(nc.reason);
        if (nc.reason) cmpEl.title = nc.reason;
        tdVerdict.append(cmpEl);
      }

      tr.append(tdCb, tdProv, tdModel, tdLive, tdMsg, tdTool, tdVerdict);
      tbody.append(tr);
    }
  }

  function renderSettings() {
    const t = T();
    const d = draft || optionsToDraft(state.options);

    document.getElementById('opt-fold-history').checked = d.foldHistory;
    document.getElementById('opt-filter-blanks').checked = d.filterBlanks;
    document.getElementById('opt-log-counts').checked = d.logCounts;
    document.getElementById('opt-fold-history').disabled = busy;
    document.getElementById('opt-filter-blanks').disabled = busy;
    document.getElementById('opt-log-counts').disabled = busy;

    document.getElementById('group-scope').classList.toggle('dim', !d.foldHistory);
    document.getElementById('group-turns').classList.toggle('dim', !d.foldHistory);

    const rSel = document.getElementById('scope-selective');
    const rAll = document.getElementById('scope-all');
    rSel.checked = d.foldScope === 'selective';
    rAll.checked = d.foldScope === 'all';
    rSel.disabled = busy;
    rAll.disabled = busy;
    document.getElementById('radio-sel-wrap').classList.toggle('active', d.foldScope === 'selective');
    document.getElementById('radio-all-wrap').classList.toggle('active', d.foldScope === 'all');

    const foldChips = document.getElementById('fold-chips');
    foldChips.replaceChildren();
    if (d.foldScope === 'all') {
      const span = document.createElement('span');
      span.className = 'muted';
      span.style.fontSize = '12px';
      span.textContent = t.chipsAllNote;
      foldChips.append(span);
    } else if (!d.foldProviders.size) {
      const span = document.createElement('span');
      span.className = 'muted';
      span.style.fontSize = '12px';
      span.textContent = t.chipsEmpty;
      foldChips.append(span);
    } else {
      for (const id of [...d.foldProviders].sort()) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        const code = document.createElement('code');
        code.textContent = id;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = '×';
        rm.disabled = busy;
        rm.addEventListener('click', () => {
          d.foldProviders.delete(id);
          renderTable();
          renderSettings();
        });
        chip.append(code, rm);
        foldChips.append(chip);
      }
    }

    const maxInput = document.getElementById('opt-max-turns');
    const keepInput = document.getElementById('opt-keep-turns');
    const portInput = document.getElementById('opt-port');
    if (document.activeElement !== maxInput) maxInput.value = Number.isFinite(d.maxTurns) ? String(d.maxTurns) : '';
    if (document.activeElement !== keepInput) keepInput.value = Number.isFinite(d.keepTurns) ? String(d.keepTurns) : '';
    if (document.activeElement !== portInput) portInput.value = Number.isFinite(d.port) ? String(d.port) : '';
    maxInput.disabled = busy;
    keepInput.disabled = busy;
    portInput.disabled = busy;

    const valErr = validateDraft(d);
    const formula = document.getElementById('turns-formula');
    if (valErr && (valErr === t.errMax || valErr === t.errKeep(d.maxTurns))) {
      formula.className = 'formula err';
      formula.textContent = valErr;
    } else if (!d.foldHistory) {
      formula.className = 'formula';
      formula.textContent = t.formulaOff;
    } else {
      formula.className = 'formula';
      formula.textContent = t.formulaOk(d.maxTurns, d.keepTurns);
    }

    // textProviders checkboxes
    const tpBox = document.getElementById('text-providers-list');
    tpBox.replaceChildren();
    const allIds = [...new Set([
      ...(state.knownProviders || []),
      ...state.targets.map(x => x.providerId),
      ...d.textProviders,
    ])].sort();
    for (const id of allIds) {
      const lbl = document.createElement('label');
      lbl.className = 'check-chip';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = d.textProviders.has(id);
      cb.disabled = busy;
      cb.addEventListener('change', () => {
        if (cb.checked) d.textProviders.add(id);
        else d.textProviders.delete(id);
        renderSettings();
      });
      const code = document.createElement('code');
      code.textContent = id;
      lbl.append(cb, code);
      tpBox.append(lbl);
    }

    // configuredProviders read-only pills
    const cfgIds = Array.isArray(state.options?.configuredProviders) ? state.options.configuredProviders : [];
    const cfgWrap = document.getElementById('configured-wrap');
    const cfgChips = document.getElementById('configured-chips');
    cfgWrap.style.display = cfgIds.length ? 'block' : 'none';
    cfgChips.replaceChildren();
    for (const id of cfgIds) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      const code = document.createElement('code');
      code.textContent = id;
      chip.append(code);
      cfgChips.append(chip);
    }

    // JSON preview
    document.getElementById('json-preview').textContent = JSON.stringify(buildNextOptions(d), null, 2);

    // Sticky save bar state
    const dirty = isDirty();
    const ind = document.getElementById('dirty-indicator');
    ind.replaceChildren();
    if (valErr) {
      ind.style.color = 'var(--bad)';
      ind.textContent = valErr;
    } else {
      ind.style.color = '';
      const dot = document.createElement('span');
      dot.className = dirty ? 'dirty-dot' : 'clean-dot';
      ind.append(dot, document.createTextNode(dirty ? t.dirtyYes : t.dirtyNo));
    }
    document.getElementById('btn-save').disabled = busy || !dirty || Boolean(valErr);
    document.getElementById('btn-revert').disabled = busy || !dirty;
    document.getElementById('btn-add-text-provider').disabled = busy;
  }

  function renderTabs() {
    const isProbe = activeTab === 'probe';
    document.getElementById('tab-probe').setAttribute('aria-selected', isProbe ? 'true' : 'false');
    document.getElementById('tab-settings').setAttribute('aria-selected', isProbe ? 'false' : 'true');
    document.getElementById('panel-probe').hidden = !isProbe;
    document.getElementById('panel-settings').hidden = isProbe;
  }

  function renderAll() {
    renderStatic();
    renderTabs();
    renderBanner();
    renderTable();
    renderSettings();
    requestAnimationFrame(reportSize);
  }

  function setStatus(msg) {
    document.getElementById('status').textContent = msg || '';
  }

  function setBusy(v) {
    busy = v;
    document.getElementById('btn-probe').disabled = v || !state.targets.length;
    document.getElementById('btn-refresh').disabled = v;
    renderAll();
  }

  async function loadState() {
    setBusy(true);
    try {
      const data = await api('api/state');
      let opts = data.options || {};
      if (bridgeConnected) {
        try {
          const liveOpts = await rpc('options.get');
          if (liveOpts && typeof liveOpts === 'object') opts = liveOpts;
        } catch {}
      }
      state.targets = data.targets || [];
      state.knownProviders = data.knownProviders || [];
      state.options = opts;
      if (Array.isArray(data.lastResults) && data.lastResults.length) {
        state.results = {};
        for (const r of data.lastResults) state.results[r.providerId] = r;
      }
      draft = optionsToDraft(opts);
      renderAll();
      setStatus('');
    } catch (e) {
      setStatus(T().errPrefix + (e?.message || e));
    } finally {
      setBusy(false);
    }
  }

  async function runProbe() {
    const turns = Math.max(20, Math.min(500, Number(document.getElementById('turns-input').value) || 105));
    setBusy(true);
    setStatus(T().probing);
    try {
      const models = {};
      for (const target of state.targets) {
        if (selectedModels[target.providerId]) models[target.providerId] = selectedModels[target.providerId];
      }
      const data = await api('api/probe', 'POST', {turns, models});
      state.results = {};
      for (const r of data.results || []) state.results[r.providerId] = r;
      const rec = Array.isArray(data.recommendedFoldProviders) ? data.recommendedFoldProviders : [];
      state.recommended = rec;
      if (!draft) draft = optionsToDraft(state.options);
      draft.foldScope = 'selective';
      draft.foldProviders = new Set(rec);
      renderAll();
      setStatus(T().probeDone((data.results || []).length, rec.length));
    } catch (e) {
      setStatus(T().errPrefix + (e?.message || e));
    } finally {
      setBusy(false);
    }
  }

  async function saveAllSettings() {
    if (!draft) return;
    const err = validateDraft(draft);
    if (err) { setStatus(T().errPrefix + err); return; }
    const prevPort = Number.isInteger(state.options?.port) ? state.options.port : ${DEFAULT_PORT};
    const nextOpts = buildNextOptions(draft);
    const patch = buildPatch(draft);
    setBusy(true);
    try {
      let savedViaBridge = false;
      if (bridgeConnected) {
        try {
          const saved = await rpc('options.set', {options: nextOpts});
          state.options = (saved && typeof saved === 'object') ? saved : nextOpts;
          savedViaBridge = true;
        } catch {}
      }
      if (!savedViaBridge) {
        const res = await api('api/apply', 'POST', {options: patch});
        state.options = res.options || nextOpts;
      }
      draft = optionsToDraft(state.options);
      renderAll();
      setStatus(draft.port !== prevPort ? T().savedPort : T().saved);
    } catch (e) {
      setStatus(T().errPrefix + (e?.message || e));
    } finally {
      setBusy(false);
    }
  }

  // Wire up events
  document.getElementById('tab-probe').addEventListener('click', () => {
    activeTab = 'probe';
    renderTabs();
    requestAnimationFrame(reportSize);
  });
  document.getElementById('tab-settings').addEventListener('click', () => {
    activeTab = 'settings';
    renderTabs();
    requestAnimationFrame(reportSize);
  });
  document.getElementById('adv-details').addEventListener('toggle', () => requestAnimationFrame(reportSize));
  document.getElementById('btn-probe').addEventListener('click', runProbe);
  document.getElementById('btn-refresh').addEventListener('click', loadState);
  document.getElementById('btn-use-rec').addEventListener('click', () => {
    if (!Array.isArray(state.recommended) || !draft) return;
    draft.foldScope = 'selective';
    draft.foldProviders = new Set(state.recommended);
    renderAll();
  });
  document.getElementById('opt-fold-history').addEventListener('change', (e) => {
    if (!draft) return;
    draft.foldHistory = Boolean(e.target.checked);
    renderSettings();
  });
  document.getElementById('opt-filter-blanks').addEventListener('change', (e) => {
    if (!draft) return;
    draft.filterBlanks = Boolean(e.target.checked);
    renderSettings();
  });
  document.getElementById('opt-log-counts').addEventListener('change', (e) => {
    if (!draft) return;
    draft.logCounts = Boolean(e.target.checked);
    renderSettings();
  });
  document.getElementById('scope-selective').addEventListener('change', () => {
    if (!draft) return;
    draft.foldScope = 'selective';
    renderTable();
    renderSettings();
  });
  document.getElementById('scope-all').addEventListener('change', () => {
    if (!draft) return;
    draft.foldScope = 'all';
    renderTable();
    renderSettings();
  });
  document.getElementById('opt-max-turns').addEventListener('input', (e) => {
    if (!draft) return;
    const raw = String(e.target.value).trim();
    draft.maxTurns = raw === '' ? NaN : Number(raw);
    renderSettings();
  });
  document.getElementById('opt-keep-turns').addEventListener('input', (e) => {
    if (!draft) return;
    const raw = String(e.target.value).trim();
    draft.keepTurns = raw === '' ? NaN : Number(raw);
    renderSettings();
  });
  document.getElementById('opt-port').addEventListener('input', (e) => {
    if (!draft) return;
    const raw = String(e.target.value).trim();
    draft.port = raw === '' ? NaN : Number(raw);
    renderSettings();
  });
  document.getElementById('btn-add-text-provider').addEventListener('click', () => {
    if (!draft) return;
    const input = document.getElementById('text-provider-extra');
    const parts = String(input.value || '').split(/[,，\\s]+/).map(s => s.trim()).filter(Boolean);
    for (const p of parts) draft.textProviders.add(p);
    input.value = '';
    renderSettings();
  });
  document.getElementById('btn-revert').addEventListener('click', () => {
    draft = optionsToDraft(state.options);
    renderAll();
    setStatus('');
  });
  document.getElementById('btn-save').addEventListener('click', saveAllSettings);

  draft = optionsToDraft({});
  renderAll();
  rpc('hello').then((info) => {
    bridgeConnected = true;
    applyTheme(info);
  }).catch(() => {}).finally(loadState);
})();
</script>
</body>
</html>`;
}
export async function startService(cfg = {}) {
    const dir = cfg.dir || configDir();
    const desiredPort = cfg.port ?? DEFAULT_PORT;
    const token = randomBytes(32).toString('hex');
    let boundPort = desiredPort;
    const lastResultsMap = new Map();
    const readCurrentOptions = () => {
        try {
            return { ...(findPlugin(dir).options || {}) };
        }
        catch {
            return {};
        }
    };
    const getTargets = async (gateway, apiKey) => discoverAllTargets(dir, gateway, apiKey, cfg.fetchImpl);
    const server = createServer(async (req, res) => {
        try {
            if (!hostOK(req, boundPort)) {
                sendJson(res, 403, { error: 'Forbidden host' });
                return;
            }
            const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
            const method = req.method || 'GET';
            if (url.pathname === '/_continuity/health' && method === 'GET') {
                sendJson(res, 200, { ok: true, app: 'magpie-continuity', port: boundPort });
                return;
            }
            if ((url.pathname === '/' || url.pathname === '/index.html') && method === 'GET') {
                const uiOrigin = safeOrigin(url.searchParams.get('uiOrigin'));
                const html = renderHtml(token, uiOrigin, url.searchParams.get('lang') || undefined, url.searchParams.get('theme') || undefined, url.searchParams.get('wall') === '1');
                res.writeHead(200, {
                    'content-type': 'text/html; charset=utf-8',
                    'cache-control': 'no-store',
                    'x-content-type-options': 'nosniff',
                    'referrer-policy': 'no-referrer',
                });
                res.end(html);
                return;
            }
            const cors = corsHeaders(req);
            if (method === 'OPTIONS') {
                if (!originOK(req, boundPort)) {
                    sendJson(res, 403, { error: 'Forbidden' }, cors);
                    return;
                }
                res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...cors });
                res.end();
                return;
            }
            if (!originOK(req, boundPort) || !tokenOK(req, token)) {
                sendJson(res, 403, { error: 'Forbidden' }, cors);
                return;
            }
            if (url.pathname === '/api/state' && method === 'GET') {
                const gateway = resolveGateway(dir, cfg.gateway);
                const apiKey = resolveApiKey(cfg.apiKey);
                const targets = await getTargets(gateway, apiKey);
                const options = readCurrentOptions();
                const knownProviders = [...new Set([
                        ...listAllKnownProviderIds(dir),
                        ...targets.map(t => t.providerId),
                    ])].sort();
                sendJson(res, 200, {
                    gateway,
                    targets,
                    knownProviders,
                    options,
                    lastResults: [...lastResultsMap.values()],
                }, cors);
                return;
            }
            if (url.pathname === '/api/probe' && method === 'POST') {
                const raw = await readBody(req);
                const body = raw ? JSON.parse(raw) : {};
                const turns = Number.isInteger(body.turns) && body.turns >= 20 && body.turns <= 500
                    ? body.turns
                    : 105;
                const gateway = resolveGateway(dir, cfg.gateway);
                const apiKey = resolveApiKey(cfg.apiKey);
                let targets = await getTargets(gateway, apiKey);
                if (Array.isArray(body.providers) && body.providers.length) {
                    const wanted = new Set(body.providers.filter(x => typeof x === 'string'));
                    targets = targets.filter(t => wanted.has(t.providerId));
                }
                const overrides = body.models && typeof body.models === 'object' ? body.models : undefined;
                if (overrides) {
                    targets = targets.map(t => {
                        const picked = overrides[t.providerId];
                        if (typeof picked === 'string' && picked.trim() && isGPT(picked.trim())) {
                            const m = picked.trim();
                            return { ...t, model: m, fullModel: `${t.providerId}/${m}` };
                        }
                        return t;
                    });
                }
                const results = await probeProviders(targets, {
                    gateway,
                    apiKey,
                    turns,
                    fetchImpl: cfg.fetchImpl,
                });
                if (!Array.isArray(body.providers) || !body.providers.length)
                    lastResultsMap.clear();
                for (const r of results)
                    lastResultsMap.set(r.providerId, r);
                const existing = readCurrentOptions().foldProviders;
                const recommendedFoldProviders = mergeFoldProviders(existing, results);
                sendJson(res, 200, { turns, results, recommendedFoldProviders }, cors);
                return;
            }
            if (url.pathname === '/api/apply' && method === 'POST') {
                const raw = await readBody(req);
                const body = raw ? JSON.parse(raw) : {};
                const current = readCurrentOptions();
                let patch;
                if (body.options && typeof body.options === 'object' && !Array.isArray(body.options)) {
                    patch = body.options;
                }
                else if ('foldProviders' in body) {
                    patch = { foldProviders: body.foldProviders };
                }
                else {
                    sendJson(res, 400, { error: 'Expected options or foldProviders in request body' }, cors);
                    return;
                }
                let next;
                try {
                    next = sanitizeOptionsPatch(current, patch);
                }
                catch (err) {
                    sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid options' }, cors);
                    return;
                }
                if (cfg.applyOptions) {
                    cfg.applyOptions(next);
                }
                else {
                    const plugin = findPlugin(dir);
                    writePluginOptions(plugin.spec, next);
                }
                sendJson(res, 200, { ok: true, options: next }, cors);
                return;
            }
            sendJson(res, 404, { error: 'Not found' }, cors);
        }
        catch (err) {
            sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal error' });
        }
    });
    await new Promise((resolveReady, rejectReady) => {
        server.once('error', rejectReady);
        server.listen(desiredPort, '127.0.0.1', () => {
            server.off('error', rejectReady);
            const addr = server.address();
            if (addr && typeof addr === 'object')
                boundPort = addr.port;
            resolveReady();
        });
    });
    return {
        port: boundPort,
        token,
        close: () => new Promise((resClose, rejClose) => {
            server.close(err => err ? rejClose(err) : resClose());
            server.closeAllConnections?.();
        }),
    };
}
async function isHealthyContinuity(port, fetchImpl = fetch) {
    try {
        const r = await fetchImpl(`http://127.0.0.1:${port}/_continuity/health`, {
            signal: AbortSignal.timeout(1000),
            redirect: 'error',
        });
        if (!r.ok)
            return false;
        const j = (await r.json());
        return j.app === 'magpie-continuity';
    }
    catch {
        return false;
    }
}
export async function createServiceSupervisor(cfg = {}) {
    const port = cfg.port ?? DEFAULT_PORT;
    const pollMs = Math.max(50, cfg.pollMs ?? 1000);
    const initialRetries = Math.max(0, cfg.initialRetries ?? 3);
    const retryDelayMs = Math.max(20, cfg.retryDelayMs ?? 250);
    let owned;
    let attached = false;
    let stopped = false;
    let inflight;
    let lastWarn = '';
    const attemptBind = async () => {
        if (stopped || owned)
            return;
        if (attached && await isHealthyContinuity(port, cfg.fetchImpl))
            return;
        try {
            const svc = await startService({ ...cfg, port });
            if (stopped) {
                await svc.close();
                return;
            }
            owned = svc;
            attached = false;
            lastWarn = '';
            return;
        }
        catch (err) {
            const code = err?.code;
            if (code === 'EADDRINUSE' && await isHealthyContinuity(port, cfg.fetchImpl)) {
                attached = true;
                lastWarn = '';
                return;
            }
            attached = false;
            const msg = err instanceof Error ? err.message : String(err);
            if (msg !== lastWarn) {
                lastWarn = msg;
                console.error('[continuity] probe service could not start:', msg);
            }
        }
    };
    const ensure = () => {
        if (stopped || owned)
            return Promise.resolve();
        inflight ??= attemptBind().finally(() => { inflight = undefined; });
        return inflight;
    };
    // When Magpie restarts the plugin host after saving options, the exiting host may still
    // hold the port briefly. Retry quickly before settling into background takeover polling.
    for (let i = 0; i <= initialRetries && !stopped && !owned; i++) {
        await ensure();
        if (owned || stopped || i === initialRetries)
            break;
        await new Promise(r => setTimeout(r, retryDelayMs));
    }
    const timer = setInterval(() => {
        if (stopped || owned)
            return;
        void ensure();
    }, pollMs);
    timer.unref();
    return {
        get port() { return owned?.port ?? port; },
        get role() { return owned ? 'owner' : attached ? 'attached' : 'idle'; },
        async close() {
            if (stopped)
                return;
            stopped = true;
            clearInterval(timer);
            await inflight;
            const cur = owned;
            owned = undefined;
            attached = false;
            await cur?.close();
        },
    };
}
let activeSupervisor;
let activePort;
// Magpie plugin host entry point (never imported by dist/middleware.js).
const plugin = {
    id: 'magpie-continuity',
    async server(_input, options) {
        const port = Number(options?.port ?? process.env.MAGPIE_CONTINUITY_PORT ?? DEFAULT_PORT);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
            console.error('[continuity] invalid service port');
            return {};
        }
        if (activeSupervisor && activePort !== port) {
            await activeSupervisor.close().catch(() => { });
            activeSupervisor = undefined;
            activePort = undefined;
        }
        if (!activeSupervisor) {
            activePort = port;
            activeSupervisor = await createServiceSupervisor({ port });
        }
        return {};
    },
};
export default plugin;
const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
    const port = Number(process.env.MAGPIE_CONTINUITY_PORT ?? DEFAULT_PORT);
    startService({ port }).then(svc => {
        console.log(`Continuity probe UI listening on http://127.0.0.1:${svc.port}/`);
    }).catch(err => {
        console.error(err instanceof Error ? err.message : err);
        process.exitCode = 1;
    });
}
