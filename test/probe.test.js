import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Script} from 'node:vm'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
const execFileAsync = promisify(execFile)
import {
  buildCompactProbe,
  buildMessageProbe,
  buildToolProbe,
  discoverAllTargets,
  discoverTargets,
  isTurnLimitError,
  mergeFoldProviders,
  pickBestGPTModel,
  probeNativeCompaction,
  probeTarget,
  sortGPTModelsDesc,
} from '../dist/probe.js'
import {createServiceSupervisor, startService} from '../dist/service.js'

function sseResponse(text, inputTokens = 1500) {
  const events = [
    `data: ${JSON.stringify({type: 'response.output_text.delta', delta: text})}\n\n`,
    `data: ${JSON.stringify({type: 'response.completed', response: {id: 'resp_test', status: 'completed', usage: {input_tokens: inputTokens}}})}\n\n`,
    'data: [DONE]\n\n',
  ].join('')
  return new Response(events, {status: 200, headers: {'content-type': 'text/event-stream'}})
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {status, headers: {'content-type': 'application/json'}})
}

function jsonError(status, payload) {
  return jsonResponse(payload, status)
}

function extractCanary(input) {
  const first = input?.[0]?.content
  const text = Array.isArray(first) ? first.map(p => p?.text || '').join(' ') : String(first || '')
  const m = text.match(/\b(?:KILO|ZULU|CMP)-[0-9A-F]{4}\b/)
  return m ? m[0] : ''
}

test('sortGPTModelsDesc and pickBestGPTModel pick each provider newest GPT model accurately', () => {
  assert.deepEqual(
    sortGPTModelsDesc([
      'claude-opus',
      'gpt-4',
      'gpt-4o-mini',
      'gpt-4o',
      'gpt-4.1',
      'gpt-5.4-nano',
      'gpt-5.4-mini',
      'gpt-5.4-codex-mini',
      'gpt-5.4',
      'gpt-5.4-codex',
      'gpt-5.4-pro',
      'gpt-6-luna',
      'gpt-6-sol',
      'gpt-6-astra',
      'gpt-6.1-sol',
      'gpt-6.1-terra',
      'gpt-6.2-sol',
      'gpt-6.3-astra',
    ]),
    [
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-6.1-terra',
      'gpt-6.1-sol',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.4-pro',
      'gpt-5.4-codex',
      'gpt-5.4',
      'gpt-5.4-codex-mini',
      'gpt-5.4-mini',
      'gpt-5.4-nano',
      'gpt-4.1',
      'gpt-4o',
      'gpt-4o-mini',
      'gpt-4',
    ]
  )

  // Providers without 6.3-astra still auto-select their own newest GPT model
  assert.equal(pickBestGPTModel(['claude-opus', 'gpt-5.4-mini', 'gpt-5.4', 'gpt-6.1-sol']), 'gpt-6.1-sol')
  assert.equal(pickBestGPTModel(['gpt-5.3-codex-spark', 'gpt-5.3-codex']), 'gpt-5.3-codex')
  assert.equal(pickBestGPTModel(['claude-opus', 'gemini-4-neon']), undefined)

  // Prefer canonical unpinned alias over dated snapshots and wrapper/preview variants
  assert.deepEqual(
    sortGPTModelsDesc([
      'gpt-6.3-astra-cc-format',
      'gpt-6.3-astra-2026-05-01',
      'gpt-6.3-astra-2026-06-01',
      'gpt-6.3-astra-preview',
      'gpt-6.3-astra',
    ]),
    [
      'gpt-6.3-astra',
      'gpt-6.3-astra-2026-06-01',
      'gpt-6.3-astra-2026-05-01',
      'gpt-6.3-astra-preview',
      'gpt-6.3-astra-cc-format',
    ]
  )
})

