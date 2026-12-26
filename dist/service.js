import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDir, discoverTargets, discoverTargetsFromGateway, mergeFoldProviders, probeProviders, resolveApiKey, resolveGateway, } from './probe.js';
import { findPlugin, writePluginOptions } from './setup.js';
export const DEFAULT_PORT = 3486;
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
<title>${zh ? '长聊续航 · 上游轮数检测' : 'Continuity · Turn Limit Probe'}</title>
<style>
:root {
  color-scheme: light dark;
  --bg: var(--magpie-bg, Canvas);
  --fg: var(--magpie-fg, CanvasText);
  --muted: var(--magpie-muted, GrayText);
  --card: var(--magpie-pane, var(--magpie-card, color-mix(in srgb, Canvas 94%, CanvasText 6%)));
  --line: var(--magpie-line, color-mix(in srgb, CanvasText 15%, transparent));
  --accent: var(--magpie-accent, #2563eb);
  --accent-soft: var(--magpie-accent-soft, color-mix(in srgb, #2563eb 14%, transparent));
  --ok: #16a34a;
  --warn: #d97706;
  --bad: #dc2626;
}
* { box-sizing: border-box; }
html { background: var(--bg); color: var(--fg); font: 13px/1.5 var(--magpie-font, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif); -webkit-font-smoothing: antialiased; }
html[data-magpie-wall], html[data-magpie-wall] > body { background: transparent; }
body { margin: 0; padding: 20px 24px 36px; max-width: 980px; }
h1 { font-size: 20px; font-weight: 600; margin: 0 0 6px; letter-spacing: -.01em; }
h2 { font-size: 14px; font-weight: 600; margin: 0 0 8px; }
p { margin: 0 0 10px; }
.muted { color: var(--muted); }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.spacer { flex: 1; }
button, input { font: inherit; color: inherit; }
button { background: var(--card); border: 1px solid var(--line); border-radius: 7px; padding: 5px 12px; cursor: pointer; }
button:hover:not(:disabled) { border-color: var(--muted); }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 500; }
button.primary:hover:not(:disabled) { filter: brightness(1.06); }
button:disabled { opacity: .5; cursor: not-allowed; }
input[type="number"] { background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 4px 8px; width: 76px; }
table { width: 100%; border-collapse: collapse; margin-top: 8px; }
th, td { text-align: left; padding: 8px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: 12px; font-weight: 500; color: var(--muted); white-space: nowrap; }
code { font-family: var(--magpie-code, ui-monospace, Menlo, monospace); font-size: 12px; }
.badge { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; white-space: nowrap; }
.b-capped, .b-truncated { background: color-mix(in srgb, var(--bad) 15%, transparent); color: var(--bad); }
.b-uncapped { background: color-mix(in srgb, var(--ok) 15%, transparent); color: var(--ok); }
.b-auth_error, .b-unavailable { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
.b-idle { background: color-mix(in srgb, var(--muted) 14%, transparent); color: var(--muted); }
.reason { display: block; font-size: 11.5px; color: var(--muted); margin-top: 3px; max-width: 340px; overflow-wrap: anywhere; }
.banner { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--accent-soft); margin-bottom: 14px; }
.banner.warn { background: color-mix(in srgb, var(--warn) 12%, transparent); border-color: color-mix(in srgb, var(--warn) 35%, transparent); }
.status { font-size: 12.5px; color: var(--muted); min-height: 18px; }
.pill { display: inline-block; font-size: 11px; padding: 0 5px; border-radius: 4px; border: 1px solid var(--line); color: var(--muted); margin-left: 4px; }
.footer-preview { font-size: 12px; color: var(--muted); margin-top: 8px; overflow-wrap: anywhere; }
</style>
</head>
<body>
<header style="margin-bottom:14px">
  <h1 id="h-title"></h1>
  <p id="h-sub" class="muted"></p>
</header>

<div id="scope-banner" class="banner"></div>

<section class="card">
  <div class="row">
    <label for="turns-input" id="lbl-turns"></label>
    <input id="turns-input" type="number" min="20" max="500" value="105">
    <button id="btn-probe" class="primary" type="button"></button>
    <button id="btn-refresh" type="button"></button>
    <span class="spacer"></span>
    <span id="status" class="status" role="status" aria-live="polite"></span>
  </div>
  <p id="probe-note" class="muted" style="font-size:12px;margin:8px 0 0"></p>
</section>

<section class="card">
  <div class="row" style="margin-bottom:6px">
    <h2 id="h-table" style="margin:0"></h2>
    <span class="spacer"></span>
    <button id="btn-apply" class="primary" type="button" disabled></button>
    <button id="btn-reset-all" type="button" disabled></button>
  </div>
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
  <div id="preview" class="footer-preview"></div>
</section>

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
    if (typeof t.dark === 'boolean') root.dataset.theme = t.dark ? 'dark' : 'light';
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

  const I18N = {
    zh: {
      title: '长聊续航 · 上游轮数上限检测',
      sub: '实测各 GPT Responses 渠道是否卡 100 轮限制或静默截断历史，只把真正卡轮数的渠道加入 foldProviders，避免无限制渠道被误折叠降智。',
      turns: '测试轮数',
      probe: '检测所有上游',
      probing: '检测中…',
      refresh: '刷新列表',
      note: '说明：每个渠道仅发送 1 轮存活 + N 轮极短消息 + N 次极短工具调用（含首轮口令校验），单次消耗约 1.5k–5k 输入 token，不经过折叠中间件。',
      table: 'GPT Responses 渠道清单',
      apply: '应用勾选到 foldProviders',
      resetAll: '恢复全局折叠',
      thFold: '启用折叠',
      thProvider: '供应商',
      thModel: '探测模型',
      thLive: '1 轮对照',
      thMsg: '消息轮数',
      thTool: '工具调用',
      thVerdict: '判定与建议',
      scopeAll: '当前模式：未筛选（对全部 GPT 渠道折叠）。建议先点击「检测所有上游」，仅勾选真正卡轮数的渠道，让无限制渠道保持原生完整上下文。',
      scopeList: (list) => list.length
        ? '当前模式：仅对已勾选渠道折叠（' + list.length + ' 家：' + list.join('、') + '），其余 GPT 渠道保持完整上下文与高缓存命中。'
        : '当前模式：已启用筛选，当前 0 家需要折叠（全部 GPT 渠道保持原生完整上下文）。',
      scopeOff: '当前 foldHistory 已关闭（foldHistory = false），所有渠道均不折叠。',
      empty: '未发现已启用的 GPT Responses 渠道。',
      vIdle: '未检测',
      vCapped: '卡轮数 · 建议加入',
      vTruncated: '静默截断 · 建议加入',
      vUncapped: '不卡 · 无需加入',
      vAuth: '鉴权失败 · 保持原状',
      vUnavail: '暂不可用 · 保持原状',
      unlisted: '未列出',
      saved: '已保存 foldProviders 配置。',
      resetDone: '已清除 foldProviders，恢复为全局折叠模式。',
      probeDone: (n, c) => '检测完成：共 ' + n + ' 家，建议纳入折叠 ' + c + ' 家。核对勾选后点击「应用勾选到 foldProviders」。',
      preview: (list) => '待写入 foldProviders：' + JSON.stringify(list),
      errPrefix: '操作失败：',
    },
    en: {
      title: 'Continuity · Upstream Turn-Limit Probe',
      sub: 'Probe each GPT Responses provider for 100-turn hard limits or silent truncation so only capped providers are folded in foldProviders.',
      turns: 'Probe turns',
      probe: 'Probe all providers',
      probing: 'Probing…',
      refresh: 'Refresh',
      note: 'Each provider receives 1 liveness turn + N short message turns + N short tool calls with turn-1 canary recall (~1.5k–5k input tokens total, bypassing folding).',
      table: 'GPT Responses Providers',
      apply: 'Apply checked to foldProviders',
      resetAll: 'Reset to fold all',
      thFold: 'Fold',
      thProvider: 'Provider',
      thModel: 'Probe model',
      thLive: '1-turn',
      thMsg: 'Messages',
      thTool: 'Tool calls',
      thVerdict: 'Verdict',
      scopeAll: 'Current mode: folding ALL GPT providers (unfiltered). Run a probe and apply only capped providers to preserve full context & cache on uncapped routes.',
      scopeList: (list) => list.length
        ? 'Current mode: folding ONLY selected providers (' + list.length + ': ' + list.join(', ') + '). All other GPT providers keep full native context.'
        : 'Current mode: selective list active with 0 providers (all GPT routes keep full native context).',
      scopeOff: 'foldHistory is currently disabled (foldHistory = false).',
      empty: 'No enabled GPT Responses providers found.',
      vIdle: 'Not probed',
      vCapped: 'Capped · Add',
      vTruncated: 'Truncated · Add',
      vUncapped: 'Uncapped · Skip',
      vAuth: 'Auth error · Keep',
      vUnavail: 'Unavailable · Keep',
      unlisted: 'unlisted',
      saved: 'Saved foldProviders to plugin options.',
      resetDone: 'Cleared foldProviders (reverted to fold-all mode).',
      probeDone: (n, c) => 'Probed ' + n + ' provider(s); ' + c + ' recommended for folding. Review checkboxes and click Apply.',
      preview: (list) => 'Selected foldProviders: ' + JSON.stringify(list),
      errPrefix: 'Error: ',
    },
  };

  let lang = document.documentElement.lang.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  const T = () => I18N[lang] || I18N.en;
  function setLang(l) {
    lang = String(l || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    renderStatic();
    renderTable();
    renderBanner();
  }

  let state = {targets: [], options: {}, results: {}};
  let checked = new Set();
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

  function renderStatic() {
    const t = T();
    document.title = t.title;
    document.getElementById('h-title').textContent = t.title;
    document.getElementById('h-sub').textContent = t.sub;
    document.getElementById('lbl-turns').textContent = t.turns;
    document.getElementById('btn-probe').textContent = busy ? t.probing : t.probe;
    document.getElementById('btn-refresh').textContent = t.refresh;
    document.getElementById('probe-note').textContent = t.note;
    document.getElementById('h-table').textContent = t.table;
    document.getElementById('btn-apply').textContent = t.apply;
    document.getElementById('btn-reset-all').textContent = t.resetAll;
    document.getElementById('th-fold').textContent = t.thFold;
    document.getElementById('th-provider').textContent = t.thProvider;
    document.getElementById('th-model').textContent = t.thModel;
    document.getElementById('th-live').textContent = t.thLive;
    document.getElementById('th-msg').textContent = t.thMsg;
    document.getElementById('th-tool').textContent = t.thTool;
    document.getElementById('th-verdict').textContent = t.thVerdict;
  }

  function renderBanner() {
    const t = T();
    const el = document.getElementById('scope-banner');
    const opts = state.options || {};
    if (opts.foldHistory === false) {
      el.className = 'banner';
      el.textContent = t.scopeOff;
    } else if (Array.isArray(opts.foldProviders)) {
      el.className = 'banner';
      el.textContent = t.scopeList(opts.foldProviders);
    } else {
      el.className = 'banner warn';
      el.textContent = t.scopeAll;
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

  function updatePreview() {
    const list = [...checked].sort();
    document.getElementById('preview').textContent = T().preview(list);
    document.getElementById('btn-apply').disabled = busy || !state.targets.length;
    document.getElementById('btn-reset-all').disabled = busy || !Array.isArray(state.options?.foldProviders);
  }

  function renderTable() {
    const t = T();
    const tbody = document.getElementById('tbody');
    tbody.replaceChildren();
    if (!state.targets.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7;
      td.className = 'muted';
      td.textContent = t.empty;
      tr.append(td);
      tbody.append(tr);
      updatePreview();
      return;
    }
    for (const target of state.targets) {
      const r = state.results[target.providerId];
      const tr = document.createElement('tr');

      const tdCb = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = checked.has(target.providerId);
      cb.disabled = busy;
      cb.addEventListener('change', () => {
        if (cb.checked) checked.add(target.providerId);
        else checked.delete(target.providerId);
        updatePreview();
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

      const tdModel = document.createElement('td');
      const code = document.createElement('code');
      code.textContent = target.model;
      tdModel.append(code);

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

      tr.append(tdCb, tdProv, tdModel, tdLive, tdMsg, tdTool, tdVerdict);
      tbody.append(tr);
    }
    updatePreview();
  }

  function setStatus(msg) {
    document.getElementById('status').textContent = msg || '';
  }

  function setBusy(v) {
    busy = v;
    document.getElementById('btn-probe').disabled = v || !state.targets.length;
    document.getElementById('btn-refresh').disabled = v;
    renderStatic();
    renderTable();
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
      state.options = opts;
      checked = new Set(Array.isArray(opts.foldProviders) ? opts.foldProviders : []);
      renderBanner();
      renderTable();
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
      const data = await api('api/probe', 'POST', {turns});
      state.results = {};
      for (const r of data.results || []) state.results[r.providerId] = r;
      checked = new Set(data.recommendedFoldProviders || []);
      renderTable();
      setStatus(T().probeDone((data.results || []).length, checked.size));
    } catch (e) {
      setStatus(T().errPrefix + (e?.message || e));
    } finally {
      setBusy(false);
    }
  }

  async function saveFoldProviders(nextList) {
    setBusy(true);
    try {
      const nextOpts = {...(state.options || {})};
      if (nextList === null) delete nextOpts.foldProviders;
      else nextOpts.foldProviders = nextList;
      let savedViaBridge = false;
      if (bridgeConnected) {
        try {
          const saved = await rpc('options.set', {options: nextOpts});
          state.options = (saved && typeof saved === 'object') ? saved : nextOpts;
          savedViaBridge = true;
        } catch {}
      }
      if (!savedViaBridge) {
        const res = await api('api/apply', 'POST', {foldProviders: nextList});
        state.options = res.options || nextOpts;
      }
      checked = new Set(Array.isArray(state.options.foldProviders) ? state.options.foldProviders : []);
      renderBanner();
      renderTable();
      setStatus(nextList === null ? T().resetDone : T().saved);
    } catch (e) {
      setStatus(T().errPrefix + (e?.message || e));
    } finally {
      setBusy(false);
    }
  }

  document.getElementById('btn-probe').addEventListener('click', runProbe);
  document.getElementById('btn-refresh').addEventListener('click', loadState);
  document.getElementById('btn-apply').addEventListener('click', () => saveFoldProviders([...checked].sort()));
  document.getElementById('btn-reset-all').addEventListener('click', () => saveFoldProviders(null));

  renderStatic();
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
    let lastResults = [];
    const readCurrentOptions = () => {
        try {
            return { ...(findPlugin(dir).options || {}) };
        }
        catch {
            return {};
        }
    };
    const getTargets = async (gateway, apiKey) => {
        const local = discoverTargets(dir);
        if (local.length)
            return local;
        return discoverTargetsFromGateway(gateway, apiKey, cfg.fetchImpl);
    };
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
                sendJson(res, 200, {
                    gateway,
                    targets,
                    options: readCurrentOptions(),
                    lastResults,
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
                const results = await probeProviders(targets, {
                    gateway,
                    apiKey,
                    turns,
                    fetchImpl: cfg.fetchImpl,
                });
                lastResults = results;
                const existing = readCurrentOptions().foldProviders;
                const recommendedFoldProviders = mergeFoldProviders(existing, results);
                sendJson(res, 200, { turns, results, recommendedFoldProviders }, cors);
                return;
            }
            if (url.pathname === '/api/apply' && method === 'POST') {
                const raw = await readBody(req);
                const body = raw ? JSON.parse(raw) : {};
                const current = readCurrentOptions();
                const next = { ...current };
                if (body.foldProviders === null) {
                    delete next.foldProviders;
                }
                else if (Array.isArray(body.foldProviders) && body.foldProviders.every(x => typeof x === 'string')) {
                    next.foldProviders = [...new Set(body.foldProviders.filter(Boolean))].sort();
                }
                else {
                    sendJson(res, 400, { error: 'Invalid foldProviders list' }, cors);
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
let active;
// Magpie plugin host entry point (never imported by dist/middleware.js).
const plugin = {
    id: 'magpie-continuity',
    async server(_input, options) {
        const port = Number(options?.port ?? process.env.MAGPIE_CONTINUITY_PORT ?? DEFAULT_PORT);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
            console.error('[continuity] invalid service port');
            return {};
        }
        if (!active) {
            active = startService({ port }).catch(async (err) => {
                // Another host instance may already own the same service port.
                try {
                    const r = await fetch(`http://127.0.0.1:${port}/_continuity/health`, { signal: AbortSignal.timeout(1000) });
                    if (r.ok) {
                        const j = (await r.json());
                        if (j.app === 'magpie-continuity')
                            return { port, token: '', close: async () => { } };
                    }
                }
                catch {
                    // ignore
                }
                active = undefined;
                console.error('[continuity] probe service could not start:', err instanceof Error ? err.message : err);
                throw err;
            });
        }
        await active.catch(() => { });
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
