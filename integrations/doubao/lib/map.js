import { appToolName, clipInput, snippet } from '../../runtime-sdk/index.js'

export const DEFAULT_DOUBAO_MODEL = 'Auto'
export const DEFAULT_DOUBAO_MODEL_ID = '9'
export const DEFAULT_DOUBAO_EFFORT = 'high'
export const DOUBAO_NO_PROXY_DOMAINS = ['doubao.com', '.doubao.com', 'byteimg.com', '.byteimg.com']
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const DOUBAO_TOOL_NAMES = {
  bash: 'Bash',
  shell: 'Bash',
  run_command: 'Bash',
  execute_command: 'Bash',
  terminal: 'Bash',
  read_file: 'Read',
  read: 'Read',
  write_file: 'Write',
  write: 'Write',
  edit_file: 'Edit',
  edit: 'Edit',
  apply_patch: 'Edit',
  grep: 'Grep',
  search_files: 'Grep',
  glob: 'Glob',
  list_directory: 'LS',
  web_search: 'WebSearch',
  web_fetch: 'WebFetch',
  todo_write: 'TodoWrite',
}

export function mergeNoProxy(cur, extra = DOUBAO_NO_PROXY_DOMAINS) {
  const seen = new Set()
  const out = []
  const add = (raw) => {
    for (const part of String(raw || '').split(',')) {
      const p = part.trim()
      if (!p) continue
      const low = p.toLowerCase()
      if (seen.has(low)) continue
      seen.add(low)
      out.push(p)
    }
  }
  add(cur)
  for (const d of extra) add(d)
  return out.join(',')
}

export function doubaoEnv(base = process.env) {
  const env = { ...base, DOUBAO_CLI_NO_UPDATE_CHECK: '1' }
  const curLower = env.no_proxy || ''
  const curUpper = env.NO_PROXY || ''
  env.no_proxy = mergeNoProxy(curLower || curUpper)
  env.NO_PROXY = mergeNoProxy(curUpper || curLower)
  return env
}

export function personaModeToDoubao(mode) {
  switch (mode) {
    case 'bypassPermissions': return 'bypass_permissions'
    case 'auto': return 'auto'
    case 'plan': return 'plan'
    default: return 'default'
  }
}

export function buildDoubaoAcpArgs({ cwd, model, effort, permissionMode } = {}) {
  const args = ['acp', 'serve']
  if (permissionMode === 'bypassPermissions') {
    args.push('-y')
  } else {
    args.push('--permission-mode', personaModeToDoubao(permissionMode))
  }
  const m = String(model || '').trim() || DEFAULT_DOUBAO_MODEL
  let e = String(effort || '').trim()
  if (!e && (m.toLowerCase() === DEFAULT_DOUBAO_MODEL.toLowerCase() || m === DEFAULT_DOUBAO_MODEL_ID)) {
    e = DEFAULT_DOUBAO_EFFORT
  }
  if (m) args.push('--model', m)
  if (e) args.push('--effort', e)
  if (cwd) args.push('-C', cwd)
  return args
}

export function parseDoubaoModels(rawText) {
  const text = String(rawText || '').trim()
  if (!text) return null
  const tryDecode = (chunk) => {
    try {
      const env = JSON.parse(chunk)
      if (!env || typeof env !== 'object') return null
      if (env.is_error === true) return null
      const list = Array.isArray(env.result?.models)
        ? env.result.models
        : Array.isArray(env.models)
          ? env.models
          : Array.isArray(env)
            ? env
            : null
      if (!list || !list.length) return null
      return list
    } catch {
      return null
    }
  }
  let rawModels = tryDecode(text)
  if (!rawModels) {
    const lines = text.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i].trim()
      if (l.startsWith('{') || l.startsWith('[')) {
        rawModels = tryDecode(l)
        if (rawModels) break
      }
    }
  }
  if (!rawModels) return null

  const seen = new Set()
  const models = []
  for (const m of rawModels) {
    if (!m || typeof m !== 'object') continue
    const id = String(m.id || m.modelId || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = String(m.name || m.display_name || id).trim()
    const rawEfforts = Array.isArray(m.efforts) ? m.efforts : []
    const efforts = rawEfforts
      .map((e) => String(e || '').trim().toLowerCase())
      .filter((e) => e && EFFORT_ORDER.includes(e))
    const orderedEfforts = EFFORT_ORDER.filter((e) => efforts.includes(e))
    const defaultEffort = String(m.default_effort || '').trim().toLowerCase()
    const isDefault = m.is_default === true
    models.push({
      id,
      name,
      default: isDefault,
      efforts: orderedEfforts,
      ...(defaultEffort && orderedEfforts.includes(defaultEffort) ? { default_effort: defaultEffort } : {}),
      ...(name && name !== id ? { aliases: [name] } : {}),
    })
  }
  if (models.length && !models.some((m) => m.default)) {
    const auto = models.find((m) => m.id === DEFAULT_DOUBAO_MODEL_ID || m.name.toLowerCase() === 'auto') || models[0]
    auto.default = true
  }
  return models
}