test('discoverAllTargets merges providers.json with /v1/models and respects off/routes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'continuity-disc-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const dir = join(root, 'magpie')
  mkdirSync(dir)

  writeFileSync(join(dir, 'providers.json'), JSON.stringify({
    providers: [
      {id: 'older', name: 'OlderRelay', responses: 'http://up/v1', models: ['gpt-6.1-sol', 'gpt-5.4']},
      {id: 'disabled', off: true, responses: 'http://up/v1', models: ['gpt-6.3-astra']},
      {id: 'chatonly', baseAPI: 'chat', models: ['gpt-6.3-astra']},
      {id: 'mixed', baseAPI: 'chat', responses: 'http://up/v1', models: ['gpt-6.2-sol', 'gpt-5.4']},
      {id: 'codex', off: false, models: []},
    ],
  }))
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({
    modelAPIs: {'mixed/gpt-6.2-sol': 'responses'},
  }))

  const targets = await discoverAllTargets(dir, 'http://127.0.0.1:9', undefined, async url => {
    assert.ok(String(url).endsWith('/v1/models'))
    return jsonResponse({
      data: [
        {id: 'auto/gpt-6.3-astra'},
        {id: 'group/gpt-6.3-astra'},
        {id: 'disabled/gpt-6.3-astra'},
        {id: 'chatonly/gpt-6.3-astra'},
        {id: 'older/gpt-6.2-sol'},
        {id: 'codex/gpt-6.1-sol'},
        {id: 'codex/gpt-6.1-terra'},
        {id: 'codex/gpt-6-luna'},
      ],
    })
  })

  const byId = new Map(targets.map(x => [x.providerId, x]))
  assert.deepEqual([...byId.keys()].sort(), ['codex', 'mixed', 'older'])
  assert.equal(byId.get('older')?.model, 'gpt-6.2-sol')
  assert.deepEqual(byId.get('older')?.models, ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-5.4'])
  assert.equal(byId.get('mixed')?.model, 'gpt-6.2-sol')
  assert.deepEqual(byId.get('mixed')?.models, ['gpt-6.2-sol'])
  assert.equal(byId.get('codex')?.model, 'gpt-6.1-terra')
  assert.deepEqual(byId.get('codex')?.models, ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-luna'])
})

test('isTurnLimitError matches English and Chinese turn-limit errors only', () => {
  assert.equal(isTurnLimitError(400, 'session_turn_limit_exceeded: reached 100 model turns'), true)
  assert.equal(isTurnLimitError(400, '当前会话已达 100 轮上限，请新开会话继续'), true)
  assert.equal(isTurnLimitError(400, '当前会话模型已回复 100 轮，达到上限'), true)
  assert.equal(isTurnLimitError(400, 'too many messages in conversation'), true)
  assert.equal(isTurnLimitError(503, 'Service temporarily unavailable'), false)
  assert.equal(isTurnLimitError(200, 'ALIVE'), false)
})

test('probe payload builders preserve turn count and canary placement', () => {
  const msg = buildMessageProbe(105, 'KILO-1234')
  assert.equal(msg.length, 211)
  assert.match(String(msg[0].content), /KILO-1234/)
  const tool = buildToolProbe(105, 'ZULU-5678')
  assert.equal(tool.length, 212)
  assert.equal(tool.filter(x => x.type === 'function_call').length, 105)
  assert.equal(tool.filter(x => x.type === 'function_call_output').length, 105)
  assert.match(String(tool[0].content), /ZULU-5678/)
})

