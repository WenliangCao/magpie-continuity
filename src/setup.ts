// Optional one-shot CLI. The gateway middleware never imports this module.
import {execFileSync} from 'node:child_process'
import {existsSync, readFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {
  configDir,
  discoverAllTargets,
  eligibleProviders,
  mergeFoldProviders,
  probeProviders,
  resolveApiKey,
  resolveGateway,
  type NativeCompactionResult,
  type ProbeResult,
  type ProbeTarget,
  type ProviderEntry,
  type StepResult,
} from './probe.js'
import type {Options} from './types.js'

export interface PluginEntry {
  spec: string
  off?: boolean
  options?: Options
}

interface Report {
  middleware?: Record<string, {hooks?: string[], failures?: number}>
}

const mac = '/Applications/magpie.app/Contents/MacOS/magpie'

function magpieBin(): string {
  return process.env.MAGPIE_BIN || (existsSync(mac) ? mac : 'magpie')
}

function readJson<T>(dir: string, file: string): T {
  return JSON.parse(readFileSync(join(dir, file), 'utf8')) as T
}

export function runMagpie(...args: string[]): string {
  try {
    return execFileSync(magpieBin(), args, {encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe']})
  } catch {
    throw Error(`Magpie ${args[0]} ${args[1]} failed. Check MAGPIE_BIN and the Magpie log.`)
  }
}

export function findPlugin(dir = configDir()): PluginEntry {
  const entries = readJson<{plugins: PluginEntry[]}>(dir, 'plugins.json').plugins
  const matches = entries.filter(p => /(?:^|[/\\])magpie-continuity(?:\.git)?(?:#.*)?$/.test(p.spec))
  const plugin = matches[0]
  if (!plugin || matches.length !== 1) throw Error('Expected one installation of magpie-continuity. Check magpie plugin list.')
  return plugin
}

export function writePluginOptions(spec: string, opts: Options): void {
  const payload = Object.keys(opts).length ? JSON.stringify(opts) : 'off'
  runMagpie('plugin', 'options', spec, payload)
}

function providers(dir: string): ProviderEntry[] {
  return readJson<{providers: ProviderEntry[]}>(dir, 'providers.json').providers
}

function ids(value: unknown): string[] {
  if (value == null) return []
  if (!Array.isArray(value) || !value.every(v => typeof v === 'string')) throw Error('Expected a provider ID list in plugin options.')
  return value
}

interface CliFlags {
  apply: boolean
  json: boolean
  turns?: number
  gateway?: string
  apiKey?: string
  providers?: string[]
}

function parseFlags(args: string[]): CliFlags {
  const flags: CliFlags = {apply: false, json: false}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--apply') flags.apply = true
    else if (arg === '--json') flags.json = true
    else if (arg === '--turns' && args[i + 1]) flags.turns = Number(args[++i])
    else if (arg === '--gateway' && args[i + 1]) flags.gateway = args[++i]
    else if (arg === '--api-key' && args[i + 1]) flags.apiKey = args[++i]
    else if ((arg === '--provider' || arg === '--providers') && args[i + 1]) {
      const list = (args[++i] || '').split(',').map(s => s.trim()).filter(Boolean)
      flags.providers = [...(flags.providers || []), ...list]
    } else if (arg?.startsWith('-')) {
      throw Error(`Unknown option: ${arg}`)
    }
  }
  return flags
}

function formatStep(step: StepResult | undefined, expectRecall = false): string {
  if (!step) return '-'
  if (step.ok) {
    if (expectRecall) return step.recalled ? `OK (${step.ms}ms)` : `TRUNCATED (${step.ms}ms)`
    return `OK (${step.ms}ms)`
  }
  if (step.turnLimitError) return `400 TURN_LIMIT (${step.ms}ms)`
  return step.status ? `ERR ${step.status} (${step.ms}ms)` : `ERR (${step.ms}ms)`
}

function formatCompact(nc: NativeCompactionResult | undefined): string {
  if (!nc) return '-'
  switch (nc.verdict) {
    case 'supported': return `NATIVE_OK (${nc.ms}ms)`
    case 'magpie_summary': return 'MAGPIE_ONLY'
    case 'replay_failed': return 'REPLAY_FAIL'
    case 'unsupported': return nc.status ? `NO (${nc.status})` : 'NO'
    case 'unknown': return 'UNKNOWN'
  }
}

function formatVerdict(r: ProbeResult): string {
  switch (r.verdict) {
    case 'capped': return 'CAPPED (+ fold)'
    case 'truncated': return 'TRUNCATED (+ fold)'
    case 'uncapped': return 'UNCAPPED (- skip)'
    case 'auth_error': return 'AUTH_ERROR (? keep)'
    case 'unavailable': return 'UNAVAILABLE (? keep)'
  }
}

async function runProbe(dir: string, flags: CliFlags): Promise<void> {
  const gateway = resolveGateway(dir, flags.gateway)
  const apiKey = resolveApiKey(flags.apiKey)
  let plugin: PluginEntry | undefined
  try {
    plugin = findPlugin(dir)
  } catch (err) {
    if (flags.apply) throw err
  }

  let targets: ProbeTarget[] = await discoverAllTargets(dir, gateway, apiKey)
  if (flags.providers?.length) {
    const wanted = new Set(flags.providers)
    targets = targets.filter(t => wanted.has(t.providerId))
  }
  if (!targets.length) {
    console.log('No eligible GPT Responses providers found to probe.')
    return
  }

  const turns = flags.turns ?? 105
  if (!flags.json) {
    console.log(`Probing ${targets.length} GPT Responses provider(s) at ${turns} turns via ${gateway}…`)
  }
  const results = await probeProviders(targets, {gateway, apiKey, turns})
  const existing = plugin?.options?.foldProviders
  const recommended = mergeFoldProviders(existing, results)

  if (flags.json) {
    console.log(JSON.stringify({gateway, turns, existingFoldProviders: existing ?? null, recommendedFoldProviders: recommended, results}, null, 2))
  } else {
    for (const r of results) {
      console.log(
        `  ${r.providerId.padEnd(14)} ${r.fullModel.padEnd(28)} | 1-turn: ${formatStep(r.live).padEnd(16)} | ${r.turns}-msg: ${formatStep(r.messages, true).padEnd(21)} | ${r.turns}-tool: ${formatStep(r.tools, true).padEnd(18)} | compact: ${formatCompact(r.nativeCompaction).padEnd(16)} | ${formatVerdict(r)}`
      )
      if (r.verdict !== 'uncapped') {
        console.log(`    ↳ ${r.reason}`)
      }
      if (r.nativeCompaction && r.nativeCompaction.verdict !== 'unknown') {
        console.log(`    ↳ compact: ${r.nativeCompaction.reason}`)
      }
    }
    console.log(`\nRecommended foldProviders: ${JSON.stringify(recommended)}`)
  }

  if (flags.apply) {
    if (!plugin) throw Error('Expected one installation of magpie-continuity to apply foldProviders.')
    const nextOpts: Options = {...plugin.options, foldProviders: recommended}
    writePluginOptions(plugin.spec, nextOpts)
    if (!flags.json) {
      console.log(`Applied foldProviders to ${plugin.spec}: ${JSON.stringify(recommended)}`)
    }
  } else if (!flags.json) {
    console.log('Run with --apply to save foldProviders to Magpie plugin options.')
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const action = argv[0] || 'check'
  const flags = parseFlags(argv.slice(1))
  const dir = configDir()

  if (action === 'probe') {
    await runProbe(dir, flags)
    return
  }
  if (!['check', 'apply', 'restore'].includes(action)) {
    throw Error('Usage: node dist/setup.js [check|probe|apply|restore] [--apply] [--turns N] [--provider id1,id2] [--json]')
  }

  const plugin = findPlugin(dir)
  const opts: Options = {...plugin.options}
  const managed = new Set(ids(opts.configuredProviders))
  const available = providers(dir)
  const eligible = eligibleProviders(dir)
  const pending = eligible.filter(p => !p.nativeCompaction)
  console.log(`GPT Responses providers: ${eligible.length}. Pending: ${pending.map(p => p.id).join(', ') || 'none'}.`)
  if (Array.isArray(opts.foldProviders)) {
    console.log(`Fold scope (foldProviders): ${opts.foldProviders.length ? opts.foldProviders.join(', ') : 'none (0 providers)'}.`)
  } else if (opts.foldHistory === false) {
    console.log('Fold scope: disabled (foldHistory=false).')
  } else {
    console.log('Fold scope: all GPT providers (run "node dist/setup.js probe --apply" to fold only turn-capped providers).')
  }

  if (action === 'check') return

  const apply = action === 'apply'
  if (apply) {
    const status = (JSON.parse(runMagpie('plugin', 'list', '--json')) as Report).middleware?.[plugin.spec]
    if (plugin.off || status?.failures || !['onProvider', 'onEvent', 'onResponse'].every(k => status?.hooks?.includes(k))) {
      throw Error('Enable Continuity and verify that it loaded before changing compaction.')
    }
    if (!pending.length) return
    for (const p of pending) managed.add(p.id)
    // Save the fallback before switching a mixed provider. Configured IDs also
    // carry the fallback, keeping manually configured textProviders untouched.
    opts.configuredProviders = [...managed].sort()
    writePluginOptions(plugin.spec, opts)
  } else if (!managed.size) return

  const targets = apply ? pending : available.filter(p => managed.has(p.id) && p.nativeCompaction)
  for (const {id} of targets) {
    const mode = apply ? 'native' : 'magpie'
    runMagpie('provider', 'set', id, 'compaction=' + mode)
    const current = providers(dir).find(p => p.id === id)
    if (!current || Boolean(current.nativeCompaction) !== apply) throw Error(`Could not verify provider ${id}. Run check before retrying.`)
    console.log(`${id} → ${mode}`)
  }
  if (!apply) {
    delete opts.configuredProviders
    writePluginOptions(plugin.spec, opts)
  }
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntry) {
  main().catch(err => {
    console.error(err instanceof SyntaxError ? 'Invalid JSON in Magpie configuration.' : err instanceof Error ? err.message : 'Setup failed.')
    process.exitCode = 1
  })
}
