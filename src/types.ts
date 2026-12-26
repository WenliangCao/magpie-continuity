/** Only the fields we inspect. Unknown wire fields survive object spreads. */
export interface Part {
  type: string
  text?: string
  annotations?: unknown[]
  logprobs?: unknown[]
}
export interface Item {
  type?: string
  id?: string
  call_id?: string
  name?: string
  role?: string
  phase?: string
  status?: string
  content?: Part[] | string
  encrypted_content?: string
  delivery?: unknown
  questions?: unknown
  moderation?: unknown
  memoryCitation?: unknown
  memory_citation?: unknown
}
export interface RequestBody {
  input?: Item[] | string
  prompt_cache_key?: string
  previous_response_id?: string
  conversation?: unknown
  tools?: unknown[]
  parallel_tool_calls?: boolean
  tool_choice?: unknown
}
export interface ResponseBody {
  id?: string
  status?: string
  output?: Item[]
}
export interface StreamEvent {
  type: string
  sequence_number?: number
  item_id?: string
  output_index?: number
  item?: Item
  delta?: string
  text?: string
  part?: Part
  response?: ResponseBody
}
export interface Options {
  maxTurns?: number
  keepTurns?: number
  filterBlanks?: boolean
  foldHistory?: boolean
  foldProviders?: string[]
  textProviders?: string[]
  configuredProviders?: string[]
  logCounts?: boolean
  port?: number
}
export interface Pending {
  start: StreamEvent
  part?: Part
  text: string
  visible?: boolean
}
export interface Summary {
  id: string
  items: Item[]
}
export interface State {
  filter?: boolean
  summary?: Summary
  pending?: Map<number, Pending>
  hidden?: Map<string, number>
  lastHidden?: number
}
export interface Context {
  state: State
  agent: string
  protocol: string
  model?: string
  provider?: {id: string, model?: string}
  options?: Options
}
