import {performance} from 'node:perf_hooks'
import {onEvent, onProvider} from '../dist/middleware.js'

const context = () => ({agent: 'codex', protocol: 'responses', provider: {id: 'test', model: 'gpt-4o'}, state: {}})
function measure(label, count, fn) {
  for (let i = 0; i < 100; i++) fn()
  const times = []
  for (let round = 0; round < 25; round++) {
    const start = performance.now()
    for (let i = 0; i < count; i++) fn()
    times.push((performance.now() - start) * 1000 / count)
  }
  times.sort((a,b) => a-b)
  console.log(`${label} · median ${times[12].toFixed(2)} µs · p95 ${times[23].toFixed(2)} µs per batch item`)
}
for (const n of [5, 105, 396, 5000]) {
  const input = [{role: 'user', content: 'first'}]
  for (let i=0; i<n; i++) {
    const call_id = String(i)
    input.push({type:'function_call', name:'example', call_id}, {type:'function_call_output',call_id,output:'x'.repeat(820)})
  }
  const body = {input}
  measure(`${n} calls`, Math.max(5, Math.ceil(10000/n)), () => onProvider(body,context()))
}
const added = {type:'response.output_item.added',output_index:0,item:{id:'a',type:'message',role:'assistant',content:[]}}
const delta = {type:'response.output_text.delta',output_index:0,item_id:'a',delta:'text'}
measure('one stream with 512 chunks', 200, () => {
  const c = context()
  onProvider({input:[]},c)
  onEvent(added,c)
  for (let i=0;i<512;i++) onEvent(delta,c)
})
