import {test} from 'node:test'
import assert from 'node:assert/strict'
import {onProvider, onEvent, onResponse} from '../dist/middleware.js'

function context(model = 'gpt-4o', options = {}) {
  return {agent: 'codex', protocol: 'responses', model: 'group/custom', provider: {id: 'relay', model}, options, state: {}}
}
function pairs(count) {
  const input = [{role: 'user', content: 'first'}]
  for (let i = 0; i < count; i++) {
    input.push({type: 'function_call', name: 'math', call_id: String(i), arguments: '{}'},
      {type: 'function_call_output', call_id: String(i), output: `result-${i}`})
  }
  return {input, prompt_cache_key: 'conversation'}
}
const message = (text, phase = 'commentary') => ({type: 'message', role: 'assistant', phase, status: 'completed', id: 'm', content: [{type: 'output_text', text}]})
const trigger = {type: 'compaction_trigger'}
const calls = b => b.input.filter(x => x.type === 'function_call').map(x => x.call_id)
const results = b => b.input.filter(x => x.type === 'function_call_output').map(x => x.call_id)

for (const [n, kept] of [[85,85],[86,31],[105,50],[139,84],[140,30],[396,66],[5000,50]]) {
  test(`retain ${kept} matched calls for ${n} turns`, () => {
    const body = pairs(n), before = structuredClone(body)
    const result = onProvider(body, context('openai/gpt-5.4-mini'))
    assert.deepEqual(body, before)
    if (n <= 85) return assert.equal(result, undefined)
    assert.deepEqual(calls(result), calls(body).slice(-kept))
    assert.deepEqual(calls(result), results(result))
    assert.equal(result.input[0].content, 'first')
    assert.equal(result.input.filter(x => x.role === 'assistant').length, 1)
    assert.equal(onProvider(result,context()), undefined)
  })
}

test('stable cache key within a batch, changes at the next boundary', () => {
  const key = n => onProvider(pairs(n),context()).prompt_cache_key
  assert.equal(key(105), key(139))
  assert.notEqual(key(139), key(140))
})

test('parallel and out-of-order results crossing the boundary remain matched', () => {
  const b = pairs(105)
  const [a, oa, c, oc] = b.input.splice(109,4)
  b.input.splice(109,0,a,c,oc,oa)
  const out = onProvider(b,context())
  assert.deepEqual(calls(out).sort(),results(out).sort())
  assert.ok(calls(out).includes('54'))
})

test('system, developer, first and latest requests keep their original roles', () => {
  const b = pairs(105)
  const first = b.input[0]
  const system = {role:'system',content:'system rule'}
  const developer = {role:'developer',content:'developer rule'}
  const current = {role:'user',content:'latest'}
  b.input.unshift(system,developer)
  b.input.splice(15, 0, message('prior assistant'), ...Array.from({length:12}, (_,i)=>({role:'user',content:'correction '+i})))
  b.input.push(current)
  const out = onProvider(b,context())
  for (const item of [system,developer,first,current]) assert.ok(out.input.includes(item))
  assert.ok(!JSON.stringify(out.input.filter(x=>x.role==='user')).includes('prior assistant'))
  assert.equal(out.input.at(-1),current)
})

test('skip partial histories, other agents, non-GPT models and disabled flags', () => {
  const b = pairs(105)
  for (const field of ['conversation','previous_response_id']) assert.equal(onProvider({...b,[field]:'remote'},context()),undefined)
  for (const c of [context('other'),{...context(),agent:'other'},{...context(),protocol:'chat'},context('gpt-4o',{foldHistory:false,filterBlanks:false})]) {
    assert.equal(onProvider(b,c),undefined)
    assert.equal(onResponse({output:[message(' ')]},c),undefined)
  }
})

