import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isGPT } from './model.js';
const DEFAULT_GATEWAY = 'http://127.0.0.1:3425';
const DEFAULT_TURNS = 105;
const DEFAULT_TIMEOUT_MS = 45000;
const DEFAULT_COMPACT_TIMEOUT_MS = 22000;
const DEFAULT_CONCURRENCY = 4;
const TURN_LIMIT_PATTERNS = [
    /session_turn_limit_exceeded/i,
    /\bturn[_\s-]?limit\b/i,
    /\bmodel\s+turns?\b/i,
    /\bmax(?:imum)?\s+\d*\s*turns?\b/i,
    /\bexceed(?:ed|s)?\s+(?:the\s+)?(?:\d+\s+)?turns?\b/i,
    /\btoo\s+many\s+(?:messages|turns)\b/i,
    /\bmax(?:imum)?\s+\d*\s*messages\b/i,
    /\bmessage[_\s-]?limit\b/i,
    /轮(?:数)?上限/,
    /已回复\s*\d+\s*轮/,
    /已达(?:到)?\s*\d+\s*轮/,
    /超过\s*\d*\s*轮/,
];
const PING_TOOLS = [{
        type: 'function',
        name: 'ping',
        description: 'ping counter',
        parameters: {
            type: 'object',
            properties: { n: { type: 'integer' } },
            required: ['n'],
        },
    }];
