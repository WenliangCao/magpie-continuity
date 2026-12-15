// Optional one-shot CLI. The gateway entry point never imports this module.
import {execFileSync} from 'node:child_process'
import {existsSync, readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {isGPT} from './model.js'
import type {Options} from './types.js'

interface Provider {
  id: string
  off?: boolean
  models?: string[]
  baseAPI?: string
  responses?: string
  nativeCompaction?: boolean
}
interface Plugin {
  spec: string
  off?: boolean
  options?: Options
}
interface Report {
  middleware?: Record<string, {hooks?: string[], failures?: number}>
}

const base = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie')
const mac = '/Applications/magpie.app/Contents/MacOS/magpie'
const command = process.env.MAGPIE_BIN || (existsSync(mac) ? mac : 'magpie')

function read<T>(file: string): T {
  return JSON.parse(readFileSync(join(base, file), 'utf8')) as T
}
function run(...args: string[]): string {
  try {
    return execFileSync(command, args, {encoding: 'utf8', timeout: 30000, stdio: ['ignore','pipe','pipe']})
  } catch {
    throw Error(`Magpie ${args[0]} ${args[1]} failed. Check MAGPIE_BIN and the Magpie log.`)
  }
}
function providers(): Provider[] {
  return read<{providers: Provider[]}>('providers.json').providers
}
function ids(value: unknown): string[] {
  if (value == null) return []
  if (!Array.isArray(value) || !value.every(v => typeof v === 'string')) throw Error('Expected a provider ID list in plugin options.')
  return value
}
function main(action: string): void {
  if (!['check','apply','restore'].includes(action)) throw Error('Usage: node dist/setup.js [check|apply|restore]')
  const entries = read<{plugins: Plugin[]}>('plugins.json').plugins
  const matches = entries.filter(p => /(?:^|[/\\])magpie-continuity(?:\.git)?(?:#.*)?$/.test(p.spec))
  const plugin = matches[0]
  if (!plugin || matches.length !== 1) throw Error('Expected one installation of magpie-continuity. Check magpie plugin list.')
  const opts = {...plugin.options}
  const managed = new Set(ids(opts.configuredProviders))
  const available = providers()
  const routes = existsSync(join(base,'settings.json')) ? read<{modelAPIs?: Record<string,string>}>('settings.json').modelAPIs : undefined
  const eligible = available.filter(p => !p.off && p.responses && (!p.baseAPI || p.baseAPI === 'responses') &&
    p.models?.some(m => typeof m === 'string' && isGPT(m) && ['auto','responses'].includes(routes?.[`${p.id}/${m}`] || 'auto')))
  const pending = eligible.filter(p => !p.nativeCompaction)
  console.log(`GPT Responses providers: ${eligible.length}. Pending: ${pending.map(p => p.id).join(', ') || 'none'}.`)
  if (action === 'check') return
  const write = () => run('plugin', 'options', plugin.spec, Object.keys(opts).length ? JSON.stringify(opts) : 'off')
  const apply = action === 'apply'
  if (apply) {
    const status = (JSON.parse(run('plugin','list','--json')) as Report).middleware?.[plugin.spec]
    if (plugin.off || status?.failures || !['onProvider','onEvent','onResponse'].every(k => status?.hooks?.includes(k))) {
      throw Error('Enable Continuity and verify that it loaded before changing compaction.')
    }
    if (!pending.length) return
    for (const p of pending) managed.add(p.id)
    // Save the fallback before switching a mixed provider. Configured IDs also
    // carry the fallback, keeping manually configured textProviders untouched.
    opts.configuredProviders = [...managed].sort()
    write()
  } else if (!managed.size) return
  const targets = apply ? pending : available.filter(p => managed.has(p.id) && p.nativeCompaction)
  for (const {id} of targets) {
    const mode = apply ? 'native' : 'magpie'
    run('provider', 'set', id, 'compaction=' + mode)
    const current = providers().find(p => p.id === id)
    if (!current || Boolean(current.nativeCompaction) !== apply) throw Error(`Could not verify provider ${id}. Run check before retrying.`)
    console.log(`${id} → ${mode}`)
  }
  if (!apply) {
    delete opts.configuredProviders
    write()
  }
}

try {
  main(process.argv[2] || 'check')
} catch (err) {
  console.error(err instanceof SyntaxError ? 'Invalid JSON in Magpie configuration.' : err instanceof Error ? err.message : 'Setup failed.')
  process.exitCode = 1
}
