import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
const execFileAsync = promisify(execFile)
import {
  buildMessageProbe,
  buildToolProbe,
  discoverTargets,
  isTurnLimitError,
  mergeFoldProviders,
  pickBestGPTModel,
  probeTarget,
} from '../dist/probe.js'
import {startService} from '../dist/service.js'

function sseResponse(text, inputTokens = 1500) {
  const events = [
    `data: ${JSON.stringify({type: 'response.output_text.delta', delta: text})}\n\n`,
    `data: ${JSON.stringify({type: 'response.completed', response: {id: 'resp_test', status: 'completed', usage: {input_tokens: inputTokens}}})}\n\n`,
    'data: [DONE]\n\n',
  ].join('')
  return new Response(events, {status: 200, headers: {'content-type': 'text/event-stream'}})
}

function jsonError(status, payload) {
  return new Response(JSON.stringify(payload), {status, headers: {'content-type': 'application/json'}})
}

function extractCanary(input) {
  const first = String(input?.[0]?.content || '')
  const m = first.match(/\b(?:KILO|ZULU)-[0-9A-F]{4}\b/)
  return m ? m[0] : ''
}

test('pickBestGPTModel prefers highest GPT version and Astra tier', () => {
  assert.equal(pickBestGPTModel(['claude-opus', 'gpt-5.4', 'gpt-6.2-sol', 'gpt-6.3-astra']), 'gpt-6.3-astra')
  assert.equal(pickBestGPTModel(['gpt-6.1-sol', 'gpt-6-astra']), 'gpt-6.1-sol')
  assert.equal(pickBestGPTModel(['claude-opus', 'gemini-4-neon']), undefined)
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

  // 1. Uncapped: passes 1-turn, 105-msg (recalls canary), 105-tool (recalls canary)
  let calls = 0
  const uncapped = await probeTarget(target('clean'), {
    gateway: 'http://127.0.0.1:9',
    turns: 105,
    fetchImpl: async (_url, init) => {
      calls++
      const body = JSON.parse(String(init.body))
      if (body.input.length === 1) return sseResponse('ALIVE', 12)
      return sseResponse(extractCanary(body.input), body.tools ? 3445 : 1509)
    },
  })
  assert.equal(calls, 3)
  assert.equal(uncapped.verdict, 'uncapped')
  assert.equal(uncapped.recommendFold, false)
  assert.equal(uncapped.messages.recalled, true)
  assert.equal(uncapped.tools?.recalled, true)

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

  // 3. Passes messages but capped on tool calls
  const toolCapped = await probeTarget(target('toolcap'), {
    gateway: 'http://127.0.0.1:9',
    turns: 105,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init.body))
      if (body.input.length === 1) return sseResponse('ALIVE', 12)
      if (!body.tools) return sseResponse(extractCanary(body.input), 1509)
      return jsonError(400, {error: {code: 'invalid_request_error', message: '当前会话已达 100 轮上限'}})
    },
  })
  assert.equal(toolCapped.verdict, 'capped')
  assert.equal(toolCapped.recommendFold, true)
  assert.equal(toolCapped.tools?.turnLimitError, true)

  // 4. Silent truncation: returns 200 but forgets turn-1 codeword
  const truncated = await probeTarget(target('silent'), {
    gateway: 'http://127.0.0.1:9',
    turns: 105,
    fetchImpl: async (_url, init) => {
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

test('probe service enforces CSRF/Host/Origin, serves UI, probes targets, and applies options', async t => {
  const root = mkdtempSync(join(tmpdir(), 'continuity-svc-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const dir = join(root, 'magpie')
  mkdirSync(dir)
  writeFileSync(join(dir, 'providers.json'), JSON.stringify({
    providers: [
      {id: 'capped', name: 'CappedRelay', responses: 'http://example/v1', models: ['gpt-6.3-astra']},
      {id: 'clean', name: 'CleanRelay', responses: 'http://example/v1', models: ['gpt-6.3-astra']},
    ],
  }))
  writeFileSync(join(dir, 'plugins.json'), JSON.stringify({
    plugins: [{spec: 'github:WenliangCao/magpie-continuity', options: {maxTurns: 85, keepTurns: 30}}],
  }))

  let applied = null
  const svc = await startService({
    port: 0,
    dir,
    gateway: 'http://127.0.0.1:9',
    applyOptions: next => { applied = next },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init.body))
      if (body.input.length === 1) return sseResponse('ALIVE', 12)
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

  // HTML page embeds CSRF token
  const page = await fetch(`${base}/?lang=zh`)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.ok(html.includes(svc.token))

  // Missing CSRF token is rejected
  const denied = await fetch(`${base}/api/state`)
  assert.equal(denied.status, 403)

  // CORS preflight for opaque sandbox iframe (Origin: null)
  const preflight = await fetch(`${base}/api/probe`, {method: 'OPTIONS', headers: {Origin: 'null'}})
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'null')

  // Authenticated state read
  const stateRes = await fetch(`${base}/api/state`, {headers: {'x-continuity-token': svc.token, Origin: 'null'}})
  assert.equal(stateRes.status, 200)
  const stateData = await stateRes.json()
  assert.deepEqual(stateData.targets.map(x => x.providerId), ['capped', 'clean'])

  // Authenticated probe
  const probeRes = await fetch(`${base}/api/probe`, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-continuity-token': svc.token, Origin: 'null'},
    body: JSON.stringify({turns: 105}),
  })
  assert.equal(probeRes.status, 200)
  const probeData = await probeRes.json()
  assert.deepEqual(probeData.recommendedFoldProviders, ['capped'])

  // Authenticated apply + reset
  const applyRes = await fetch(`${base}/api/apply`, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-continuity-token': svc.token},
    body: JSON.stringify({foldProviders: ['capped']}),
  })
  assert.equal(applyRes.status, 200)
  assert.deepEqual(applied, {maxTurns: 85, keepTurns: 30, foldProviders: ['capped']})

  const resetRes = await fetch(`${base}/api/apply`, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-continuity-token': svc.token},
    body: JSON.stringify({foldProviders: null}),
  })
  assert.equal(resetRes.status, 200)
  assert.deepEqual(applied, {maxTurns: 85, keepTurns: 30})
})

test('CLI setup.js probe works end-to-end against a mock gateway without modifying config', async t => {
  const root = mkdtempSync(join(tmpdir(), 'continuity-cli-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const dir = join(root, 'magpie')
  mkdirSync(dir)

  // Mock Magpie gateway
  const gw = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body.input.length === 1) {
      res.writeHead(200, {'content-type': 'application/json'})
      res.end(JSON.stringify({id: 'r1', status: 'completed', output_text: 'ALIVE', usage: {input_tokens: 10}}))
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
      {id: 'capped', responses: 'http://up/v1', models: ['gpt-6.3-astra']},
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
  assert.equal(parsed.results.find(r => r.providerId === 'capped').verdict, 'capped')
  assert.equal(parsed.results.find(r => r.providerId === 'open').verdict, 'uncapped')
})