test('probeTarget classifies uncapped, capped (msg/tool/precheck), truncated, auth_error, and unavailable', async () => {
  const target = id => ({
    providerId: id,
    providerName: id,
    model: 'gpt-6.3-astra',
    fullModel: `${id}/gpt-6.3-astra`,
    unlisted: false,
    nativeCompaction: false,
    models: ['gpt-6.3-astra'],
  })

  // 1. Uncapped: passes 1-turn, 105-msg (recalls canary), 105-tool (recalls canary) + native compact closed-loop
  let calls = 0
  let sealedToken = ''
  const uncapped = await probeTarget(target('clean'), {
    gateway: 'http://127.0.0.1:9',
    turns: 105,
    fetchImpl: async (url, init) => {
      calls++
      const body = JSON.parse(String(init.body))
      if (String(url).endsWith('/v1/responses/compact')) {
        sealedToken = extractCanary(body.input)
        return jsonResponse({
          id: 'resp_cmp_1',
          object: 'response.compaction',
          output: [{type: 'compaction', id: 'cmp_1', encrypted_content: `gAAAAAB_sealed_${sealedToken}`}],
        })
      }
      if (body.input.length === 1) return sseResponse('ALIVE', 12)
      if (body.input[0]?.type === 'compaction') {
        const dec = String(body.input[0].encrypted_content || '').replace('gAAAAAB_sealed_', '')
        return sseResponse(dec, 120)
      }
      return sseResponse(extractCanary(body.input), body.tools ? 3445 : 1509)
    },
  })
  assert.equal(calls, 5)
  assert.equal(uncapped.verdict, 'uncapped')
  assert.equal(uncapped.recommendFold, false)
  assert.equal(uncapped.messages.recalled, true)
  assert.equal(uncapped.tools?.recalled, true)
  assert.equal(uncapped.nativeCompaction?.verdict, 'supported')
  assert.equal(uncapped.nativeCompaction?.supported, true)

  // 2. Capped at message pre-check even while 1-turn is 503 (xingchi behavior)
  const precheckCapped = await probeTarget(target('xingchi'), {
    gateway: 'http://127.0.0.1:9',
    turns: 105,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init.body))
      if (body.input.length === 1) return jsonError(503, {error: {message: 'Service temporarily unavailable'}})
      return jsonError(400, {error: {code: 'session_turn_limit_exceeded', message: '当前会话模型已回复 100 轮，达到上限'}})
    },
  })
  assert.equal(precheckCapped.verdict, 'capped')
  assert.equal(precheckCapped.recommendFold, true)
  assert.equal(precheckCapped.tools, undefined)
  assert.equal(precheckCapped.nativeCompaction?.verdict, 'unknown')
  assert.equal(precheckCapped.nativeCompaction?.supported, false)

  // 3. Passes messages but capped on tool calls
  const toolCapped = await probeTarget(target('toolcap'), {
    gateway: 'http://127.0.0.1:9',
    turns: 105,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/v1/responses/compact')) {
        return jsonError(404, {error: {message: 'Not found'}})
      }
      const body = JSON.parse(String(init.body))
      if (body.input.length === 1) return sseResponse('ALIVE', 12)
      if (!body.tools) return sseResponse(extractCanary(body.input), 1509)
      return jsonError(400, {error: {code: 'invalid_request_error', message: '当前会话已达 100 轮上限'}})
    },
  })
  assert.equal(toolCapped.verdict, 'capped')
  assert.equal(toolCapped.recommendFold, true)
  assert.equal(toolCapped.tools?.turnLimitError, true)
  assert.equal(toolCapped.nativeCompaction?.verdict, 'unsupported')
  assert.equal(toolCapped.nativeCompaction?.supported, false)

  // 4. Silent truncation: returns 200 but forgets turn-1 codeword
  const truncated = await probeTarget(target('silent'), {
    gateway: 'http://127.0.0.1:9',
    turns: 105,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/v1/responses/compact')) return jsonError(400, {error: {message: 'compact unsupported'}})
      const body = JSON.parse(String(init.body))
      if (body.input.length === 1) return sseResponse('ALIVE', 12)
      return sseResponse('I do not see a codeword in the conversation.', 400)
    },
  })
  assert.equal(truncated.verdict, 'truncated')
  assert.equal(truncated.recommendFold, true)

  // 5. Auth error (401)
  const expired = await probeTarget(target('expired'), {
    gateway: 'http://127.0.0.1:9',
    turns: 105,
    fetchImpl: async () => jsonError(401, {error: {message: '该令牌已过期'}}),
  })
  assert.equal(expired.verdict, 'auth_error')
  assert.equal(expired.recommendFold, null)

  // 6. Unavailable (503 everywhere)
  const offline = await probeTarget(target('down'), {
    gateway: 'http://127.0.0.1:9',
    turns: 105,
    fetchImpl: async () => jsonError(503, {error: {message: 'Upstream unavailable'}}),
  })
  assert.equal(offline.verdict, 'unavailable')
  assert.equal(offline.recommendFold, null)

  // Verify mergeFoldProviders adds capped/truncated, drops uncapped, preserves unknown
  const merged = mergeFoldProviders(['clean', 'down', 'legacy'], [uncapped, precheckCapped, truncated, expired, offline])
  assert.deepEqual(merged, ['down', 'legacy', 'silent', 'xingchi'])
})