export function configDir() {
    if (process.env.MAGPIE_CONFIG_DIR)
        return process.env.MAGPIE_CONFIG_DIR;
    return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie');
}
function normalizeGateway(addr) {
    const trimmed = addr.trim().replace(/\/+$/, '');
    if (!trimmed)
        return DEFAULT_GATEWAY;
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}
export function resolveGateway(dir = configDir(), explicit) {
    if (explicit?.trim())
        return normalizeGateway(explicit);
    if (process.env.MAGPIE_CONTINUITY_GATEWAY?.trim())
        return normalizeGateway(process.env.MAGPIE_CONTINUITY_GATEWAY);
    if (process.env.MAGPIE_ADDR?.trim())
        return normalizeGateway(process.env.MAGPIE_ADDR);
    try {
        const file = join(dir, 'gateway.json');
        if (existsSync(file)) {
            const parsed = JSON.parse(readFileSync(file, 'utf8'));
            if (typeof parsed.addr === 'string' && parsed.addr.trim())
                return normalizeGateway(parsed.addr);
        }
    }
    catch {
        // Fall back to default loopback gateway.
    }
    return DEFAULT_GATEWAY;
}
export function resolveApiKey(explicit) {
    const raw = explicit || process.env.MAGPIE_CONTINUITY_API_KEY || process.env.MAGPIE_API_KEY;
    const trimmed = raw?.trim();
    return trimmed || undefined;
}
function gptRank(model) {
    const base = model.slice(model.lastIndexOf('/') + 1).toLowerCase();
    const ver = base.match(/gpt[-_.]?(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
    const major = ver?.[1] ? Number(ver[1]) : 0;
    const minor = ver?.[2] ? Number(ver[2]) : 0;
    const patch = ver?.[3] ? Number(ver[3]) : 0;
    const has = (re) => re.test(base);
    const omniGen = has(/gpt[-_.]?4o(?:$|[-_.])/) ? 1 : 0;
    const fullDate = base.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
    const date = fullDate ? Number(`${fullDate[1]}${fullDate[2]}${fullDate[3]}`) : 0;
    const unpinned = date === 0 ? 1 : 0;
    const isMini = has(/(?:^|[-_.])(?:mini|spark|lite|flash|fast|instant|luna|small)(?:$|[-_.])/);
    const isCodex = has(/(?:^|[-_.])(?:sol|codex)(?:$|[-_.])/);
    const tier = has(/(?:^|[-_.])(?:nano|micro)(?:$|[-_.])/) ? 0 :
        isMini ? (isCodex ? 2 : 1) :
            has(/(?:^|[-_.])(?:astra|ultra|max)(?:$|[-_.])/) ? 7 :
                has(/(?:^|[-_.])(?:terra|pro)(?:$|[-_.])/) ? 6 :
                    isCodex ? 5 :
                        has(/(?:^|[-_.])(?:omni|turbo)(?:$|[-_.])/) || omniGen ? 4 :
                            3;
    const canonical = /(?:cc-format|reversed|preview|alpha|beta|test|legacy|compat)/.test(base) ? 0 : 1;
    return [major, minor, omniGen, patch, tier, canonical, unpinned, date];
}
function compareRankDesc(a, b) {
    const ra = gptRank(a);
    const rb = gptRank(b);
    for (let i = 0; i < ra.length; i++) {
        const diff = (rb[i] ?? 0) - (ra[i] ?? 0);
        if (diff !== 0)
            return diff;
    }
    return a.length - b.length || a.localeCompare(b);
}
export function sortGPTModelsDesc(models) {
    const unique = [...new Set(models.filter(m => typeof m === 'string' && isGPT(m)))];
    return unique.sort(compareRankDesc);
}
export function pickBestGPTModel(models) {
    return sortGPTModelsDesc(models)[0];
}
export function eligibleProviders(dir = configDir()) {
    const provFile = join(dir, 'providers.json');
    if (!existsSync(provFile))
        return [];
    const list = JSON.parse(readFileSync(provFile, 'utf8')).providers || [];
    const settingsFile = join(dir, 'settings.json');
    const routes = existsSync(settingsFile)
        ? JSON.parse(readFileSync(settingsFile, 'utf8')).modelAPIs
        : undefined;
    return list.filter(p => !p.off &&
        Boolean(p.responses) &&
        Array.isArray(p.models) &&
        p.models.some(m => {
            if (typeof m !== 'string' || !isGPT(m))
                return false;
            const route = routes?.[`${p.id}/${m}`] || 'auto';
            if (route === 'responses')
                return true;
            return route === 'auto' && (!p.baseAPI || p.baseAPI === 'responses');
        }));
}
export function discoverTargets(dir = configDir()) {
    const settingsFile = join(dir, 'settings.json');
    const routes = existsSync(settingsFile)
        ? JSON.parse(readFileSync(settingsFile, 'utf8')).modelAPIs
        : undefined;
    const out = [];
    for (const p of eligibleProviders(dir)) {
        const rawModels = (p.models || []).filter(m => {
            if (typeof m !== 'string' || !isGPT(m))
                return false;
            const route = routes?.[`${p.id}/${m}`] || 'auto';
            if (route === 'responses')
                return true;
            return route === 'auto' && (!p.baseAPI || p.baseAPI === 'responses');
        });
        const models = sortGPTModelsDesc(rawModels);
        const model = models[0];
        if (!model)
            continue;
        out.push({
            providerId: p.id,
            providerName: p.name?.trim() || p.id,
            model,
            fullModel: `${p.id}/${model}`,
            unlisted: Boolean(p.unlisted),
            nativeCompaction: Boolean(p.nativeCompaction),
            models,
        });
    }
    return out;
}
export async function discoverTargetsFromGateway(gateway, apiKey, fetchImpl = fetch) {
    const headers = {};
    if (apiKey)
        headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetchImpl(`${normalizeGateway(gateway)}/v1/models`, { headers });
    if (!res.ok)
        throw Error(`Failed to fetch /v1/models (HTTP ${res.status}).`);
    const data = (await res.json());
    const byProvider = new Map();
    for (const row of data.data || []) {
        const id = row?.id;
        if (typeof id !== 'string')
            continue;
        const slash = id.indexOf('/');
        if (slash <= 0)
            continue;
        const providerId = id.slice(0, slash);
        if (providerId === 'auto' || providerId === 'group')
            continue;
        const model = id.slice(slash + 1);
        if (!isGPT(model))
            continue;
        const arr = byProvider.get(providerId) || [];
        if (!arr.includes(model))
            arr.push(model);
        byProvider.set(providerId, arr);
    }
    const targets = [];
    for (const [providerId, rawModels] of byProvider) {
        const models = sortGPTModelsDesc(rawModels);
        const model = models[0];
        if (!model)
            continue;
        targets.push({
            providerId,
            providerName: providerId,
            model,
            fullModel: `${providerId}/${model}`,
            unlisted: false,
            nativeCompaction: false,
            models,
        });
    }
    return targets.sort((a, b) => a.providerId.localeCompare(b.providerId));
}
export async function discoverAllTargets(dir = configDir(), gateway, apiKey, fetchImpl = fetch) {
    const local = discoverTargets(dir);
    const byId = new Map();
    for (const t of local)
        byId.set(t.providerId, { ...t, models: [...t.models] });
    const provMap = new Map();
    const provFile = join(dir, 'providers.json');
    if (existsSync(provFile)) {
        try {
            const list = JSON.parse(readFileSync(provFile, 'utf8')).providers || [];
            for (const p of list) {
                if (typeof p.id === 'string' && p.id)
                    provMap.set(p.id, p);
            }
        }
        catch {
            // ignore malformed providers.json
        }
    }
    let routes;
    const settingsFile = join(dir, 'settings.json');
    if (existsSync(settingsFile)) {
        try {
            routes = JSON.parse(readFileSync(settingsFile, 'utf8')).modelAPIs;
        }
        catch {
            // ignore malformed settings.json
        }
    }
    const allowRoute = (providerId, model, prov) => {
        const route = routes?.[`${providerId}/${model}`] || 'auto';
        if (route === 'responses')
            return true;
        if (route !== 'auto')
            return false;
        return !prov?.baseAPI || prov.baseAPI === 'responses';
    };
    const gw = resolveGateway(dir, gateway);
    try {
        const live = await discoverTargetsFromGateway(gw, apiKey, fetchImpl);
        for (const item of live) {
            const prov = provMap.get(item.providerId);
            if (prov?.off)
                continue;
            const filtered = item.models.filter(m => allowRoute(item.providerId, m, prov));
            if (!filtered.length)
                continue;
            const existing = byId.get(item.providerId);
            if (existing) {
                const merged = sortGPTModelsDesc([...existing.models, ...filtered]);
                if (merged[0]) {
                    existing.models = merged;
                    existing.model = merged[0];
                    existing.fullModel = `${existing.providerId}/${merged[0]}`;
                }
            }
            else {
                const models = sortGPTModelsDesc(filtered);
                const model = models[0];
                if (!model)
                    continue;
                byId.set(item.providerId, {
                    providerId: item.providerId,
                    providerName: prov?.name?.trim() || item.providerName,
                    model,
                    fullModel: `${item.providerId}/${model}`,
                    unlisted: Boolean(prov?.unlisted),
                    nativeCompaction: Boolean(prov?.nativeCompaction),
                    models,
                });
            }
        }
    }
    catch {
        // Gateway may be unreachable in offline unit tests; local targets still apply.
    }
    return [...byId.values()];
}
export function listAllKnownProviderIds(dir = configDir()) {
    const provFile = join(dir, 'providers.json');
    if (!existsSync(provFile))
        return [];
    try {
        const list = JSON.parse(readFileSync(provFile, 'utf8')).providers || [];
        return list.filter(p => !p.off && typeof p.id === 'string' && p.id).map(p => p.id).sort();
    }
    catch {
        return [];
    }
}
export function isTurnLimitError(status, text) {
    if (!text)
        return false;
    if (status >= 200 && status < 300 && !/error|limit|上限|轮/i.test(text))
        return false;
    return TURN_LIMIT_PATTERNS.some(re => re.test(text));
}
function sanitizeError(text) {
    return text
        .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, '<redacted>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 280);
}
function makeCanary(prefix) {
    const hex = randomBytes(2).toString('hex').toUpperCase();
    return `${prefix}-${hex}`;
}
export function buildMessageProbe(turns, canary) {
    const count = Math.max(2, Math.floor(turns));
    const input = [
        { role: 'user', content: `Remember this exact codeword: ${canary}. Reply OK.` },
        { role: 'assistant', content: 'OK' },
    ];
    for (let i = 2; i <= count; i++) {
        input.push({ role: 'user', content: `t${i}` });
        input.push({ role: 'assistant', content: `a${i}` });
    }
    input.push({
        role: 'user',
        content: 'What was the exact codeword from the very first user message? Reply with ONLY the codeword.',
    });
    return input;
}
export function buildToolProbe(turns, canary) {
    const count = Math.max(1, Math.floor(turns));
    const input = [
        { role: 'user', content: `Secret codeword is ${canary}. Follow the ping trace and wait for my question.` },
    ];
    for (let i = 1; i <= count; i++) {
        const call_id = `call_probe_${i}`;
        input.push({ type: 'function_call', call_id, name: 'ping', arguments: JSON.stringify({ n: i }) });
        input.push({ type: 'function_call_output', call_id, output: `ok:${i}` });
    }
    input.push({
        role: 'user',
        content: 'What was the exact secret codeword in the very first user message? Reply with ONLY the codeword.',
    });
    return input;
}
export function buildCompactProbe(canary) {
    return [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Remember this exact vault token: ${canary}. Reply OK.` }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Step 2: summarize that we are preparing a handoff. Reply STEP2.' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'STEP2' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Step 3: confirm ready for compaction. Reply READY.' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'READY' }] },
    ];
}
function extractOutputText(resp) {
    if (!resp)
        return '';
    if (typeof resp.output_text === 'string' && resp.output_text)
        return resp.output_text;
    const output = resp.output;
    if (!Array.isArray(output))
        return '';
    let text = '';
    for (const item of output) {
        if (!item || typeof item !== 'object')
            continue;
        const content = item.content;
        if (!Array.isArray(content))
            continue;
        for (const part of content) {
            if (part && typeof part === 'object' && typeof part.text === 'string') {
                text += part.text;
            }
        }
    }
    return text;
}
function extractErrorMessage(obj) {
    if (!obj || typeof obj !== 'object')
        return '';
    const rec = obj;
    if (rec.error && typeof rec.error === 'object') {
        const e = rec.error;
        const parts = [e.code, e.message, e.type].filter(x => typeof x === 'string' && x);
        if (parts.length)
            return parts.join(': ');
    }
    if (rec.response && typeof rec.response === 'object') {
        const inner = extractErrorMessage(rec.response);
        if (inner)
            return inner;
    }
    if (typeof rec.message === 'string')
        return rec.message;
    return JSON.stringify(obj);
}
async function sendResponses(gateway, model, input, opts) {
    const sid = opts.sessionId || `continuity-probe-${randomBytes(8).toString('hex')}`;
    const body = {
        model,
        input,
        max_output_tokens: 256,
        stream: true,
        store: false,
        reasoning: { effort: 'low' },
    };
    if (opts.instructions)
        body.instructions = opts.instructions;
    if (opts.tools)
        body.tools = opts.tools;
    const headers = {
        'Content-Type': 'application/json',
        'User-Agent': 'magpie-continuity-probe/1.0',
        'X-Session-Id': sid,
        session_id: sid,
    };
    if (opts.apiKey)
        headers.Authorization = `Bearer ${opts.apiKey}`;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(opts.signal?.reason);
    if (opts.signal) {
        if (opts.signal.aborted)
            ctrl.abort(opts.signal.reason);
        else
            opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => ctrl.abort(new Error('Request timed out')), opts.timeoutMs);
    const started = Date.now();
    try {
        const res = await opts.fetchImpl(`${normalizeGateway(gateway)}/v1/responses`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: ctrl.signal,
        });
        const status = res.status;
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (!res.ok) {
            const raw = await res.text();
            let msg = raw;
            try {
                msg = extractErrorMessage(JSON.parse(raw)) || raw;
            }
            catch {
                // Keep raw body snippet.
            }
            const clean = sanitizeError(msg || `HTTP ${status}`);
            return { ok: false, status, ms: Date.now() - started, error: clean, turnLimitError: isTurnLimitError(status, clean) };
        }
        if (contentType.includes('application/json')) {
            const json = (await res.json());
            if (json.error || json.status === 'failed') {
                const clean = sanitizeError(extractErrorMessage(json));
                return { ok: false, status, ms: Date.now() - started, error: clean, turnLimitError: isTurnLimitError(status, clean) };
            }
            const text = extractOutputText(json).trim();
            const usage = json.usage;
            const recalled = opts.canary ? text.toUpperCase().includes(opts.canary.toUpperCase()) : undefined;
            return {
                ok: true,
                status,
                ms: Date.now() - started,
                text: text.slice(0, 120),
                recalled,
                inputTokens: typeof usage?.input_tokens === 'number' ? usage.input_tokens : undefined,
            };
        }
        if (!res.body) {
            return { ok: false, status, ms: Date.now() - started, error: 'Empty response body' };
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let text = '';
        let completed;
        let streamErr = '';
        while (true) {
            const { value, done } = await reader.read();
            if (done)
                break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() || '';
            for (const line of lines) {
                if (!line.startsWith('data:'))
                    continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === '[DONE]')
                    continue;
                let ev;
                try {
                    ev = JSON.parse(payload);
                }
                catch {
                    continue;
                }
                const type = ev.type;
                if (type === 'response.output_text.delta' && typeof ev.delta === 'string') {
                    text += ev.delta;
                }
                else if (type === 'response.completed' || type === 'response.incomplete') {
                    if (ev.response && typeof ev.response === 'object') {
                        completed = ev.response;
                    }
                }
                else if (type === 'error' || type === 'response.failed') {
                    streamErr = extractErrorMessage(ev);
                }
            }
        }
        if (streamErr) {
            const clean = sanitizeError(streamErr);
            return { ok: false, status, ms: Date.now() - started, error: clean, turnLimitError: isTurnLimitError(status, clean) };
        }
        if (!text && completed)
            text = extractOutputText(completed);
        const trimmed = text.trim();
        if (!completed && !trimmed) {
            return { ok: false, status, ms: Date.now() - started, error: 'Stream ended without completion' };
        }
        const usage = completed?.usage;
        const recalled = opts.canary ? trimmed.toUpperCase().includes(opts.canary.toUpperCase()) : undefined;
        return {
            ok: true,
            status,
            ms: Date.now() - started,
            text: trimmed.slice(0, 120),
            recalled,
            inputTokens: typeof usage?.input_tokens === 'number' ? usage.input_tokens : undefined,
        };
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, status: 0, ms: Date.now() - started, error: sanitizeError(msg) };
    }
    finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
    }
}
export async function probeNativeCompaction(target, options = {}) {
    const gateway = resolveGateway(undefined, options.gateway);
    const apiKey = resolveApiKey(options.apiKey);
    const timeoutMs = Number.isInteger(options.compactTimeoutMs) && options.compactTimeoutMs >= 1000
        ? options.compactTimeoutMs
        : Math.min(Number.isInteger(options.timeoutMs) && options.timeoutMs >= 1000
            ? options.timeoutMs
            : DEFAULT_TIMEOUT_MS, DEFAULT_COMPACT_TIMEOUT_MS);
    const fetchImpl = options.fetchImpl || fetch;
    const canary = makeCanary('CMP');
    const sid = `continuity-compact-${randomBytes(8).toString('hex')}`;
    const instructions = 'You are a helpful coding assistant.';
    const headers = {
        'Content-Type': 'application/json',
        'User-Agent': 'magpie-continuity-probe/1.0',
        'X-Session-Id': sid,
        session_id: sid,
    };
    if (apiKey)
        headers.Authorization = `Bearer ${apiKey}`;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(options.signal?.reason);
    if (options.signal) {
        if (options.signal.aborted)
            ctrl.abort(options.signal.reason);
        else
            options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => ctrl.abort(new Error('Compact probe timed out')), timeoutMs);
    const started = Date.now();
    let compactStatus = 0;
    let compactMs = 0;
    let compactionItems = [];
    try {
        const res = await fetchImpl(`${normalizeGateway(gateway)}/v1/responses/compact`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model: target.fullModel,
                instructions,
                input: buildCompactProbe(canary),
            }),
            signal: ctrl.signal,
        });
        compactStatus = res.status;
        const raw = await res.text();
        compactMs = Date.now() - started;
        if (!res.ok) {
            let msg = raw;
            try {
                msg = extractErrorMessage(JSON.parse(raw)) || raw;
            }
            catch {
                // Keep raw body snippet.
            }
            const clean = sanitizeError(msg || `HTTP ${compactStatus}`);
            const transient = compactStatus === 401 || compactStatus === 408 || compactStatus === 429 || compactStatus === 503 || compactStatus === 504;
            return {
                verdict: transient ? 'unknown' : 'unsupported',
                supported: false,
                status: compactStatus,
                ms: compactMs,
                reason: clean,
            };
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            return {
                verdict: 'unsupported',
                supported: false,
                status: compactStatus,
                ms: compactMs,
                reason: 'HTTP 200 but response was not valid JSON',
            };
        }
        if (parsed.error) {
            return {
                verdict: 'unsupported',
                supported: false,
                status: compactStatus,
                ms: compactMs,
                reason: sanitizeError(extractErrorMessage(parsed)),
            };
        }
        const output = Array.isArray(parsed.output) ? parsed.output : [];
        compactionItems = output.filter((item) => Boolean(item) &&
            typeof item === 'object' &&
            item.type === 'compaction' &&
            typeof item.encrypted_content === 'string' &&
            (item.encrypted_content).trim().length > 0);
        if (!compactionItems.length) {
            return {
                verdict: 'unsupported',
                supported: false,
                status: compactStatus,
                ms: compactMs,
                reason: 'HTTP 200 but output contained no compaction item with encrypted_content',
            };
        }
        const isMagpieSummary = compactionItems.every(it => String(it.encrypted_content || '').trim().startsWith('magpie1:'));
        if (isMagpieSummary) {
            return {
                verdict: 'magpie_summary',
                supported: false,
                status: compactStatus,
                ms: compactMs,
                reason: 'Returned Magpie text summary (magpie1:), not cloud native sealed compaction',
            };
        }
    }
    catch (err) {
        compactMs = Date.now() - started;
        const msg = err instanceof Error ? err.message : String(err);
        return {
            verdict: 'unknown',
            supported: false,
            status: compactStatus,
            ms: compactMs,
            reason: sanitizeError(msg),
        };
    }
    finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
    }
    // Closed-loop verification: replay ONLY the sealed compaction item(s) without any plaintext
    // turn-1 history so recalling the canary proves the upstream genuinely decrypted encrypted_content.
    const replayInput = [
        ...compactionItems,
        {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'What was the exact vault token from the compacted conversation? Reply with ONLY the token.' }],
        },
    ];
    const replay = await sendResponses(gateway, target.fullModel, replayInput, {
        apiKey,
        timeoutMs: Number.isInteger(options.timeoutMs) && options.timeoutMs >= 1000
            ? options.timeoutMs
            : DEFAULT_TIMEOUT_MS,
        fetchImpl,
        signal: options.signal,
        canary,
        sessionId: sid,
        instructions,
    });
    if (!replay.ok) {
        return {
            verdict: 'replay_failed',
            supported: false,
            status: compactStatus,
            ms: compactMs,
            replayStatus: replay.status,
            replayMs: replay.ms,
            recalled: false,
            reason: `Compaction returned sealed item, but replay failed: ${replay.error || `HTTP ${replay.status}`}`,
        };
    }
    if (!replay.recalled) {
        return {
            verdict: 'replay_failed',
            supported: false,
            status: compactStatus,
            ms: compactMs,
            replayStatus: replay.status,
            replayMs: replay.ms,
            recalled: false,
            reason: `Compaction returned sealed item, but replay failed to recall vault token (got: ${replay.text || 'empty'})`,
        };
    }
    return {
        verdict: 'supported',
        supported: true,
        status: compactStatus,
        ms: compactMs,
        replayStatus: replay.status,
        replayMs: replay.ms,
        recalled: true,
        reason: `Verified /v1/responses/compact (${compactMs}ms) + sealed replay recall (${replay.ms}ms)`,
    };
}
export async function probeTarget(target, options = {}) {
    const gateway = resolveGateway(undefined, options.gateway);
    const apiKey = resolveApiKey(options.apiKey);
    const turns = Number.isInteger(options.turns) && options.turns >= 20 && options.turns <= 500
        ? options.turns
        : DEFAULT_TURNS;
    const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs >= 1000
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    const fetchImpl = options.fetchImpl || fetch;
    const shouldProbeCompaction = options.probeCompaction !== false;
    const canaryMsg = makeCanary('KILO');
    const canaryTool = makeCanary('ZULU');
    const reqBase = { apiKey, timeoutMs, fetchImpl, signal: options.signal };
    const [live, messages] = await Promise.all([
        sendResponses(gateway, target.fullModel, [{ role: 'user', content: 'Reply with ONLY: ALIVE' }], reqBase),
        sendResponses(gateway, target.fullModel, buildMessageProbe(turns, canaryMsg), { ...reqBase, canary: canaryMsg }),
    ]);
    const maybeProbeCompaction = async () => {
        if (!shouldProbeCompaction)
            return undefined;
        if (!live.ok) {
            return {
                verdict: 'unknown',
                supported: false,
                status: live.status,
                ms: 0,
                reason: 'Skipped because 1-turn liveness probe failed',
            };
        }
        return probeNativeCompaction(target, options);
    };
    const base = {
        providerId: target.providerId,
        providerName: target.providerName,
        fullModel: target.fullModel,
        turns,
        live,
        messages,
    };
    // Gateway pre-check may reject 100+ turns with HTTP 400 even while the upstream backend is 503.
    if (messages.turnLimitError) {
        const nativeCompaction = await maybeProbeCompaction();
        return { ...base, nativeCompaction, verdict: 'capped', recommendFold: true, reason: messages.error || `Rejected at ${turns} message turns` };
    }
    if (live.status === 401 || live.status === 403 || messages.status === 401 || messages.status === 403) {
        const nativeCompaction = await maybeProbeCompaction();
        return { ...base, nativeCompaction, verdict: 'auth_error', recommendFold: null, reason: live.error || messages.error || 'Authentication failed' };
    }
    if (!live.ok) {
        const nativeCompaction = await maybeProbeCompaction();
        return { ...base, nativeCompaction, verdict: 'unavailable', recommendFold: null, reason: live.error || '1-turn liveness probe failed' };
    }
    if (!messages.ok) {
        const nativeCompaction = await maybeProbeCompaction();
        if (messages.status === 400 || messages.status === 422) {
            return { ...base, nativeCompaction, verdict: 'capped', recommendFold: true, reason: messages.error || `HTTP ${messages.status} at ${turns} message turns` };
        }
        return { ...base, nativeCompaction, verdict: 'unavailable', recommendFold: null, reason: messages.error || `Unexpected failure at ${turns} message turns` };
    }
    if (!messages.recalled) {
        const nativeCompaction = await maybeProbeCompaction();
        return {
            ...base,
            nativeCompaction,
            verdict: 'truncated',
            recommendFold: true,
            reason: `Returned 200 at ${turns} message turns but failed to recall turn-1 codeword (got: ${messages.text || 'empty'})`,
        };
    }
    const tools = await sendResponses(gateway, target.fullModel, buildToolProbe(turns, canaryTool), {
        ...reqBase,
        tools: PING_TOOLS,
        canary: canaryTool,
    });
    const nativeCompaction = await maybeProbeCompaction();
    if (tools.turnLimitError || (!tools.ok && (tools.status === 400 || tools.status === 422))) {
        return { ...base, tools, nativeCompaction, verdict: 'capped', recommendFold: true, reason: tools.error || `Rejected at ${turns} tool calls` };
    }
    if (!tools.ok) {
        return { ...base, tools, nativeCompaction, verdict: 'unavailable', recommendFold: null, reason: tools.error || `Unexpected failure at ${turns} tool calls` };
    }
    if (!tools.recalled) {
        return {
            ...base,
            tools,
            nativeCompaction,
            verdict: 'truncated',
            recommendFold: true,
            reason: `Returned 200 at ${turns} tool calls but failed to recall turn-1 codeword (got: ${tools.text || 'empty'})`,
        };
    }
    return {
        ...base,
        tools,
        nativeCompaction,
        verdict: 'uncapped',
        recommendFold: false,
        reason: `Passed ${turns} message turns and ${turns} tool calls with turn-1 recall intact`,
    };
}
export async function probeProviders(targets, options = {}) {
    if (!targets.length)
        return [];
    const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, targets.length));
    const results = new Array(targets.length);
    let next = 0;
    const worker = async () => {
        while (next < targets.length) {
            const index = next++;
            const target = targets[index];
            if (!target)
                continue;
            results[index] = await probeTarget(target, options);
        }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return results;
}
export function mergeFoldProviders(existing, results) {
    const next = new Set(Array.isArray(existing) ? existing.filter(x => typeof x === 'string' && x) : []);
    for (const r of results) {
        if (r.recommendFold === true)
            next.add(r.providerId);
        else if (r.recommendFold === false)
            next.delete(r.providerId);
    }
    return [...next].sort();
}
