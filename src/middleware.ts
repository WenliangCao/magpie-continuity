import {fold} from './history.js'
import {isGPT} from './model.js'
import {cleanOutput, progress} from './progress.js'
import {startSummary, compactEvent, compactResponse} from './compact.js'
import type {Context, RequestBody, ResponseBody, StreamEvent} from './types.js'

export function onProvider(body: RequestBody, ctx: Context): RequestBody | undefined {
  // A retry can select a different provider and a different model family.
  const {state, provider, options = {}} = ctx
  state.filter = false
  state.summary = undefined
  state.hidden = undefined
  state.pending = undefined
  if (ctx.agent !== 'codex' || ctx.protocol !== 'responses') return
  const gpt = isGPT(provider?.model || ctx.model || '')
  state.filter = gpt && options.filterBlanks !== false
  if (!Array.isArray(body?.input)) return
  const trigger = body.input.at(-1)?.type === 'compaction_trigger'
  if (!gpt) {
    if (!trigger || !provider) return
    const match = (ids?: string[]) => Array.isArray(ids) && ids.includes(provider.id)
    if (!match(options.textProviders) && !match(options.configuredProviders)) return
  }
  const shorter = gpt && options.foldHistory !== false ? fold(body, options) : undefined
  if (!trigger) return shorter
  state.summary = {id: 'cmp_continuity', items: []}
  return startSummary(shorter || body, gpt)
}

export function onEvent(event: StreamEvent, ctx: Context): StreamEvent | null | undefined {
  const {state} = ctx
  if (state.summary) return compactEvent(event, state.summary)
  if (state.filter) return progress(event, state)
}

export function onResponse(body: ResponseBody, ctx: Context): ResponseBody | undefined {
  if (ctx.state.summary) return compactResponse(body)
  if (ctx.state.filter) return cleanOutput(body)
}
