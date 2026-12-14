import { appToolName, clipInput, snippet } from '../../runtime-sdk/index.js'

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const MASO_TOOL_NAMES = {
  bash: 'Bash',
  local_bash: 'Bash',
  shell: 'Bash',
  terminal: 'Bash',
  run_command: 'Bash',
  execute_command: 'Bash',
  read_file: 'Read',
  read: 'Read',
  view_file: 'Read',
  write_file: 'Write',
  write: 'Write',
  create_file: 'Write',
  edit_file: 'Edit',
  edit: 'Edit',
  replace_file_content: 'Edit',
  multi_edit: 'Edit',
  str_replace_editor: 'Edit',
  apply_patch: 'Edit',
  grep: 'Grep',
  search_files: 'Grep',
  rg: 'Grep',
  glob: 'Glob',
  list_dir: 'LS',
  list_directory: 'LS',
  web_search: 'WebSearch',
  web_fetch: 'WebFetch',
  todo_write: 'TodoWrite',
  todo: 'TodoWrite',
}

export function mapToolName(raw) {
  if (!raw || typeof raw !== 'string') return 'Tool'
  const lower = raw.trim().toLowerCase()
  return MASO_TOOL_NAMES[lower] || appToolName(raw, MASO_TOOL_NAMES)
}

export function coerceArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return {}
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
      } catch {}
    }
    return { input: trimmed }
  }
  return {}
}

export function mapToolInput(toolName, rawArgs) {
  const args = coerceArgs(rawArgs)
  const out = { ...args }
  if (toolName === 'Bash') {
    if (!out.command && typeof out.cmd === 'string') out.command = out.cmd
    if (!out.command && typeof out.script === 'string') out.command = out.script
  } else if (toolName === 'Read' || toolName === 'Write' || toolName === 'Edit') {
    if (!out.file_path) {
      const p = out.path || out.file || out.target_file || out.filename
      if (typeof p === 'string') out.file_path = p
    }
    if (toolName === 'Edit') {
      if (out.old_string === undefined && typeof out.old_str === 'string') out.old_string = out.old_str
      if (out.old_string === undefined && typeof out.oldText === 'string') out.old_string = out.oldText
      if (out.new_string === undefined && typeof out.new_str === 'string') out.new_string = out.new_str
      if (out.new_string === undefined && typeof out.newText === 'string') out.new_string = out.newText
    }
  } else if (toolName === 'Grep' || toolName === 'Glob') {
    if (!out.pattern && typeof out.query === 'string') out.pattern = out.query
    if (!out.path && typeof out.dir === 'string') out.path = out.dir
  }
  return clipInput(out)
}

export function normalizeEffortMode(rawMode) {
  const m = String(rawMode || '').trim().toLowerCase()
  if (!m || m === 'none' || m === 'disabled' || m === 'off') return 'none'
  if (m === 'extra_high' || m === 'extra-high' || m === 'extra high') return 'xhigh'
  return EFFORT_ORDER.includes(m) ? m : ''
}

function prettyModelLabel(key, displayName) {
  const base = String(displayName || key || '').trim()
  return base || String(key || '')
}

/**
 * Builds a Persona-friendly grouped model catalog from MASO's GET /api/models response.
 * Groups `selector_variants` under their `selector_primary_key` so Persona shows a clean
 * model + effort selector while preserving exact wire-key resolution for every variant.
 */
export function buildModelCatalog(rawModels, preferredKey = 'gemini-4-neon_reasoning_xhigh') {
  const list = Array.isArray(rawModels) ? rawModels : []
  const compatible = list.filter((m) => m && typeof m === 'object' && m.key && m.compatible !== false && !m.deprecated)
  const groups = new Map() // primaryKey -> { id, name, variants: Map<effort, wireKey>, aliases: Set, contextWindow }
  const wireToGroup = new Map() // wireKey -> { model, effort, efforts }

  for (const m of compatible) {
    const primary = String(m.selector_primary_key || m.key)
    let g = groups.get(primary)
    if (!g) {
      g = {
        id: primary,
        name: prettyModelLabel(primary, primary === m.key ? m.display_name : primary),
        variants: new Map(),
        aliases: new Set([primary]),
        contextWindow: Number.isFinite(m.context_window) ? m.context_window : 0,
        recommended: Boolean(m.recommended),
      }
      groups.set(primary, g)
    }
    if (m.recommended) g.recommended = true
    if (primary === m.key && m.display_name) g.name = prettyModelLabel(primary, m.display_name)

    const variants = Array.isArray(m.selector_variants) && m.selector_variants.length
      ? m.selector_variants
      : [{ key: m.key, mode: m.selector_variant_mode || '' }]

    for (const v of variants) {
      if (!v || !v.key || v.compatible === false) continue
      const eff = normalizeEffortMode(v.mode)
      const wireKey = String(v.key)
      g.aliases.add(wireKey)
      if (eff) g.variants.set(eff, wireKey)
      else if (!g.variants.size) g.variants.set('', wireKey)
    }
  }

  const preferred = String(preferredKey || '').trim()
  const models = []

  for (const g of groups.values()) {
    const orderedEfforts = EFFORT_ORDER.filter((e) => g.variants.has(e))
    const hasVariants = orderedEfforts.length > 1
    let defaultEffort = ''
    if (hasVariants) {
      for (const [eff, wk] of g.variants.entries()) {
        if (wk === preferred) { defaultEffort = eff; break }
      }
      if (!defaultEffort) {
        if (g.variants.has('high')) defaultEffort = 'high'
        else if (g.variants.has('medium')) defaultEffort = 'medium'
        else defaultEffort = orderedEfforts[orderedEfforts.length - 1]
      }
    }
    const isDefault = Boolean(preferred) && (g.id === preferred || g.aliases.has(preferred))
    const aliases = [...g.aliases].filter((a) => a !== g.id)
    models.push({
      id: g.id,
      name: g.name,
      default: isDefault,
      ...(hasVariants ? { efforts: orderedEfforts, default_effort: defaultEffort } : { efforts: [] }),
      ...(aliases.length ? { aliases } : {}),
    })
    for (const [eff, wk] of g.variants.entries()) {
      wireToGroup.set(wk, {
        model: g.id,
        effort: hasVariants ? eff : '',
        efforts: hasVariants ? orderedEfforts : [],
      })
    }
    if (!wireToGroup.has(g.id)) {
      wireToGroup.set(g.id, {
        model: g.id,
        effort: hasVariants ? defaultEffort : '',
        efforts: hasVariants ? orderedEfforts : [],
      })
    }
  }

  // Fallback default if preferredKey wasn't in catalog
  if (models.length && !models.some((m) => m.default)) {
    const rec = models.find((m) => m.id === 'gemini-4-neon') || models[0]
    rec.default = true
  }

  return { models, groups, wireToGroup }
}

