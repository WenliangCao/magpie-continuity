import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {onProvider} from '../dist/middleware.js'

test('one-shot setup selects enabled GPT Responses routes, including aliases, without making writes on check', t => {
  const root = mkdtempSync(join(tmpdir(), 'continuity-test-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const dir = join(root, 'magpie')
  mkdirSync(dir)
  const save = (name, value) => writeFileSync(join(dir, name),JSON.stringify(value))
  const p = {id:'relay',models:['openai/gpt-4o','other'],responses:'http://localhost'}
  const config = {providers:[p,{...p,id:'off',off:true},{...p,id:'other',models:['other']},
    {...p,id:'already',nativeCompaction:true},{...p,id:'chat',baseAPI:'chat'}, {...p,id:'override'}]}
  save('providers.json',config)
  save('settings.json',{modelAPIs:{'override/openai/gpt-4o':'chat'}})
  save('plugins.json',{plugins:[{spec:'github:example/magpie-continuity#v1.0.0'}]})
  const out = execFileSync(process.execPath,['dist/setup.js','check'],{env:{...process.env,XDG_CONFIG_HOME:root,MAGPIE_BIN:join(dir,'nonexistent')},encoding:'utf8'})
  assert.match(out,/providers: 2\. Pending: relay\./)
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'providers.json'),'utf8')),config)
})

test('non-GPT summary fallback is limited to explicitly configured providers', () => {
  for (const field of ['textProviders','configuredProviders']) {
    const ctx = {agent:'codex',protocol:'responses',state:{},provider:{id:'mixed',model:'other'},options:{[field]:['mixed']}}
    assert.equal(onProvider({input:[]},ctx),undefined)
    assert.equal(onProvider({input:[{type:'compaction_trigger'}]},ctx).tool_choice,'auto')
    ctx.provider.id = 'elsewhere'
    assert.equal(onProvider({input:[{type:'compaction_trigger'}]},ctx),undefined)
  }
})
