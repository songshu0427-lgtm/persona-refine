import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createRuntime, interactionId, page, RpcError, snippet, summaryOf } from '../../runtime-sdk/index.js'
import { contextWrapped } from '../../runtime-sdk/lib/compat.js'
import { stateDir } from '../../runtime-sdk/lib/identity.js'
import { MasoClient, MasoHttpError, redactTokens } from './client.js'
import {
  blankTranscript,
  buildModelCatalog,
  historyToTranscript,
  mapToolInput,
  mapToolName,
  pushItem,
  resolveWireModel,
  splitWireModel,
} from './map.js'

export const RUNTIME_ID = 'maso'
export const PREFIX = 'maso-'
const DEFAULT_MODEL = 'gemini-4-neon_reasoning_xhigh'
const PERMISSION_MODES = ['default', 'bypassPermissions']
const MAX_SAVED_PREFS = 500
const WATCH_POLL_MS = 3000

const ERROR_STOP_REASONS = new Set([
  'error', 'failed', 'failure', 'exception',
  'agent_not_ready', 'not_ready', 'llm_error', 'config_error',
  'unconfigured', 'unauthorized', 'auth_error',
])

function toPersonaId(rawSid) {
  return rawSid.startsWith(PREFIX) ? rawSid : `${PREFIX}${rawSid}`
}

function toRawId(personaId) {
  return personaId.startsWith(PREFIX) ? personaId.slice(PREFIX.length) : personaId
}

function toIsoTime(ts) {
  if (typeof ts === 'string' && ts) return ts
  if (Number.isFinite(ts) && ts > 0) {
    return new Date(ts > 1e12 ? ts : ts * 1000).toISOString()
  }
  return new Date().toISOString()
}

function isInternalMasterSession(entry) {
  const sid = String(entry?.session_id || '')
  if (!sid) return true
  if (sid === 'master' || sid.startsWith('workspace:') || sid.startsWith('feishu:')) return true
  if (entry.archived === true) return true
  if (entry.parent_session_id) return true
  return false
}