test('probeNativeCompaction verifies closed-loop replay and rejects magpie1, replay failures, and unsupported relays', async () => {
  const target = {
    providerId: 'relay',
    providerName: 'Relay',
    model: 'gpt-6.3-astra',
    fullModel: 'relay/gpt-6.3-astra',
    unlisted: false,
    nativeCompaction: false,
    models: ['gpt-6.3-astra'],
  }

  // buildCompactProbe puts canary in turn 1 with structured input_text/output_text items
  const items = buildCompactProbe('CMP-ABCD')
  assert.equal(items.length, 6)
  assert.equal(extractCanary(items), 'CMP-ABCD')

  // 1. Genuine cloud native compaction: returns sealed item AND replay recalls canary without plaintext history
  let replaySawOnlyCompaction = false
  const ok = await probeNativeCompaction(target, {
    gateway: 'http://127.0.0.1:9',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init.body))
      if (String(url).endsWith('/v1/responses/compact')) {
        const token = extractCanary(body.input)
        return jsonResponse({
          id: 'resp_c1',
          output: [
            body.input[0], // even if upstream echoes a plaintext item, probe MUST strip it before replay
            {type: 'compaction', id: 'cmp_1', encrypted_content: `gAAAAAB_token_${token}`},
          ],
        })
      }
      replaySawOnlyCompaction = body.input.length === 2 && body.input[0].type === 'compaction'
      const dec = String(body.input[0].encrypted_content || '').replace('gAAAAAB_token_', '')
      return sseResponse(dec, 90)
    },
  })
  assert.equal(replaySawOnlyCompaction, true)
  assert.equal(ok.verdict, 'supported')
  assert.equal(ok.supported, true)
  assert.equal(ok.recalled, true)

  // 2. Magpie text summary (magpie1:...) is NOT counted as cloud native compaction
  const magpieOnly = await probeNativeCompaction(target, {
    gateway: 'http://127.0.0.1:9',
    fetchImpl: async () => jsonResponse({
      id: 'resp_c2',
      output: [{type: 'compaction', id: 'cmp_2', encrypted_content: 'magpie1:aGVsbG8='}],
    }),
  })
  assert.equal(magpieOnly.verdict, 'magpie_summary')
  assert.equal(magpieOnly.supported, false)

  // 3. Sealed item returned, but replay fails (e.g. cross-pool key mismatch -> 400 invalid encrypted_content)
  const replayErr = await probeNativeCompaction(target, {
    gateway: 'http://127.0.0.1:9',
    fetchImpl: async url => {
      if (String(url).endsWith('/v1/responses/compact')) {
        return jsonResponse({output: [{type: 'compaction', id: 'cmp_3', encrypted_content: 'gAAAAAB_opaque'}]})
      }
      return jsonError(400, {error: {message: 'invalid encrypted_content'}})
    },
  })
  assert.equal(replayErr.verdict, 'replay_failed')
  assert.equal(replayErr.supported, false)

  // 4. Sealed item returned, replay returns 200 but forgets vault token
  const replayAmnesia = await probeNativeCompaction(target, {
    gateway: 'http://127.0.0.1:9',
    fetchImpl: async url => {
      if (String(url).endsWith('/v1/responses/compact')) {
        return jsonResponse({output: [{type: 'compaction', id: 'cmp_4', encrypted_content: 'gAAAAAB_opaque'}]})
      }
      return sseResponse('I do not know any token.', 80)
    },
  })
  assert.equal(replayAmnesia.verdict, 'replay_failed')
  assert.equal(replayAmnesia.supported, false)
  assert.equal(replayAmnesia.recalled, false)

  // 5. Unsupported (404 / 403 / 400 / 502)
  for (const status of [400, 403, 404, 502]) {
    const unsup = await probeNativeCompaction(target, {
      gateway: 'http://127.0.0.1:9',
      fetchImpl: async () => jsonError(status, {error: {message: `HTTP ${status}`}}),
    })
    assert.equal(unsup.verdict, 'unsupported')
    assert.equal(unsup.supported, false)
  }

  // 6. Transient (429 / 503) -> unknown
  const rateLim = await probeNativeCompaction(target, {
    gateway: 'http://127.0.0.1:9',
    fetchImpl: async () => jsonError(429, {error: {message: 'rate limit'}}),
  })
  assert.equal(rateLim.verdict, 'unknown')
  assert.equal(rateLim.supported, false)
})

