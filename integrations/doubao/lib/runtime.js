import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { createRuntime, interactionId, page, RpcError, snippet, summaryOf } from '../../runtime-sdk/index.js'
import { contextWrapped } from '../../runtime-sdk/lib/compat.js'
import { stateDir } from '../../runtime-sdk/lib/identity.js'
import { DoubaoAcp } from './acp.js'
import {
  applyAcpUpdate,
  blankTranscript,
  buildDoubaoAcpArgs,
  DEFAULT_DOUBAO_EFFORT,
  DEFAULT_DOUBAO_MODEL,
  doubaoEnv,
  fallbackDoubaoModels,
  mapToolInput,
  mapToolName,
  parseDoubaoModels,
  pushItem,
} from './map.js'

const execFileAsync = promisify(execFile)

export const RUNTIME_ID = 'doubao'
export const PREFIX = 'doubao-'
const PERMISSION_MODES = ['default', 'auto', 'plan', 'bypassPermissions']
const MAX_SAVED_PREFS = 500

function toPersonaId(rawSid) {
  return rawSid.startsWith(PREFIX) ? rawSid : `${PREFIX}${rawSid}`
}

export function createDoubaoRuntime(options = {}) {
  const home = options.home || homedir()
  const bin = options.bin || process.env.DOUBAO_BIN || 'doubao'
  const launcher = options.launcher || 'doubao'
  const displayName = (typeof options.displayName === 'string' && options.displayName.trim()) ? options.displayName.trim() : 'Doubao'
  const defaultModel = options.model || DEFAULT_DOUBAO_MODEL
  const defaultEffort = options.effort || DEFAULT_DOUBAO_EFFORT
  const defaultPermissionMode = PERMISSION_MODES.includes(options.permissionMode) ? options.permissionMode : 'default'
  const allowAssistant = options.assistant === true
  const log = options.log || (() => {})

  const createAcpClient = options.createAcp || ((cfg) => new DoubaoAcp({
    bin,
    args: buildDoubaoAcpArgs(cfg),
    cwd: cfg.cwd,
    env: options.env || process.env,
    log,
    request: cfg.request,
  }))

  const runCli = options.runCli || (async (args, timeout = 15_000) => {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      env: doubaoEnv(options.env || process.env),
      timeout,
      maxBuffer: 2 * 1024 * 1024,
    })
    return { stdout, stderr }
  })

  const prefsFile = options.prefsFile || join(stateDir(home), 'doubao-session-prefs.json')
  const sessionPrefs = new Map() // rawSid -> { cwd, title, model, effort, permissionMode, updatedAt }

  function loadPrefs() {
    try {
      if (!existsSync(prefsFile)) return
      const parsed = JSON.parse(readFileSync(prefsFile, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [sid, entry] of Object.entries(parsed)) {
        if (!sid || !entry || typeof entry !== 'object') continue
        sessionPrefs.set(sid, {
          ...(typeof entry.cwd === 'string' && entry.cwd ? { cwd: entry.cwd } : {}),
          ...(typeof entry.title === 'string' && entry.title ? { title: entry.title } : {}),
          ...(typeof entry.model === 'string' && entry.model ? { model: entry.model } : {}),
          ...(typeof entry.effort === 'string' && entry.effort ? { effort: entry.effort } : {}),
          ...(PERMISSION_MODES.includes(entry.permissionMode) ? { permissionMode: entry.permissionMode } : {}),
          updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
        })
      }
    } catch (err) {
      log(`doubao prefs load error: ${err.message}`)
    }
  }

  function savePref(rawSid, patch) {
    if (!rawSid || !patch) return
    const cur = sessionPrefs.get(rawSid) || {}
    const next = { ...cur, ...patch, updatedAt: Date.now() }
    sessionPrefs.set(rawSid, next)
    try {
      mkdirSync(join(prefsFile, '..'), { recursive: true })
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
      log(`doubao prefs save error: ${err.message}`)
    }
  }

  loadPrefs()

  let catalog = fallbackDoubaoModels()
  let catalogAt = 0
  let catalogFlight = null
  const sessions = new Map() // personaId -> SessionState

  function launcherEntry() {
    const def = catalog.find((m) => m.default) || catalog[0]
    return {
      name: launcher,
      agent: RUNTIME_ID,
      display_name: displayName,
      auto_accept: true,
      permission_modes: [...PERMISSION_MODES],
      ...(def ? { model: def.id } : { model: defaultModel }),
      models: catalog,
    }
  }

  const rt = createRuntime(
    { listSessions, items, cursor, item, start, send, interrupt, rename, close, models, modes, check },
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
      readonly: true,
      socketPath: options.socketPath,
      connect: options.connect,
      listen: options.listen,
      token: options.token,
      log,
      refreshMs: options.refreshMs ?? 20_000,
      pushDelayMs: options.pushDelayMs ?? 80,
      retryMs: options.retryMs,
    },
  )

  function ensureState(rawSid, init = {}) {
    const id = toPersonaId(rawSid)
    let s = sessions.get(id)
    if (s) return s
    const pref = sessionPrefs.get(rawSid)
    s = {
      ...blankTranscript(),
      id,
      raw: rawSid,
      cwd: init.cwd || pref?.cwd || home,
      title: pref?.title || init.title || 'Doubao',
      model: init.model || pref?.model || defaultModel,
      effort: init.effort !== undefined ? init.effort : (pref?.effort ?? defaultEffort),
      permissionMode: init.permissionMode || pref?.permissionMode || defaultPermissionMode,
      startedByPersona: Boolean(init.startedByPersona),
      updated: init.updated || new Date().toISOString(),
      history: `doubao:${rawSid}`,
      acp: null,
      loaded: false,
      replaying: false,
      running: false,
      queued: 0,
      tail: Promise.resolve(),
      epoch: 0,
      seen: new Set(),
      asks: new Set(),
      abort: null,
      echoText: '',
      failure: '',
      closed: false,
    }
    sessions.set(id, s)
    return s
  }

  function requireSession(id) {
    const s = sessions.get(id)
    if (!s || s.closed) throw new RpcError('Doubao session not found', 'not_found')
    return s
  }

  function push(s) {
    rt.append(s.id, { items: s.items, fromSeq: 0, toSeq: s.items.length, history: s.history })
    rt.sessionsChanged()
  }

  function applyConfigPayload(s, payload) {
    if (!payload || typeof payload !== 'object') return
    if (typeof payload.models?.currentModelId === 'string' && payload.models.currentModelId) {
      s.model = payload.models.currentModelId
    }
    if (Array.isArray(payload.configOptions)) {
      for (const opt of payload.configOptions) {
        if (!opt || typeof opt !== 'object') continue
        const id = String(opt.id || '').toLowerCase()
        const val = opt.currentValue ?? opt.value
        if (typeof val !== 'string' || !val) continue
        if (id === 'model') s.model = val
        if (id === 'reasoning_effort' || id === 'effort') s.effort = val
      }
    }
  }

  async function refreshModels({ force = false } = {}) {
    if (!force && catalogAt > 0 && Date.now() - catalogAt < 180_000) return catalog
    if (catalogFlight) return catalogFlight
    catalogFlight = (async () => {
      try {
        const { stdout } = await runCli(['model', 'list', '--json'], 15_000)
        const parsed = parseDoubaoModels(stdout)
        if (parsed && parsed.length) {
          catalog = parsed
          catalogAt = Date.now()
          rt.launchersChanged([launcherEntry()])
        }
      } catch (err) {
        log(`doubao model list skipped: ${err.message}`)
      }
      return catalog
    })().finally(() => { catalogFlight = null })
    return catalogFlight
  }

  async function models(params = {}) {
    await refreshModels({ force: Boolean(params.refresh) })
    return { agent: RUNTIME_ID, models: catalog }
  }

  function modelEfforts(modelId) {
    const low = String(modelId || '').toLowerCase()
    const match = catalog.find((m) => m.id.toLowerCase() === low || m.name.toLowerCase() === low || m.aliases?.some((a) => a.toLowerCase() === low))
    return match?.efforts?.length ? match.efforts : ['low', 'medium', 'high']
  }

  function row(s) {
    const efforts = modelEfforts(s.model)
    return {
      session_id: s.id,
      cwd: s.cwd,
      title: s.title,
      status: s.running || s.queued > 0 ? 'working' : s.items.length ? 'done' : 'idle',
      updated_at: s.updated,
      rev: s.rev,
      model: s.model,
      ...(s.effort ? { effort: s.effort } : {}),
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

  async function handlePermissionRequest(s, params) {
    if (!s || s.abort?.signal.aborted) return { outcome: { outcome: 'cancelled' } }
    const call = params?.toolCall || {}
    const options = Array.isArray(params?.options) ? params.options : []
    const allowing = options.filter((o) => String(o?.kind || '').toLowerCase().startsWith('allow'))

    // Multi-choice question encoded via multiple allow options
    if (allowing.length > 1 && new Set(allowing.map((o) => o.kind)).size < allowing.length) {
      const question = call.title || 'Doubao needs your choice'
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), 540_000)
      timer.unref?.()
      s.asks.add(abort)
      try {
        const answer = await rt.ask(
          {
            id: interactionId('doubao', s.id, 'question', call.toolCallId || question),
            kind: 'question',
            session_id: s.id,
            tool_name: 'AskUserQuestion',
            questions: [{
              question,
              options: allowing.map((o) => ({ label: o.name || o.optionId, description: '' })),
              multi_select: false,
            }],
          },
          { signal: abort.signal, timeoutSeconds: 530 },
        )
        const chosen = allowing.find((o) => (o.name || o.optionId) === answer?.answers?.[question])
        return chosen
          ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
          : { outcome: { outcome: 'cancelled' } }
      } catch {
        return { outcome: { outcome: 'cancelled' } }
      } finally {
        clearTimeout(timer)
        s.asks.delete(abort)
      }
    }

    const allowOpt = options.find((o) => {
      const k = String(o?.kind || '').toLowerCase()
      return k === 'allow_once' || k === 'allow-once' || k.startsWith('allow')
    })
    const rejectOpt = options.find((o) => {
      const k = String(o?.kind || '').toLowerCase()
      return k === 'reject_once' || k === 'reject-once' || k.startsWith('reject')
    })

    if (s.permissionMode === 'bypassPermissions' && allowOpt) {
      return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } }
    }

    const name = mapToolName(call.title || call.kind || 'Tool')
    const input = mapToolInput(name, call.rawInput)
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 540_000)
    timer.unref?.()
    s.asks.add(abort)
    try {
      const answer = await rt.ask(
        {
          id: interactionId('doubao', s.id, 'permission', call.toolCallId || name),
          kind: 'permission',
          session_id: s.id,
          tool_name: name,
          tool_input: input,
          summary: summaryOf(name, input),
        },
        { signal: abort.signal, timeoutSeconds: 530 },
      )
      if (answer?.allow === true && allowOpt) {
        return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } }
      }
      if (rejectOpt) {
        return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
      }
      return { outcome: { outcome: 'cancelled' } }
    } catch {
      return { outcome: { outcome: 'cancelled' } }
    } finally {
      clearTimeout(timer)
      s.asks.delete(abort)
    }
  }

  function attachAcp(s, acp) {
    s.acp = acp
    acp.request = async (method, params) => {
      if (method === 'session/request_permission') return handlePermissionRequest(s, params)
      throw new Error(`Unsupported Doubao ACP request: ${method}`)
    }
    acp.on('notification', (method, params) => {
      if (method !== 'session/update') return
      const u = params?.update
      if (!u) return
      if (u.sessionUpdate === 'config_option_update') {
        applyConfigPayload(s, u)
        rt.sessionsChanged()
        return
      }
      if (u.sessionUpdate === 'session_info_update') {
        const title = String(u.title || u.sessionInfo?.title || '').trim()
        if (title) {
          s.title = title
          savePref(s.raw, { title })
          rt.sessionsChanged()
        }
        return
      }
      if (s.replaying && s.items.length > 0) return
      const kind = applyAcpUpdate(s, u, { replay: s.replaying })
      if (!kind) return
      s.updated = new Date().toISOString()
      if (kind === 'text' && s.segment?.kind === 'text') rt.stream(s.id, s.segment.text)
      if (kind === 'tool_call') rt.streamEnd(s.id)
      push(s)
    })
    acp.on('gone', () => {
      if (s.acp === acp) {
        s.acp = null
        s.loaded = false
      }
    })
  }

  async function ensureSessionLoaded(s) {
    if (s.acp && s.loaded) return s.acp
    const acp = createAcpClient({
      cwd: s.cwd,
      model: s.model,
      effort: s.effort,
      permissionMode: s.permissionMode,
    })
    attachAcp(s, acp)
    await acp.ready()
    s.replaying = true
    try {
      let res
      try {
        res = await acp.call('session/resume', { sessionId: s.raw, cwd: s.cwd, mcpServers: [] }, 30_000)
      } catch (err) {
        if (err?.code === -32601 || /not supported|method not found/i.test(err?.message || '')) {
          res = await acp.call('session/load', { sessionId: s.raw, cwd: s.cwd, mcpServers: [] }, 30_000)
        } else {
          throw err
        }
      }
      applyConfigPayload(s, res)
      s.loaded = true
    } finally {
      s.replaying = false
    }
    return acp
  }

  async function listSessions() {
    const rows = [...sessions.values()]
      .filter((s) => !s.closed)
      .map(row)
    return rt.recent(rows, {
      days: options.listDays ?? 14,
      max: options.maxSessions ?? 80,
      pinned: (r) => r.status === 'working' || Boolean(sessions.get(r.session_id)?.startedByPersona),
    })
  }

  async function items(params) {
    const s = requireSession(params.session_id)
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

  async function start(params = {}) {
    const cwd = resolve(params.cwd || home)
    const model = params.model || defaultModel
    const effort = params.effort || (params.model ? '' : defaultEffort)
    const permissionMode = PERMISSION_MODES.includes(params.permission_mode)
      ? params.permission_mode
      : defaultPermissionMode

    const acp = createAcpClient({ cwd, model, effort, permissionMode })
    await acp.ready()
    const created = await acp.call('session/new', { cwd, mcpServers: [] }, 30_000)
    const rawSid = String(created?.sessionId || '').trim()
    if (!rawSid) {
      await acp.stop().catch(() => {})
      throw new Error('doubao acp session/new returned empty sessionId')
    }

    const s = ensureState(rawSid, {
      cwd,
      model,
      effort,
      permissionMode,
      startedByPersona: true,
      title: params.prompt ? snippet(params.prompt, 60) : basename(cwd) || 'Doubao',
    })
    attachAcp(s, acp)
    applyConfigPayload(s, created)
    s.loaded = true
    savePref(rawSid, { cwd, title: s.title, model: s.model, effort: s.effort, permissionMode: s.permissionMode })
    rt.sessionsChanged()

    if (params.prompt) {
      await send({ ...params, session_id: s.id, text: params.prompt })
    }
    return { session: row(s) }
  }

  async function applyModes(s, { model, effort, permissionMode } = {}) {
    let needRestart = false
    if (permissionMode && permissionMode !== s.permissionMode) {
      if (!PERMISSION_MODES.includes(permissionMode)) {
        throw new RpcError(`Unsupported Doubao permission mode: ${permissionMode}`, 'invalid_params')
      }
      const prevBypass = s.permissionMode === 'bypassPermissions'
      const nextBypass = permissionMode === 'bypassPermissions'
      s.permissionMode = permissionMode
      if (prevBypass !== nextBypass && !s.running) needRestart = true
    }
    if (needRestart && s.acp) {
      const old = s.acp
      s.acp = null
      s.loaded = false
      await old.stop(s.raw).catch(() => {})
    }
    if (model && model !== s.model) {
      if (s.acp && s.loaded) {
        const res = await s.acp.setConfigOption(s.raw, 'model', model).catch((err) => {
          if (err?.code === -32601) return null
          throw err
        })
        if (res) applyConfigPayload(s, res)
      }
      s.model = model
    }
    if (effort && effort !== s.effort) {
      if (s.acp && s.loaded) {
        const res = await s.acp.setConfigOption(s.raw, 'reasoning_effort', effort).catch((err) => {
          if (err?.code === -32601) return null
          throw err
        })
        if (res) applyConfigPayload(s, res)
      }
      s.effort = effort
    }
    savePref(s.raw, { model: s.model, effort: s.effort, permissionMode: s.permissionMode })
  }

  async function send(params) {
    const s = requireSession(params.session_id)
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
      s.running = true
      s.failure = ''
      s.segment = null
      s.abort = new AbortController()
      const userText = String(params.text || '')
      s.echoText = userText.trim()
      pushItem(s, {
        role: 'user',
        kind: 'text',
        text: userText,
        ...(params.client_msg_id ? { client_msg_id: params.client_msg_id } : {}),
      })
      if (s.title === 'Doubao' || s.title === basename(s.cwd)) {
        const derived = snippet(userText, 60)
        if (derived) s.title = derived
      }
      s.updated = new Date().toISOString()
      rt.streamEnd(s.id)
      push(s)

      try {
        await ensureSessionLoaded(s)
        if (params.model || params.effort || params.mode || params.permission_mode) {
          await applyModes(s, {
            model: params.model,
            effort: params.effort,
            permissionMode: params.mode || params.permission_mode,
          })
        }
        const ctx = params.context
          ? `${contextWrapped(params.context) ? params.context : `<persona-context>\n${params.context}\n</persona-context>`}\n\n`
          : ''
        const prompt = [
          { type: 'text', text: ctx + userText },
          ...(params.images || [])
            .filter((img) => img?.data)
            .map((img) => ({ type: 'image', data: img.data, mimeType: img.media_type || img.mime || 'image/png' })),
        ]
        await s.acp.call('session/prompt', { sessionId: s.raw, prompt }, 0)
      } catch (err) {
        if (!s.abort.signal.aborted) {
          const msg = err?.message || String(err)
          s.failure = msg
          pushItem(s, { role: 'assistant', kind: 'notice', text: `Doubao Error: ${msg}` })
          s.lastText = snippet(msg)
        }
      } finally {
        s.running = false
        s.segment = null
        s.echoText = ''
        s.abort?.abort()
        s.abort = null
        for (const a of s.asks) a.abort()
        s.asks.clear()
        s.updated = new Date().toISOString()
        rt.streamEnd(s.id)
        push(s)
      }
    })
    s.tail.catch((err) => {
      log(`doubao turn cleanup: ${err.message}`)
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
    if (!s.running && !s.queued) return { settled: true }
    s.acp?.notify('session/cancel', { sessionId: s.raw })
    let timer
    try {
      await Promise.race([
        s.tail,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Doubao has not stopped yet')), 15_000)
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
    await applyModes(s, { model, effort, permissionMode: permission_mode })
    rt.sessionsChanged()
  }

  async function rename({ session_id, title }) {
    const s = requireSession(session_id)
    const next = typeof title === 'string' ? title.trim() : ''
    if (!next) throw new RpcError('A conversation title is required', 'invalid_params')
    await runCli(['rename', s.raw, next], 10_000).catch((err) => log(`doubao rename warning: ${err.message}`))
    s.title = next
    savePref(s.raw, { title: next })
    rt.sessionsChanged()
  }

  async function close({ session_id }) {
    const s = requireSession(session_id)
    await interrupt({ session_id }).catch(() => {})
    if (s.acp) {
      const old = s.acp
      s.acp = null
      s.loaded = false
      await old.stop(s.raw).catch(() => {})
    }
    s.closed = true
    rt.sessionsChanged()
  }

  async function check() {
    const started = Date.now()
    try {
      const { stdout: authOut, stderr: authErr } = await runCli(['auth', 'status'], 10_000)
      const combined = `${authOut}\n${authErr}`
      if (/login_required|未登录/i.test(combined)) {
        return {
          ok: false,
          agent: RUNTIME_ID,
          error: 'Doubao CLI 未登录，请先在终端运行 `doubao login` 扫码登录',
          millis: Date.now() - started,
        }
      }
      await refreshModels({ force: true })
      const def = catalog.find((m) => m.default) || catalog[0]
      return {
        ok: true,
        agent: RUNTIME_ID,
        model: def?.id || defaultModel,
        answer: `Doubao CLI ready (${catalog.length} models)`,
        millis: Date.now() - started,
      }
    } catch (err) {
      const msg = String(err?.stderr || err?.stdout || err?.message || err)
      if (/login_required|未登录/i.test(msg)) {
        return {
          ok: false,
          agent: RUNTIME_ID,
          error: 'Doubao CLI 未登录，请先在终端运行 `doubao login` 扫码登录',
          millis: Date.now() - started,
        }
      }
      return {
        ok: false,
        agent: RUNTIME_ID,
        error: msg.trim().slice(0, 400),
        millis: Date.now() - started,
      }
    }
  }

  return {
    start: async () => {
      await rt.start()
      void refreshModels({ force: true })
    },
    stop: async () => {
      const stops = []
      for (const s of sessions.values()) {
        s.abort?.abort()
        for (const a of s.asks) a.abort()
        if (s.acp) stops.push(s.acp.stop(s.raw).catch(() => {}))
      }
      rt.stop()
      await Promise.allSettled(stops)
    },
    runtime: rt,
    sessions,
    driver: { listSessions, items, cursor, item, start, send, interrupt, rename, close, models, modes, check },
  }
}