export function createMasoRuntime(options = {}) {
  const home = options.home || homedir()
  const launcher = options.launcher || 'maso'
  const displayName = (typeof options.displayName === 'string' && options.displayName.trim()) ? options.displayName.trim() : 'MASO'
  const defaultModel = options.model || process.env.MASO_MODEL || DEFAULT_MODEL
  const defaultEffort = options.effort || ''
  const defaultPermissionMode = PERMISSION_MODES.includes(options.permissionMode) ? options.permissionMode : 'default'
  const includeExisting = options.includeExisting !== false
  const injectMemory = options.injectMemory === true
  const allowAssistant = options.assistant === true
  const log = options.log || (() => {})

  const client = options.client || new MasoClient({
    baseUrl: options.baseUrl || process.env.MASO_BASE_URL || '',
    ...(Array.isArray(options.candidates) ? { candidates: options.candidates } : {}),
  })

  const prefsFile = options.prefsFile || join(stateDir(home), 'maso-session-prefs.json')
  const sessionPrefs = new Map() // rawSid -> { model?, effort?, permissionMode?, title?, updatedAt }

  function loadPrefs() {
    try {
      if (!existsSync(prefsFile)) return
      const parsed = JSON.parse(readFileSync(prefsFile, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [sid, entry] of Object.entries(parsed)) {
        if (!sid || !entry || typeof entry !== 'object') continue
        sessionPrefs.set(sid, {
          ...(typeof entry.model === 'string' && entry.model ? { model: entry.model } : {}),
          ...(typeof entry.effort === 'string' && entry.effort ? { effort: entry.effort } : {}),
          ...(PERMISSION_MODES.includes(entry.permissionMode) ? { permissionMode: entry.permissionMode } : {}),
          ...(typeof entry.title === 'string' && entry.title ? { title: entry.title } : {}),
          updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
        })
      }
    } catch (err) {
      log(`maso prefs load error: ${err.message}`)
    }
  }

  function savePref(rawSid, patch) {
    if (!rawSid || !patch) return
    const cur = sessionPrefs.get(rawSid) || {}
    const next = { ...cur, ...patch, updatedAt: Date.now() }
    sessionPrefs.set(rawSid, next)
    try {
      const dir = join(prefsFile, '..')
      mkdirSync(dir, { recursive: true })
      const entries = [...sessionPrefs.entries()]
        .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
        .slice(0, MAX_SAVED_PREFS)
      if (entries.length < sessionPrefs.size) {
        sessionPrefs.clear()
        for (const [k, v] of entries) sessionPrefs.set(k, v)
      }
      const tmp = `${prefsFile}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries), null, 2), { mode: 0o600 })
      renameSync(tmp, prefsFile)
    } catch (err) {
      log(`maso prefs save error: ${err.message}`)
    }
  }

  loadPrefs()

  let catalog = buildModelCatalog([], defaultModel)
  let catalogAt = 0
  let catalogFlight = null
  const sessions = new Map() // personaId -> SessionState
  const hiddenSessions = new Set() // rawSid explicitly closed
  const watchTimers = new Map() // personaId -> interval
  let lastScanAt = 0
  let scanning = null
  let stopped = false

  function launcherEntry() {
    const def = catalog.models.find((m) => m.default) || catalog.models[0]
    return {
      name: launcher,
      agent: RUNTIME_ID,
      display_name: displayName,
      auto_accept: true,
      permission_modes: [...PERMISSION_MODES],
      ...(def ? { model: def.id } : { model: defaultModel }),
      models: catalog.models,
    }
  }

  const rt = createRuntime(
    { listSessions, items, cursor, item, start, send, interrupt, rename, close, models, modes, check, watchChanged },
    {
      runtime: RUNTIME_ID,
      name: displayName,
      agent: RUNTIME_ID,
      launcher,
      launcherModel: defaultModel,
      launchers: [launcherEntry()],
      assistant: allowAssistant,
      answerFirst: 'phone',
      modelSwitch: true,
      socketPath: options.socketPath,
      connect: options.connect,
      listen: options.listen,
      token: options.token,
      log,
      refreshMs: options.refreshMs ?? 15_000,
      pushDelayMs: options.pushDelayMs ?? 80,
      retryMs: options.retryMs,
    },
  )

  function ensureState(rawSid, init = {}) {
    const id = toPersonaId(rawSid)
    let s = sessions.get(id)
    if (s) {
      if (init.cwd && !s.cwd) s.cwd = init.cwd
      if (init.wireModel && !s.running) s.wireModel = init.wireModel
      if (init.rootAgentId && !s.rootAgentId) s.rootAgentId = init.rootAgentId
      return s
    }
    const pref = sessionPrefs.get(rawSid)
    s = {
      ...blankTranscript(),
      id,
      raw: rawSid,
      rootAgentId: init.rootAgentId || rawSid,
      cwd: init.cwd || home,
      title: pref?.title || init.title || 'MASO',
      wireModel: init.wireModel || defaultModel,
      permissionMode: pref?.permissionMode || init.permissionMode || defaultPermissionMode,
      assistant: Boolean(init.assistant),
      startedByPersona: Boolean(init.startedByPersona),
      updated: init.updated || new Date().toISOString(),
      history: `maso:${rawSid}`,
      historyLoaded: false,
      running: false,
      remoteRunning: false,
      remoteNeedsUser: false,
      queued: 0,
      tail: Promise.resolve(),
      epoch: 0,
      seen: new Set(),
      asks: new Set(),
      abort: null,
      failure: '',
      closed: false,
    }
    sessions.set(id, s)
    return s
  }

  function requireSession(id) {
    const s = sessions.get(id)
    if (!s || s.closed) throw new RpcError('MASO session not found', 'not_found')
    return s
  }

  async function refreshModels({ force = false } = {}) {
    if (!force && catalog.models.length && Date.now() - catalogAt < 120_000) {
      return catalog
    }
    if (catalogFlight) return catalogFlight
    catalogFlight = (async () => {
      try {
        const raw = await client.listModels()
        const next = buildModelCatalog(raw, defaultModel)
        if (next.models.length) {
          catalog = next
          catalogAt = Date.now()
          rt.launchersChanged([launcherEntry()])
        }
      } catch (err) {
        log(`maso models refresh failed: ${err.message}`)
      }
      return catalog
    })().finally(() => { catalogFlight = null })
    return catalogFlight
  }

  async function models(params = {}) {
    await refreshModels({ force: Boolean(params.refresh) })
    return { agent: RUNTIME_ID, models: catalog.models }
  }

  function row(s) {
    const split = splitWireModel(catalog, s.wireModel)
    const pref = sessionPrefs.get(s.raw)
    const model = split.model || pref?.model || s.wireModel
    const effort = split.effort || pref?.effort || ''
    const efforts = split.efforts?.length ? split.efforts : (catalog.models.find((m) => m.id === model)?.efforts || [])
    const busy = s.running || s.queued > 0 || s.remoteRunning
    const status = s.remoteNeedsUser && !s.running
      ? 'blocked'
      : busy
        ? 'working'
        : s.items.length || s.lastText
          ? 'done'
          : 'idle'

    return {
      session_id: s.id,
      cwd: s.cwd,
      title: s.title,
      status,
      updated_at: s.updated,
      rev: s.rev,
      model,
      ...(effort ? { effort } : {}),
      ...(efforts.length ? { efforts } : {}),
      permission_mode: s.permissionMode,
      bypass_available: true,
      last_text: s.lastText,
      launcher,
      agent: RUNTIME_ID,
      agent_label: displayName,
      space_id: s.cwd,
      space_name: basename(s.cwd) || s.cwd,
      ...(s.startedByPersona ? { started_by_persona: true } : {}),
      ...(s.failure ? { turn_error: s.failure } : {}),
      capabilities: {
        model: true,
        modes: true,
        permission_modes: [...PERMISSION_MODES],
      },
    }
  }

  function push(s) {
    rt.append(s.id, { items: s.items, fromSeq: 0, toSeq: s.items.length, history: s.history })
    rt.sessionsChanged()
  }

  async function scanRemoteSessions({ force = false } = {}) {
    if (!includeExisting) return
    if (!force && Date.now() - lastScanAt < 5000) return
    if (scanning) return scanning
    scanning = (async () => {
      try {
        if (!catalog.models.length) await refreshModels()
        const rawList = await client.listSessions()
        const arr = Array.isArray(rawList) ? rawList : (Array.isArray(rawList?.sessions) ? rawList.sessions : [])
        const seenRemote = new Set()
        for (const entry of arr) {
          if (isInternalMasterSession(entry)) continue
          const rawSid = String(entry.session_id)
          if (hiddenSessions.has(rawSid)) continue
          seenRemote.add(rawSid)
          const cwd = String(entry.working_dir || entry.cwd || '').trim() || home
          const s = ensureState(rawSid, {
            cwd,
            wireModel: typeof entry.model === 'string' && entry.model ? entry.model : defaultModel,
            title: String(entry.name || entry.title || entry.preview || 'MASO').trim().slice(0, 80) || 'MASO',
            updated: toIsoTime(entry.updated_at || entry.created_at),
          })
          const pref = sessionPrefs.get(rawSid)
          if (!pref?.title && typeof entry.name === 'string' && entry.name.trim()) {
            s.title = entry.name.trim()
          }
          if (!s.running) {
            if (typeof entry.model === 'string' && entry.model) s.wireModel = entry.model
            s.updated = toIsoTime(entry.updated_at || entry.created_at)
            if (typeof entry.preview === 'string' && entry.preview.trim() && !s.lastText) {
              s.lastText = snippet(entry.preview)
            }
            const st = String(entry.status || '').toLowerCase()
            const busyAgents = Array.isArray(entry.busy_agent_ids) ? entry.busy_agent_ids : []
            s.remoteRunning = st === 'running' || st === 'working' || (entry.active === true && busyAgents.length > 0)
            s.remoteNeedsUser = entry.needs_user === true
          }
        }
        // Drop non-owned sessions removed on the MASO server
        for (const [id, s] of sessions) {
          if (s.startedByPersona || s.running || s.queued > 0 || seenRemote.has(s.raw)) continue
          sessions.delete(id)
        }
        lastScanAt = Date.now()
      } catch (err) {
        log(`maso session scan failed: ${err.message}`)
      }
    })().finally(() => { scanning = null })
    return scanning
  }

  async function syncHistory(s, { force = false } = {}) {
    if (s.running) return false
    if (s.historyLoaded && !force) return false
    try {
      const { messages, raw } = await client.fetchHistory(s.raw)
      const parsed = historyToTranscript(messages, { isRaw: raw })
      // Keep client_msg_id links for messages sent from Persona so optimistic UI bubbles deduplicate cleanly.
      const msgIdsByText = new Map()
      for (const it of s.items) {
        if (it.role === 'user' && it.kind === 'text' && it.client_msg_id) {
          const list = msgIdsByText.get(it.text) || []
          list.push(it.client_msg_id)
          msgIdsByText.set(it.text, list)
        }
      }
      for (const it of parsed.items) {
        if (it.role === 'user' && it.kind === 'text') {
          const q = msgIdsByText.get(it.text)
          if (q?.length) it.client_msg_id = q.shift()
        }
      }
      // Do not clobber a freshly echoed turn before MASO flushes it to trajectory storage.
      if (!parsed.items.length && s.items.length) {
        s.historyLoaded = true
        return false
      }
      const changed = parsed.items.length !== s.items.length ||
        parsed.lastText !== s.lastText ||
        (parsed.items.at(-1)?.text !== s.items.at(-1)?.text)
      if (changed || !s.historyLoaded) {
        s.items = parsed.items
        s.tools = parsed.tools
        s.results = parsed.results
        s.segment = null
        if (parsed.lastText) s.lastText = parsed.lastText
        s.rev++
        s.historyLoaded = true
        return true
      }
      s.historyLoaded = true
      return false
    } catch (err) {
      if (!(err instanceof MasoHttpError && err.status === 404)) {
        log(`maso history fetch failed (${s.raw}): ${err.message}`)
      }
      s.historyLoaded = true
      return false
    }
  }

  async function listSessions() {
    await scanRemoteSessions()
    const rows = [...sessions.values()]
      .filter((s) => !s.closed)
      .map(row)
    return rt.recent(rows, {
      days: options.listDays ?? 14,
      max: options.maxSessions ?? 80,
      pinned: (r) => r.status === 'working' || r.status === 'blocked' || Boolean(sessions.get(r.session_id)?.startedByPersona),
    })
  }

  async function items(params) {
    let s = sessions.get(params.session_id)
    if (!s) {
      await scanRemoteSessions({ force: true })
      s = sessions.get(params.session_id)
    }
    if (!s && params.session_id.startsWith(PREFIX)) {
      s = ensureState(toRawId(params.session_id))
    }
    if (!s || s.closed) throw new RpcError('MASO session not found', 'not_found')
    await syncHistory(s)
    return page(s.items, params, { history: s.history, toSeq: s.items.length })
  }

  async function cursor(id) {
    const s = requireSession(id)
    return { to_seq: s.items.length, history: s.history }
  }

  async function item({ session_id, item_id }) {
    const s = requireSession(session_id)
    const found = s.items.find((i) => i.id === item_id)
    if (!found) throw new RpcError('Item not found', 'not_found')
    return found
  }

  function watchChanged(id, watching) {
    const existing = watchTimers.get(id)
    if (existing) {
      clearInterval(existing)
      watchTimers.delete(id)
    }
    if (!watching) return
    const timer = setInterval(async () => {
      const s = sessions.get(id)
      if (!s || s.closed || s.running) return
      const changed = await syncHistory(s, { force: true })
      if (changed) push(s)
    }, WATCH_POLL_MS)
    timer.unref?.()
    watchTimers.set(id, timer)
  }

  async function applyModelAndMode(s, { model, effort, permissionMode } = {}) {
    if (permissionMode) {
      if (!PERMISSION_MODES.includes(permissionMode)) {
        throw new RpcError(`Unsupported MASO permission mode: ${permissionMode}`, 'invalid_params')
      }
      s.permissionMode = permissionMode
      savePref(s.raw, { permissionMode })
    }
    if (model || effort) {
      await refreshModels()
      const cur = splitWireModel(catalog, s.wireModel)
      const targetModel = model || cur.model || s.wireModel
      const targetEffort = effort || (model ? '' : cur.effort)
      const wireKey = resolveWireModel(catalog, targetModel, targetEffort)
      if (wireKey && wireKey !== s.wireModel) {
        try {
          await client.patchModel(s.raw, wireKey)
        } catch (err) {
          if (err instanceof MasoHttpError && err.status === 404) {
            await client.resumeSession(s.raw, { cwd: s.cwd })
            await client.patchModel(s.raw, wireKey)
          } else {
            throw err
          }
        }
        s.wireModel = wireKey
      }
      const split = splitWireModel(catalog, s.wireModel)
      savePref(s.raw, { model: split.model || s.wireModel, effort: split.effort || '' })
    }
  }

  async function start(params = {}) {
    await refreshModels()
    const cwd = resolve(params.cwd || home)
    const chosenModel = params.model || defaultModel
    const chosenEffort = params.effort || (params.model ? '' : defaultEffort)
    const wireKey = resolveWireModel(catalog, chosenModel, chosenEffort)
    const created = await client.createSession({ cwd, model: wireKey, injectMemory })
    const rawSid = String(created?.session_id || '')
    if (!rawSid) throw new Error('MASO POST /api/sessions returned no session_id')
    hiddenSessions.delete(rawSid)
    const rootAgentId = String(created.agent_id || rawSid)
    const permissionMode = PERMISSION_MODES.includes(params.permission_mode)
      ? params.permission_mode
      : defaultPermissionMode
    const s = ensureState(rawSid, {
      cwd,
      rootAgentId,
      wireModel: wireKey,
      permissionMode,
      assistant: params.assistant === true,
      startedByPersona: true,
      title: params.prompt ? snippet(params.prompt, 60) : basename(cwd) || 'MASO',
    })
    s.historyLoaded = true
    const split = splitWireModel(catalog, wireKey)
    savePref(rawSid, { model: split.model || wireKey, effort: split.effort || '', permissionMode })
    rt.sessionsChanged()
    if (params.prompt) {
      await send({ ...params, session_id: s.id, text: params.prompt })
    }
    return { session: row(s) }
  }

  async function handleConfirmation(s, data, turnSignal) {
    const tcId = String(data.tool_call_id || randomUUID())
    const rawTool = String(data.tool || 'tool')
    const toolName = mapToolName(rawTool)
    const toolInput = mapToolInput(toolName, data.args)
    let confirmed = false

    if (turnSignal.aborted) {
      confirmed = false
    } else if (s.permissionMode === 'bypassPermissions') {
      confirmed = true
    } else {
      const abort = new AbortController()
      const onTurnAbort = () => abort.abort()
      turnSignal.addEventListener('abort', onTurnAbort, { once: true })
      const timer = setTimeout(() => abort.abort(), 540_000)
      timer.unref?.()
      s.asks.add(abort)
      try {
        const answer = await rt.ask(
          {
            id: interactionId('maso', s.id, 'permission', tcId),
            kind: 'permission',
            session_id: s.id,
            tool_name: toolName,
            tool_input: toolInput,
            summary: summaryOf(toolName, toolInput),
          },
          { signal: abort.signal, timeoutSeconds: 530 },
        )
        confirmed = !turnSignal.aborted && answer?.allow === true
      } catch {
        confirmed = false
      } finally {
        clearTimeout(timer)
        turnSignal.removeEventListener('abort', onTurnAbort)
        s.asks.delete(abort)
      }
    }

    try {
      await client.confirm(s.raw, { toolCallId: tcId, confirmed, agentId: s.rootAgentId })
    } catch (err) {
      log(`maso confirm POST failed (${s.raw}/${tcId}): ${err.message}`)
    }
  }

  async function runTurn(s, params) {
    s.running = true
    s.remoteRunning = false
    s.remoteNeedsUser = false
    s.failure = ''
    s.segment = null
    s.abort = new AbortController()
    const turnSignal = s.abort.signal

    const userText = String(params.text || '')
    const msgId = params.client_msg_id || `persona-${randomUUID().slice(0, 12)}`
    pushItem(s, {
      role: 'user',
      kind: 'text',
      text: userText,
      ...(params.client_msg_id ? { client_msg_id: params.client_msg_id } : {}),
    })
    s.updated = new Date().toISOString()
    if (s.title === 'MASO' || s.title === basename(s.cwd)) {
      const derived = snippet(userText, 60)
      if (derived) s.title = derived
    }
    rt.streamEnd(s.id)
    push(s)

    const confirmTasks = []
    let postError = null
    let textAccum = ''
    let terminalError = ''

    try {
      if (params.model || params.effort || params.mode || params.permission_mode) {
        await applyModelAndMode(s, {
          model: params.model,
          effort: params.effort,
          permissionMode: params.mode || params.permission_mode,
        })
      }

      if (params.context) {
        const ctxBlock = contextWrapped(params.context)
          ? params.context
          : `<persona-context>\n${params.context}\n</persona-context>`
        try {
          await client.putExtraSystemPrompt(s.raw, ctxBlock, { signal: turnSignal })
        } catch (err) {
          log(`maso extra-system-prompt skipped: ${err.message}`)
        }
      }

      // Ensure resumed if this was an unloaded historical session
      const openAndSend = async () => {
        let postPromise = null
        await client.streamSession(s.raw, {
          signal: turnSignal,
          onConnected: () => {
            if (turnSignal.aborted) return
            postPromise = client.postMessage(s.raw, userText, msgId, { signal: turnSignal }).then((resp) => {
              if (resp && typeof resp === 'object') {
                const err = resp.error || (resp.ok === false ? resp.detail : null)
                if (err) {
                  postError = new Error(redactTokens(String(err)))
                  s.abort?.abort()
                }
              }
            }).catch((err) => {
              postError = err
              s.abort?.abort()
            })
          },
          onEvent: (event, data) => {
            if (!data || typeof data !== 'object') return false
            const aid = data.agent_id
            const isRoot = aid === undefined || aid === null || aid === s.rootAgentId

            if (event === 'llm_token') {
              if (!isRoot) return false
              if (typeof data.reasoning === 'string' && data.reasoning) {
                if (s.segment?.role === 'assistant' && s.segment.kind === 'thinking') {
                  s.segment.text += data.reasoning
                  s.rev++
                } else {
                  s.segment = pushItem(s, { role: 'assistant', kind: 'thinking', text: data.reasoning })
                }
                s.updated = new Date().toISOString()
                push(s)
              }
              if (typeof data.content === 'string' && data.content) {
                textAccum += data.content
                if (s.segment?.role === 'assistant' && s.segment.kind === 'text') {
                  s.segment.text += data.content
                  s.rev++
                } else {
                  s.segment = pushItem(s, { role: 'assistant', kind: 'text', text: data.content })
                }
                s.lastText = snippet(s.segment.text)
                s.updated = new Date().toISOString()
                rt.stream(s.id, s.segment.text)
                push(s)
              }
              return false
            }

            if (event === 'post_llm_response') {
              if (!isRoot) return false
              const respErr = data.error || data.error_reason
              if (respErr && !turnSignal.aborted) {
                terminalError = `MASO LLM error: ${redactTokens(respErr)}`
                return true
              }
              if (!textAccum && typeof data.content === 'string' && data.content) {
                textAccum = data.content
                s.segment = pushItem(s, { role: 'assistant', kind: 'text', text: data.content })
                s.lastText = snippet(data.content)
                s.updated = new Date().toISOString()
                push(s)
              }
              return false
            }

            if (event === 'tool_use') {
              if (!isRoot) return false
              s.segment = null
              rt.streamEnd(s.id)
              const tcId = String(data.tool_call_id || data.block_id || randomUUID())
              const name = mapToolName(data.tool || 'tool')
              const input = mapToolInput(name, data.args)
              s.tools.set(tcId, { name, input })
              pushItem(s, { role: 'assistant', kind: 'tool_use', tool_use_id: tcId, tool_name: name, tool_input: input })
              s.updated = new Date().toISOString()
              push(s)
              return false
            }

            if (event === 'tool_result') {
              if (!isRoot) return false
              const tcId = String(data.tool_call_id || '')
              if (!tcId || s.results.has(tcId)) return false
              s.results.add(tcId)
              s.segment = null
              let output = data.output ?? ''
              if (typeof output !== 'string') output = JSON.stringify(output)
              pushItem(s, {
                role: 'user',
                kind: 'tool_result',
                tool_use_id: tcId,
                text: output,
                is_error: data.success === false,
              })
              s.updated = new Date().toISOString()
              push(s)
              return false
            }

            if (event === 'confirmation_required') {
              if (!isRoot) return false
              confirmTasks.push(handleConfirmation(s, data, turnSignal))
              return false
            }

            if (event === 'agent_end') {
              if (!isRoot) return false
              const stopReason = String(data.stop_reason || 'completed').trim().toLowerCase()
              const errField = data.error || data.error_reason
              if (errField && !turnSignal.aborted) {
                terminalError = `MASO error (${stopReason}): ${redactTokens(errField)}`
              } else if (ERROR_STOP_REASONS.has(stopReason) && !turnSignal.aborted) {
                terminalError = `MASO failed (${stopReason}): ${redactTokens(data.last_message || stopReason)}`
              }
              return true
            }

            if (event === 'agent_error' || event === 'error' || event === 'session_error') {
              if (!isRoot) return false
              if (!turnSignal.aborted) {
                const detail = data.error || data.error_reason || data.message || data.detail || 'unknown agent error'
                terminalError = `MASO error: ${redactTokens(detail)}`
              }
              return true
            }

            if (event === 'close') {
              return true
            }

            return false
          },
        })
        if (postPromise) await postPromise
      }

      try {
        await openAndSend()
      } catch (err) {
        if (err instanceof MasoHttpError && err.status === 404 && !turnSignal.aborted) {
          await client.resumeSession(s.raw, { cwd: s.cwd })
          await openAndSend()
        } else {
          throw err
        }
      }

      if (postError && !terminalError && !turnSignal.aborted) {
        terminalError = redactTokens(postError.message)
      }
      if (terminalError) {
        s.failure = terminalError
        pushItem(s, { role: 'assistant', kind: 'notice', text: terminalError })
        s.lastText = snippet(terminalError)
      }
    } catch (err) {
      if (!turnSignal.aborted) {
        const msg = redactTokens(err?.message || String(err))
        s.failure = msg
        pushItem(s, { role: 'assistant', kind: 'notice', text: `MASO Error: ${msg}` })
        s.lastText = snippet(msg)
      }
    } finally {
      s.running = false
      s.segment = null
      s.abort?.abort()
      s.abort = null
      for (const a of s.asks) a.abort()
      s.asks.clear()
      await Promise.allSettled(confirmTasks)
      s.updated = new Date().toISOString()
      rt.streamEnd(s.id)
      push(s)
    }
  }

  async function send(params) {
    let s = sessions.get(params.session_id)
    if (!s) {
      await scanRemoteSessions({ force: true })
      s = sessions.get(params.session_id)
    }
    if (!s || s.closed) throw new RpcError('MASO session not found', 'not_found')
    if (params.client_msg_id && s.seen.has(params.client_msg_id)) {
      return { queued: s.running || s.queued > 0 }
    }
    const wasBusy = s.running || s.queued > 0
    if (params.client_msg_id) {
      s.seen.add(params.client_msg_id)
      while (s.seen.size > 1000) s.seen.delete(s.seen.values().next().value)
    }
    const epoch = s.epoch
    s.queued++
    s.tail = s.tail.catch(() => {}).then(async () => {
      s.queued--
      if (epoch !== s.epoch || s.closed) {
        if (params.client_msg_id) s.seen.delete(params.client_msg_id)
        return
      }
      await runTurn(s, params)
    })
    s.tail.catch((err) => {
      log(`maso turn cleanup error: ${err.message}`)
      s.running = false
      rt.sessionsChanged()
    })
    rt.sessionsChanged()
    return wasBusy ? { queued: true } : {}
  }

  async function interrupt({ session_id }) {
    const s = requireSession(session_id)
    s.epoch++
    s.abort?.abort()
    for (const a of s.asks) a.abort()
    s.asks.clear()
    try {
      await client.control(s.raw, 'abort', s.rootAgentId)
    } catch (err) {
      log(`maso abort control warning: ${err.message}`)
    }
    if (!s.running && !s.queued) return { settled: true }
    let timer
    try {
      await Promise.race([
        s.tail,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('MASO has not stopped yet')), 15_000)
          timer.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
    return { settled: true }
  }

  async function modes({ session_id, model, effort, permission_mode }) {
    const s = requireSession(session_id)
    await applyModelAndMode(s, { model, effort, permissionMode: permission_mode })
    rt.sessionsChanged()
  }

  async function rename({ session_id, title }) {
    const s = requireSession(session_id)
    const next = typeof title === 'string' ? title.trim() : ''
    if (!next) throw new RpcError('A conversation title is required', 'invalid_params')
    s.title = next
    savePref(s.raw, { title: next })
    rt.sessionsChanged()
  }

  async function close({ session_id }) {
    const s = requireSession(session_id)
    await interrupt({ session_id }).catch(() => {})
    if (s.startedByPersona) {
      await client.closeSession(s.raw).catch((err) => log(`maso close warning: ${err.message}`))
    }
    hiddenSessions.add(s.raw)
    s.closed = true
    const wt = watchTimers.get(s.id)
    if (wt) {
      clearInterval(wt)
      watchTimers.delete(s.id)
    }
    rt.sessionsChanged()
  }

  async function check() {
    const started = Date.now()
    try {
      const health = await client.health()
      await refreshModels({ force: true })
      if (!catalog.models.length) {
        return {
          ok: false,
          agent: RUNTIME_ID,
          error: `MASO at ${client.baseUrl} returned 0 usable models`,
          millis: Date.now() - started,
        }
      }
      const def = catalog.models.find((m) => m.default) || catalog.models[0]
      return {
        ok: true,
        agent: RUNTIME_ID,
        model: def.id,
        answer: `MASO ${health?.version || ''} ready (${catalog.models.length} model families @ ${client.baseUrl})`.trim(),
        millis: Date.now() - started,
      }
    } catch (err) {
      return {
        ok: false,
        agent: RUNTIME_ID,
        error: redactTokens(err?.message || String(err)),
        millis: Date.now() - started,
      }
    }
  }

  return {
    start: async () => {
      stopped = false
      await rt.start()
      void refreshModels({ force: true }).then(() => scanRemoteSessions({ force: true })).then(() => rt.sessionsChanged())
    },
    stop: async () => {
      stopped = true
      for (const timer of watchTimers.values()) clearInterval(timer)
      watchTimers.clear()
      for (const s of sessions.values()) {
        s.abort?.abort()
        for (const a of s.asks) a.abort()
      }
      rt.stop()
    },
    runtime: rt,
    client,
    sessions,
    driver: { listSessions, items, cursor, item, start, send, interrupt, rename, close, models, modes, check, watchChanged },
  }
}