export function fallbackDoubaoModels() {
  return [
    {
      id: DEFAULT_DOUBAO_MODEL,
      name: 'Auto',
      default: true,
      efforts: ['low', 'medium', 'high'],
      default_effort: DEFAULT_DOUBAO_EFFORT,
      aliases: [DEFAULT_DOUBAO_MODEL_ID],
    },
  ]
}

export function mapToolName(raw) {
  if (!raw || typeof raw !== 'string') return 'Tool'
  const low = raw.trim().toLowerCase()
  return DOUBAO_TOOL_NAMES[low] || appToolName(raw, DOUBAO_TOOL_NAMES)
}

export function mapToolInput(toolName, rawInput) {
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? { ...rawInput } : {}
  if (toolName === 'Bash' && !input.command && typeof input.cmd === 'string') input.command = input.cmd
  if ((toolName === 'Read' || toolName === 'Write' || toolName === 'Edit') && !input.file_path) {
    const p = input.path || input.file || input.target_file
    if (typeof p === 'string') input.file_path = p
  }
  return clipInput(input)
}

export function extractContentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'content' && typeof b.content?.text === 'string') parts.push(b.content.text)
    else if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
    else if (b.type === 'diff') {
      const head = b.path ? `--- ${b.path}\n` : ''
      if (typeof b.unifiedDiff === 'string' && b.unifiedDiff) parts.push(`${head}${b.unifiedDiff}`)
      else if (typeof b.newText === 'string') parts.push(`${head}${b.newText}`)
    }
  }
  return parts.filter(Boolean).join('\n')
}

export function blankTranscript() {
  return {
    items: [],
    tools: new Map(),
    results: new Set(),
    segment: null,
    lastText: '',
    rev: 0,
  }
}

export function pushItem(state, item) {
  const seq = state.items.length + 1
  const value = { id: `${seq}#0`, seq, ts: new Date().toISOString(), ...item }
  state.items.push(value)
  state.rev++
  return value
}

export function applyAcpUpdate(state, update, { replay = false } = {}) {
  if (!update || typeof update !== 'object') return null
  const type = update.sessionUpdate

  if (type === 'agent_message_chunk' || type === 'agent_thought_chunk' || type === 'user_message_chunk') {
    const role = type === 'user_message_chunk' ? 'user' : 'assistant'
    const kind = type === 'agent_thought_chunk' ? 'thinking' : 'text'
    const text = update.content?.type === 'text' ? String(update.content.text || '') : ''
    if (!text) return null
    if (role === 'user') {
      if (!replay && state.echoText === text.trim()) return null
      state.segment = null
      pushItem(state, { role: 'user', kind: 'text', text })
      state.lastText = ''
      return 'user'
    }
    if (state.segment?.role === role && state.segment.kind === kind) {
      state.segment.text += text
      state.rev++
    } else {
      state.segment = pushItem(state, { role, kind, text })
    }
    if (kind === 'text') state.lastText = snippet(state.segment.text)
    return kind
  }

  if (type === 'tool_call') {
    state.segment = null
    const tcId = String(update.toolCallId || `tc-${state.items.length + 1}`)
    const title = String(update.title || update.kind || 'Tool')
    // Ignore Doubao's transient placeholder tool call until real tool info arrives
    if (title === '继续处理任务中' && !update.rawInput) {
      state.tools.set(tcId, { placeholder: true, title })
      return null
    }
    const name = mapToolName(title)
    const input = mapToolInput(name, update.rawInput)
    state.tools.set(tcId, { name, input, title })
    pushItem(state, { role: 'assistant', kind: 'tool_use', tool_use_id: tcId, tool_name: name, tool_input: input })
    return 'tool_call'
  }

  if (type === 'tool_call_update') {
    state.segment = null
    const tcId = String(update.toolCallId || '')
    if (!tcId) return null
    const prev = state.tools.get(tcId)
    if (prev?.placeholder && update.title && update.title !== '继续处理任务中') {
      const name = mapToolName(update.title)
      const input = mapToolInput(name, update.rawInput)
      state.tools.set(tcId, { name, input, title: update.title })
      pushItem(state, { role: 'assistant', kind: 'tool_use', tool_use_id: tcId, tool_name: name, tool_input: input })
    }
    const status = String(update.status || '').toLowerCase()
    if ((status === 'completed' || status === 'failed') && !state.results.has(tcId)) {
      if (prev?.placeholder && !update.rawOutput && !update.content) return null
      state.results.add(tcId)
      const contentStr = extractContentText(update.content)
      const rawOut = typeof update.rawOutput === 'string'
        ? update.rawOutput
        : update.rawOutput !== undefined && update.rawOutput !== null
          ? JSON.stringify(update.rawOutput)
          : ''
      pushItem(state, {
        role: 'user',
        kind: 'tool_result',
        tool_use_id: tcId,
        text: contentStr || rawOut,
        is_error: status === 'failed',
      })
      return 'tool_result'
    }
    return null
  }

  return null
}