test('foldProviders limits history folding to listed providers while preserving blank filter and /compact', () => {
  const b = pairs(105)
  const listed = {...context('gpt-6.3-astra', {foldProviders: ['capped']}), provider: {id: 'capped', model: 'gpt-6.3-astra'}}
  const unlisted = {...context('gpt-6.3-astra', {foldProviders: ['capped']}), provider: {id: 'uncapped', model: 'gpt-6.3-astra'}}
  const emptyList = {...context('gpt-6.3-astra', {foldProviders: []}), provider: {id: 'capped', model: 'gpt-6.3-astra'}}
  const disabled = {...context('gpt-6.3-astra', {foldHistory: false, foldProviders: ['capped']}), provider: {id: 'capped', model: 'gpt-6.3-astra'}}

  assert.equal(calls(onProvider(b, listed)).length, 50)
  assert.equal(onProvider(b, unlisted), undefined)
  assert.equal(onProvider(b, emptyList), undefined)
  assert.equal(onProvider(b, disabled), undefined)

  // Blank progress filtering and explicit /compact still work on uncapped providers without folding history.
  assert.deepEqual(onResponse({output: [message('  '), message('ok')]}, unlisted).output, [message('ok')])
  const compactReq = {...b, input: [...b.input, trigger]}
  const summaryReq = onProvider(compactReq, unlisted)
  assert.equal(calls(summaryReq).length, 105)
  assert.equal(summaryReq.tool_choice, 'none')
})

test('provider retry clears per-request progress and compaction state', () => {
  const c = context('ChatGPT-4o-latest')
  assert.ok(onProvider({input:[trigger]},c))
  c.provider.model = 'other'
  assert.equal(onProvider({input:[trigger]},c),undefined)
  assert.equal(onEvent({type:'response.output_item.done',item:message(' ')},c),undefined)
})

test('fold before requesting a summary and reassemble Unicode text', () => {
  const c = context(), b = pairs(396)
  b.input.push(trigger)
  const out = onProvider(b,c)
  assert.equal(calls(out).length,66)
  assert.equal(out.tool_choice,'none')
  assert.equal(out.input.at(-1).role,'user')
  onEvent({type:'response.created',response:{id:'resp_a'}},c)
  assert.equal(onEvent({type:'response.output_item.done',item:message('progress')},c),null)
  const item = message('任务','final_answer')
  item.content.push({type:'output_text',text:' 🪴'})
  const done = onEvent({type:'response.output_item.done',item},c)
  assert.equal(done.item.type,'compaction')
  assert.equal(Buffer.from(done.item.encrypted_content.slice(8),'base64').toString(),'任务 🪴')
  const end = onEvent({type:'response.completed',response:{output:[],usage:{total_tokens:100}}},c)
  assert.deepEqual(end.response.output,[done.item])
  assert.equal(end.response.usage.total_tokens,100)
})

test('no fake summary on empty response, refusal, tool result or ambiguous finals', () => {
  const c = context()
  onProvider({input:[trigger]},c)
  for (const item of [message('  ','final_answer'),{type:'function_call'},{...message('','final_answer'),content:[{type:'refusal'}]}]) {
    assert.equal(onEvent({type:'response.output_item.done',item},c),null)
  }
  assert.deepEqual(onEvent({type:'response.completed',response:{}},c).response.output,[])
  for (const text of ['first','second']) onEvent({type:'response.output_item.done',item:message(text,'final_answer')},c)
  assert.equal(onEvent({type:'response.completed',response:{}},c).response.output.length,2)
})

test('streamed blank row disappears before UI and later tools are reindexed', () => {
  const c = context()
  onProvider({input:[]},c)
  const blank = message('  ')
  for (const ev of [
    {type:'response.output_item.added',item:{...blank,content:[]}},
    {type:'response.output_text.delta',delta:'  '},
    {type:'response.output_item.done',item:blank}
  ]) assert.equal(onEvent({output_index:0,...ev},c),null)
  const tool={type:'function_call',id:'keep'}
  assert.equal(onEvent({type:'response.output_item.added',output_index:1,item:tool},c).output_index,0)
  assert.deepEqual(onEvent({type:'response.completed',response:{output:[blank,tool]}},c).response.output,[tool])
})

test('leading spaces, annotations, final and refusal messages survive', () => {
  const c = context()
  onProvider({input:[]},c)
  onEvent({type:'response.output_item.added',output_index:0,item:{...message(''),content:[]}},c)
  assert.equal(onEvent({type:'response.output_text.delta',output_index:0,delta:'    '},c),null)
  assert.equal(onEvent({type:'response.output_text.delta',output_index:0,delta:'x'},c).item.content[0].text,'    x')
  const valid = [message(' ','final_answer'),{...message(' '),content:[{type:'refusal'}]},
    {...message(' '),content:[{type:'output_text',text:' ',annotations:[{}]}]},message('text')]
  assert.deepEqual(onResponse({output:[message('\n'),...valid]},c).output,valid)
})