test('probe service enforces CSRF/Host/Origin, auto-picks newest GPT models, supports overrides and full visual options save', async t => {
  const root = mkdtempSync(join(tmpdir(), 'continuity-svc-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const dir = join(root, 'magpie')
  mkdirSync(dir)
  writeFileSync(join(dir, 'providers.json'), JSON.stringify({
    providers: [
      {id: 'capped', name: 'CappedRelay', responses: 'http://example/v1', models: ['gpt-6.2-sol', 'gpt-6.3-astra']},
      {id: 'clean', name: 'CleanRelay', responses: 'http://example/v1', models: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.1-sol']},
      {id: 'claudeonly', name: 'ClaudeOnly', baseAPI: 'anthropic', models: ['claude-fable-5-2']},
    ],
  }))
  writeFileSync(join(dir, 'plugins.json'), JSON.stringify({
    plugins: [{
      spec: 'github:WenliangCao/magpie-continuity',
      options: {maxTurns: 85, keepTurns: 30, configuredProviders: ['capped']},
    }],
  }))

  let applied = null
  const probedModels = []
  const svc = await startService({
    port: 0,
    dir,
    gateway: 'http://127.0.0.1:9',
    applyOptions: next => { applied = next },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/v1/models')) return jsonResponse({data: []})
      const body = JSON.parse(String(init.body))
      if (String(url).endsWith('/v1/responses/compact')) {
        if (body.model.startsWith('clean/')) {
          const token = extractCanary(body.input)
          return jsonResponse({output: [{type: 'compaction', id: 'cmp_clean', encrypted_content: `gAAAAAB_${token}`}]})
        }
        return jsonError(404, {error: {message: 'compact not supported'}})
      }
      if (body.input.length === 1) {
        probedModels.push(body.model)
        return sseResponse('ALIVE', 12)
      }
      if (body.input[0]?.type === 'compaction') {
        const dec = String(body.input[0].encrypted_content || '').replace('gAAAAAB_', '')
        return sseResponse(dec, 100)
      }
      if (body.model.startsWith('capped/')) {
        return jsonError(400, {error: {code: 'session_turn_limit_exceeded', message: '100 model turns limit'}})
      }
      return sseResponse(extractCanary(body.input), 1500)
    },
  })
  t.after(() => svc.close())

  const base = `http://127.0.0.1:${svc.port}`

  // Health endpoint is public on loopback
  const health = await fetch(`${base}/_continuity/health`)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).app, 'magpie-continuity')

  // HTML page embeds CSRF token, visual settings controls, and syntactically valid inline JS
  const page = await fetch(`${base}/?lang=zh`)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.ok(html.includes(svc.token))
  assert.ok(html.includes('opt-max-turns'))
  assert.ok(html.includes('opt-keep-turns'))
  assert.ok(html.includes('opt-fold-history'))
  assert.ok(html.includes('opt-filter-blanks'))
  assert.ok(html.includes('opt-port'))
  assert.ok(html.includes('tab-probe'))
  assert.ok(html.includes('tab-settings'))
  assert.ok(html.includes("method: 'size'"))
  assert.ok(html.includes('r?.nativeCompaction?.supported'))
  assert.ok(!html.includes('if (target.nativeCompaction)'))
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch && scriptMatch[1])
  new Script(scriptMatch[1])

  // Missing CSRF token is rejected
  const denied = await fetch(`${base}/api/state`)
  assert.equal(denied.status, 403)

  // CORS preflight for opaque sandbox iframe (Origin: null)
  const preflight = await fetch(`${base}/api/probe`, {method: 'OPTIONS', headers: {Origin: 'null'}})
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'null')

  // Authenticated state read returns newest GPT model per provider & knownProviders
  const stateRes = await fetch(`${base}/api/state`, {headers: {'x-continuity-token': svc.token, Origin: 'null'}})
  assert.equal(stateRes.status, 200)
  const stateData = await stateRes.json()
  assert.deepEqual(stateData.targets.map(x => [x.providerId, x.model]), [
    ['capped', 'gpt-6.3-astra'],
    ['clean', 'gpt-6.1-terra'],
  ])
  assert.deepEqual(stateData.knownProviders, ['capped', 'claudeonly', 'clean'])

  // Authenticated probe with per-provider model override
  const probeRes = await fetch(`${base}/api/probe`, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-continuity-token': svc.token, Origin: 'null'},
    body: JSON.stringify({turns: 105, models: {capped: 'gpt-6.2-sol'}}),
  })
  assert.equal(probeRes.status, 200)
  const probeData = await probeRes.json()
  assert.deepEqual(probeData.recommendedFoldProviders, ['capped'])
  assert.equal(probeData.results.find(r => r.providerId === 'clean').nativeCompaction.supported, true)
  assert.equal(probeData.results.find(r => r.providerId === 'capped').nativeCompaction.supported, false)
  assert.equal(probeData.results.find(r => r.providerId === 'capped').nativeCompaction.verdict, 'unsupported')
  assert.ok(probedModels.includes('capped/gpt-6.2-sol'))
  assert.ok(probedModels.includes('clean/gpt-6.1-terra'))

  // Full visual options save preserves configuredProviders & normalizes arrays
  const fullSaveRes = await fetch(`${base}/api/apply`, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-continuity-token': svc.token},
    body: JSON.stringify({
      options: {
        foldHistory: true,
        filterBlanks: false,
        logCounts: true,
        maxTurns: 90,
        keepTurns: 25,
        foldProviders: ['capped', 'capped', ' '],
        textProviders: ['clean', 'capped'],
        port: 3490,
      },
    }),
  })
  assert.equal(fullSaveRes.status, 200)
  assert.deepEqual(applied, {
    maxTurns: 90,
    keepTurns: 25,
    configuredProviders: ['capped'],
    foldHistory: true,
    filterBlanks: false,
    logCounts: true,
    foldProviders: ['capped'],
    textProviders: ['capped', 'clean'],
    port: 3490,
  })

  // Validation rejects invalid keepTurns >= maxTurns and bad port
  const badKeep = await fetch(`${base}/api/apply`, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-continuity-token': svc.token},
    body: JSON.stringify({options: {maxTurns: 40, keepTurns: 40}}),
  })
  assert.equal(badKeep.status, 400)

  const badPort = await fetch(`${base}/api/apply`, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-continuity-token': svc.token},
    body: JSON.stringify({options: {port: 80}}),
  })
  assert.equal(badPort.status, 400)

  // Backwards-compatible reset of foldProviders to null restores fold-all
  const resetRes = await fetch(`${base}/api/apply`, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-continuity-token': svc.token},
    body: JSON.stringify({foldProviders: null}),
  })
  assert.equal(resetRes.status, 200)
  assert.deepEqual(applied, {maxTurns: 85, keepTurns: 30, configuredProviders: ['capped']})
})