/**
 * Resolves a Persona (model, effort) choice back to a concrete MASO wire key.
 */
export function resolveWireModel(catalog, model, effort) {
  const m = String(model || '').trim()
  const e = normalizeEffortMode(effort)
  if (!catalog) return m
  // If user passed an exact wire key without overriding effort, keep it.
  if (m && catalog.wireToGroup.has(m) && !effort) return m
  const groupId = catalog.wireToGroup.get(m)?.model || m
  const g = catalog.groups.get(groupId)
  if (g) {
    if (effort && e && g.variants.has(e)) return g.variants.get(e)
    // If m itself is already a concrete variant key, return it unless effort requested otherwise.
    if ([...g.variants.values()].includes(m)) return m
    const entry = catalog.models.find((x) => x.id === g.id)
    if (entry?.default_effort && g.variants.has(entry.default_effort)) return g.variants.get(entry.default_effort)
    return g.variants.values().next().value || g.id
  }
  return m
}

export function splitWireModel(catalog, wireKey) {
  const k = String(wireKey || '').trim()
  if (!k) return { model: '', effort: '', efforts: [] }
  const hit = catalog?.wireToGroup?.get(k)
  if (hit) return hit
  return { model: k, effort: '', efforts: [] }
}

export function extractMessageText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text
          if (typeof part.content === 'string') return part.content
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

function isHiddenHistoryMessage(msg, { isRaw = false } = {}) {
  if (!msg || typeof msg !== 'object') return true
  if (msg.hidden === true || msg.internal === true) return true
  const role = String(msg.role || msg.type || '').toLowerCase()
  if (role === 'system' || role === 'developer') return true
  if (isRaw && (msg.is_compaction || msg.is_summary || msg.source === 'system')) return true
  return false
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

export function historyToTranscript(messages, { isRaw = false } = {}) {
  const state = blankTranscript()
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (isHiddenHistoryMessage(msg, { isRaw })) continue
    const role = String(msg.role || msg.type || '').toLowerCase()
    const ts = typeof msg.timestamp === 'string'
      ? msg.timestamp
      : Number.isFinite(msg.timestamp)
        ? new Date(msg.timestamp > 1e12 ? msg.timestamp : msg.timestamp * 1000).toISOString()
        : new Date().toISOString()

    if (role === 'user') {
      const text = extractMessageText(msg.content).trim()
      if (!text) continue
      state.segment = null
      pushItem(state, { role: 'user', kind: 'text', text, ts })
      state.lastText = ''
      continue
    }

    if (role === 'assistant' || role === 'agent') {
      const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : ''
      if (reasoning.trim()) {
        state.segment = null
        pushItem(state, { role: 'assistant', kind: 'thinking', text: reasoning, ts })
      }
      const text = extractMessageText(msg.content)
      if (text.trim()) {
        state.segment = null
        pushItem(state, { role: 'assistant', kind: 'text', text, ts })
        state.lastText = snippet(text)
      }
      if (Array.isArray(msg.tool_calls)) {
        for (let i = 0; i < msg.tool_calls.length; i++) {
          const tc = msg.tool_calls[i]
          if (!tc || typeof tc !== 'object') continue
          const tcId = String(tc.id || tc.tool_call_id || `hist-tc-${state.items.length}-${i}`)
          const rawName = tc.tool || tc.name || tc.function?.name || 'Tool'
          const name = mapToolName(rawName)
          const rawArgs = tc.args !== undefined ? tc.args : tc.function?.arguments
          const input = mapToolInput(name, rawArgs)
          state.tools.set(tcId, { name, input })
          state.segment = null
          pushItem(state, { role: 'assistant', kind: 'tool_use', tool_use_id: tcId, tool_name: name, tool_input: input, ts })
        }
      }
      continue
    }

    if (role === 'tool') {
      const tcId = String(msg.tool_call_id || '').trim()
      if (!tcId) continue
      let output = msg.output !== undefined && msg.output !== null ? msg.output : extractMessageText(msg.content)
      if (typeof output !== 'string') output = JSON.stringify(output ?? '')
      const meta = (msg.meta && typeof msg.meta === 'object') ? msg.meta : msg.extra?._tool_meta
      const isError = msg.success === false || msg.is_error === true || meta?.success === false
      state.results.add(tcId)
      state.segment = null
      pushItem(state, { role: 'user', kind: 'tool_result', tool_use_id: tcId, text: output, is_error: Boolean(isError), ts })
    }
  }
  return state
}