test('CLI setup.js probe works end-to-end against a mock gateway without modifying config', async t => {
  const root = mkdtempSync(join(tmpdir(), 'continuity-cli-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const dir = join(root, 'magpie')
  mkdirSync(dir)

  // Mock Magpie gateway
  const gw = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, {'content-type': 'application/json'})
      res.end(JSON.stringify({data: []}))
      return
    }
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (req.url === '/v1/responses/compact') {
      if (body.model.startsWith('open/')) {
        const token = extractCanary(body.input)
        res.writeHead(200, {'content-type': 'application/json'})
        res.end(JSON.stringify({output: [{type: 'compaction', id: 'cmp_open', encrypted_content: `gAAAAAB_${token}`}]}))
        return
      }
      res.writeHead(404, {'content-type': 'application/json'})
      res.end(JSON.stringify({error: {message: 'not supported'}}))
      return
    }
    if (body.input.length === 1) {
      res.writeHead(200, {'content-type': 'application/json'})
      res.end(JSON.stringify({id: 'r1', status: 'completed', output_text: 'ALIVE', usage: {input_tokens: 10}}))
      return
    }
    if (body.input[0]?.type === 'compaction') {
      const dec = String(body.input[0].encrypted_content || '').replace('gAAAAAB_', '')
      res.writeHead(200, {'content-type': 'application/json'})
      res.end(JSON.stringify({id: 'r_cmp', status: 'completed', output_text: dec, usage: {input_tokens: 80}}))
      return
    }
    if (body.model.startsWith('capped/')) {
      res.writeHead(400, {'content-type': 'application/json'})
      res.end(JSON.stringify({error: {code: 'session_turn_limit_exceeded', message: '100 model turns reached'}}))
      return
    }
    res.writeHead(200, {'content-type': 'application/json'})
    res.end(JSON.stringify({id: 'r2', status: 'completed', output_text: extractCanary(body.input), usage: {input_tokens: 1500}}))
  })
  await new Promise(r => gw.listen(0, '127.0.0.1', r))
  t.after(() => new Promise(r => { gw.close(r); gw.closeAllConnections?.() }))
  const port = gw.address().port

  writeFileSync(join(dir, 'gateway.json'), JSON.stringify({addr: `127.0.0.1:${port}`}))
  writeFileSync(join(dir, 'providers.json'), JSON.stringify({
    providers: [
      {id: 'capped', responses: 'http://up/v1', models: ['gpt-6.1-sol', 'gpt-6.2-sol']},
      {id: 'open', responses: 'http://up/v1', models: ['gpt-6.3-astra']},
    ],
  }))
  writeFileSync(join(dir, 'plugins.json'), JSON.stringify({
    plugins: [{spec: 'github:WenliangCao/magpie-continuity', options: {}}],
  }))

  assert.equal(discoverTargets(dir).length, 2)
  const {stdout: out} = await execFileAsync(process.execPath, ['dist/setup.js', 'probe', '--json'], {
    env: {...process.env, XDG_CONFIG_HOME: root},
    encoding: 'utf8',
  })
  const parsed = JSON.parse(out)
  assert.deepEqual(parsed.recommendedFoldProviders, ['capped'])
  assert.equal(parsed.results.find(r => r.providerId === 'capped').fullModel, 'capped/gpt-6.2-sol')
  assert.equal(parsed.results.find(r => r.providerId === 'capped').verdict, 'capped')
  assert.equal(parsed.results.find(r => r.providerId === 'capped').nativeCompaction.supported, false)
  assert.equal(parsed.results.find(r => r.providerId === 'open').verdict, 'uncapped')
  assert.equal(parsed.results.find(r => r.providerId === 'open').nativeCompaction.supported, true)
})

test('createServiceSupervisor stays attached during EADDRINUSE and takes over automatically once old host exits', async t => {
  const root = mkdtempSync(join(tmpdir(), 'continuity-sup-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const dir = join(root, 'magpie')
  mkdirSync(dir)
  writeFileSync(join(dir, 'providers.json'), JSON.stringify({providers: []}))
  writeFileSync(join(dir, 'plugins.json'), JSON.stringify({plugins: []}))

  // Simulate an old plugin host still holding the service port while shutting down.
  const oldHost = await startService({port: 0, dir})
  const port = oldHost.port

  const sup = await createServiceSupervisor({port, dir, pollMs: 80, initialRetries: 1, retryDelayMs: 30})
  t.after(() => sup.close())
  assert.equal(sup.role, 'attached')

  // Simulate old host exiting and releasing the port.
  await oldHost.close()

  // Supervisor should automatically take over the port within a few poll intervals.
  const deadline = Date.now() + 3000
  while (sup.role !== 'owner' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50))
  }
  assert.equal(sup.role, 'owner')

  const health = await fetch(`http://127.0.0.1:${port}/_continuity/health`)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).app, 'magpie-continuity')
})
