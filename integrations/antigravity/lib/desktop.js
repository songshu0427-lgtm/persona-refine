import { execFile } from 'node:child_process'
import { constants, existsSync, readFileSync, statSync, watch } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createRuntime, page, RpcError, snippet } from '../../runtime-sdk/index.js'
import { createSubagentCaches, selectDesktopSessions } from './desktop-subagents.js'
import { cleanUserText, readTranscript, readTranscriptSummary, stepsToItems, workspacePathOf } from './map.js'
import { checkModelMedia, inputMedia, mediaError, readUserImage, userImage } from './desktop-media.js'
import { usageAccountFromQuota } from './usage.js'

const exec = promisify(execFile)
const prefix = 'desktop-agy-'
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const RUNTIME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const LAUNCHER_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/
const ENUM_MODEL_RE = /^MODEL_[A-Z0-9_]+$/
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/
const AUTO_ALIASES = [
  { id: 'pro', name: 'Antigravity Pro (Auto)' },
  { id: 'flash', name: 'Antigravity Flash (Auto)' },
  { id: 'flash_lite', name: 'Antigravity Flash Lite (Auto)' },
]
const RETRY_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE'])
const label = 'Antigravity Desktop'
const PROBE_TAG = 'persona-probe'

const trim = v => (typeof v === 'string' ? v.trim() : '')
const validModelId = v => {
  const id = trim(v)
  return !id || (id[0] === '<' && id.endsWith('>')) || ENUM_MODEL_RE.test(id) ? '' : id
}
const setBounded = (map, key, value, limit) => {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) map.delete(map.keys().next().value)
}

async function findHub(dir) {
  const folder = join(dir, 'daemon')
  let files
  try {
    files = await readdir(folder)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  let live
  for (const file of files.filter(name => /^hub_\d+\.json$/.test(name))) {
    const handle = await open(join(folder, file), constants.O_RDONLY | constants.O_NOFOLLOW)
      .catch(error => { if (error.code !== 'ENOENT') throw error })
    if (!handle) continue
    let d
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 16384) continue
      d = JSON.parse(await handle.readFile('utf8'))
    } catch {
      continue
    } finally {
      await handle.close()
    }
    if (!Number.isSafeInteger(d.pid) || d.pid <= 0 || !Number.isInteger(d.httpPort) || d.httpPort < 1 ||
        d.httpPort > 65535 || file !== `hub_${d.httpPort}.json` || typeof d.csrfToken !== 'string' || !d.csrfToken) continue
    let listeners
    try {
      listeners = await exec('/usr/sbin/lsof', ['-nP', '-a', '-p', String(d.pid), '-iTCP:' + d.httpPort, '-sTCP:LISTEN', '-Fn'], { timeout: 3000 })
    } catch (error) {
      if (error.code === 1) continue
      throw error
    }
    if (!listeners.stdout.split('\n').includes('n127.0.0.1:' + d.httpPort)) continue
    if (live) throw new Error('Multiple Antigravity desktop hubs in the same data directory')
    live = d
  }
  return live
}

function postJson(hub, path, headers, body, method, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: hub.httpPort, method: 'POST', agent: false, path,
      headers: { 'content-type': 'application/json', ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    }, res => {
      const chunks = []
      let bytes = 0
      res.on('error', reject)
      res.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 16 * 1024 * 1024) req.destroy(new Error('Desktop RPC response is too large'))
        else chunks.push(chunk)
      })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode !== 200) {
          let detail = ''
          try {
            const msg = trim(JSON.parse(text)?.message)
            if (msg) detail = `: ${msg.slice(0, 200)}`
          } catch {}
          return reject(new Error(`Antigravity ${method} returned HTTP ${res.statusCode}${detail}`))
        }
        try { resolve(text ? JSON.parse(text) : {}) } catch (err) { reject(err) }
      })
    })
    req.on('error', reject)
    req.end(JSON.stringify(body ?? {}))
  })
}

export const rpc = (hub, method, body, timeoutMs = 15000) =>
  postJson(hub, '/exa.language_server_pb.LanguageServerService/' + method, { 'x-codeium-csrf-token': hub.csrfToken }, body, method, timeoutMs)

export const conversationRpc = (hub, method, body, timeoutMs = 25000) =>
  postJson(hub, '/product.v1.ConversationService/' + method, {
    'connect-protocol-version': '1',
    'x-antigravity-csrf-token': hub.csrfToken,
  }, body, method, timeoutMs)

export function resolveModel(requestedModel, requestedEffort, catalog = [], fallbackDefault = '') {
  const raw = trim(requestedModel)
  const effort = trim(requestedEffort).toLowerCase()
  const ids = new Set(catalog.map(m => m.id))
  let resolved = raw
    ? catalog.find(m => m.id === raw || m.name.toLowerCase() === raw.toLowerCase())?.id || raw
    : fallbackDefault || catalog.find(m => m.default)?.id || ''
  if (resolved && EFFORTS.includes(effort)) {
    const [base, existing] = resolved.split(EFFORT_SUFFIX)
    const candidate = `${existing ? base : resolved}-${effort}`
    if (ids.has(candidate) || (!ids.size && existing)) resolved = candidate
  }
  return resolved
}

const wrapContext = (uri, body) => `Content of persona-context:///${uri}:\n<persona-context>\n${body.trim()}\n</persona-context>`

function buildStartPrompt({ cwd, context, text, home }) {
  const clean = trim(text)
  if (!clean) return ''
  const parts = []
  if (cwd && cwd !== home) parts.push(wrapContext('workspace.txt', `Working directory: ${cwd}`))
  if (trim(context)) parts.push(wrapContext('snapshot.txt', context))
  parts.push(clean)
  return parts.join('\n\n')
}

function isStepDone(steps) {
  const last = steps.findLast(s => ['USER_INPUT', 'PLANNER_RESPONSE', 'GENERIC', 'ERROR_MESSAGE'].includes(s?.type))
  return Boolean(last?.type === 'PLANNER_RESPONSE' && last.status === 'DONE' && trim(last.content) && !last.tool_calls?.length)
}

const parseTimestampMs = v => {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e12 ? v : v * 1000
  if (typeof v === 'string' && v) {
    const ms = Date.parse(v)
    return Number.isFinite(ms) ? ms : 0
  }
  if (v && typeof v === 'object') {
    const sec = Number(v.seconds)
    if (Number.isFinite(sec) && sec > 0) {
      const nanos = Number(v.nanos || 0)
      return sec * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1e6)
    }
  }
  return 0
}

const parseAnnotationViewTimeMs = text => {
  if (typeof text !== 'string' || !text) return 0
  const block = text.match(/last_user_view_time\s*:\s*\{([^}]*)\}/)
  if (block) {
    const secMatch = block[1].match(/seconds\s*:\s*(\d+)/)
    if (secMatch) {
      const sec = Number(secMatch[1])
      const nanosMatch = block[1].match(/nanos\s*:\s*(\d+)/)
      const nanos = nanosMatch ? Number(nanosMatch[1]) : 0
      if (Number.isFinite(sec) && sec > 0) return sec * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1e6)
    }
  }
  const isoMatch = text.match(/last_user_view_time\s*:\s*"([^"]+)"/)
  return isoMatch ? parseTimestampMs(isoMatch[1]) : 0
}

const isViewedOnDesktop = (viewTime, updatedAt) => {
  const viewMs = parseTimestampMs(viewTime)
  const updMs = parseTimestampMs(updatedAt)
  return viewMs > 0 && updMs > 0 && viewMs >= updMs - 2000
}

const explicitInputCount = steps => steps.filter(s => s?.type === 'USER_INPUT' && (!s.source || s.source === 'USER_EXPLICIT')).length
const stepIndexOf = (step, index) => (typeof step?.step_index === 'number' ? step.step_index : index)
const squash = text => String(text || '').replace(/\s+/g, '')
const isNativeExplicitInput = step =>
  step?.type === 'CORTEX_STEP_TYPE_USER_INPUT' &&
  (!step.metadata?.source || step.metadata.source === 'CORTEX_STEP_SOURCE_USER_EXPLICIT')
const nativeStepText = step => {
  const itemsText = Array.isArray(step?.userInput?.items)
    ? step.userInput.items.map(item => item?.text || '').filter(Boolean).join('\n')
    : ''
  return cleanUserText(itemsText || step?.userInput?.userResponse || '')
}

export function createDesktopRuntime({
  dir = join(homedir(), '.gemini', 'antigravity'),
  home = homedir(),
  socketPath,
  log,
  runtime: runtimeOption = 'antigravity-desktop',
  agent: agentOption = 'antigravity-desktop',
  name: nameOption = label,
  launcher: launcherOption = 'antigravity-desktop',
  defaultModel: defaultModelOption = '',
  discover = findHub,
  call = rpc,
  conversationCall,
  hubCacheMs = discover === findHub ? 5000 : 0,
  pollMs = 1000,
  workingPollMs = 1500,
  interruptPollMs = 200,
  interruptTimeoutMs = 5000,
  drainStartTimeoutMs = 4000,
  usageWindowsEveryMs = 5 * 60_000,
  annotationsDebounceMs = 800,
  refreshMs,
} = {}) {
  const runtimeId = trim(runtimeOption) || 'antigravity-desktop'
  if (!RUNTIME_ID_RE.test(runtimeId)) throw new Error('Unsupported Antigravity desktop runtime id')
  const agentId = trim(agentOption) || runtimeId
  if (!RUNTIME_ID_RE.test(agentId)) throw new Error('Unsupported Antigravity desktop agent id')
  const launcherName = trim(launcherOption) || runtimeId
  if (!LAUNCHER_RE.test(launcherName)) throw new Error('Unsupported Antigravity desktop launcher name')
  const displayName = trim(nameOption) || label
  const explicitDefault = trim(defaultModelOption)
  const convFn = typeof conversationCall === 'function' ? conversationCall : call === rpc ? conversationRpc : undefined

  const watched = new Map()
  const selectedModels = new Map() // cascadeId -> { id, stepIndex }
  const stepModels = new Map() // cascadeId -> { stepIndex, native }
  const sessionMeta = new Map()
  const projectCwds = new Map() // projectId -> cwd
  const knownCwds = new Map() // cascadeId -> cwd
  const recentlyCreated = new Map()
  const archivedIds = new Set()
  const sentMsgIds = new Map()
  const sentMsgVersions = new Map() // rawId -> per-session version so sending in one session does not bust others' cache
  const listSummaryCache = new Map()
  const annotationViewCache = new Map() // rawId -> { fileMeta, viewMs }
  const localSeenMs = new Map() // rawId -> epoch ms marked seen via Persona session.seen
  const rewinding = new Set()
  const nativeCuts = new Map() // rawId -> { branch, limit, next }
  const rewoundConfigs = new Map() // rawId -> { userConfig, userAgentSpec?, limit }
  const recentInterrupts = new Map() // rawId -> epoch ms
  const queuedTurns = new Map() // rawId -> Array<QueuedEntry>
  const sendingTurns = new Map() // rawId -> Promise
  const draining = new Map() // rawId -> Promise
  const sendNowRequested = new Set()
  const awaitingTurn = new Map() // rawId -> { dispatchedAt, baseStepCount, sawRunning }
  const drainBackoff = new Map() // rawId -> epoch ms retry-after
  const subagentCaches = createSubagentCaches()
  let cachedHub
  let cachedHubAt = 0
  let catalog = []
  let catalogAt = 0
  let catalogLoaded = false
  let catalogFlight
  let workingPollTimer
  let annotationsWatcher
  let annotationsTimer
  let usageTimer
  let usageFlight
  let usageError = ''
  let usagePlan = ''
  let usagePlanLoaded = false
  let lastUsageAccount
  let lastUsageAt = 0
  let stopped = false

  function raw(id) {
    if (typeof id !== 'string' || !id.startsWith(prefix) || !uuid.test(id.slice(prefix.length))) {
      throw new RpcError('Unknown Antigravity desktop session', 'not_found')
    }
    return id.slice(prefix.length)
  }

  function readConfiguredModel() {
    const file = join(dir, 'settings.json')
    if (!existsSync(file)) return ''
    try {
      return trim(JSON.parse(readFileSync(file, 'utf8'))?.model)
    } catch {
      return ''
    }
  }

  const sentMsgVersionOf = rawId => sentMsgVersions.get(rawId) || 0
  const bumpSentMsgVersion = rawId => setBounded(sentMsgVersions, rawId, sentMsgVersionOf(rawId) + 1, 512)

  const recordClientMsgId = (rawId, ordinal, text, clientMsgId) => {
    if (!clientMsgId) return ''
    const key = `${rawId}:${ordinal}`
    setBounded(sentMsgIds, key, { text: cleanUserText(String(text || '')), clientMsgId }, 512)
    bumpSentMsgVersion(rawId)
    return key
  }

  const nextClientMsgOrdinal = (rawId, baseOrdinal, clientMsgId) => {
    let ordinal = baseOrdinal
    while (sentMsgIds.has(`${rawId}:${ordinal}`)) {
      if (sentMsgIds.get(`${rawId}:${ordinal}`)?.clientMsgId === clientMsgId) return ordinal
      ordinal++
    }
    return ordinal
  }

  const clientMsgIdFor = rawId => (_idx, text, ordinal) => {
    const entry = sentMsgIds.get(`${rawId}:${ordinal}`)
    if (entry && (!entry.text || entry.text === cleanUserText(String(text || '')))) return entry.clientMsgId
  }

  const rememberMeta = (rawId, patch) => setBounded(sessionMeta, rawId, { ...sessionMeta.get(rawId), ...patch, updatedAt: Date.now() }, 500)

  const cutMatches = (cut, rawTr) =>
    Boolean(cut) && cut.branch === rawTr.branch &&
    cut.next === JSON.stringify(rawTr.steps.find((step, index) => stepIndexOf(step, index) >= cut.limit))

  const rememberCut = (rawId, rawTr, limit) => {
    const nextStep = rawTr.steps.find((step, index) => stepIndexOf(step, index) >= limit)
    if (!nextStep) {
      nativeCuts.delete(rawId)
      return
    }
    nativeCuts.set(rawId, { branch: rawTr.branch, limit, next: JSON.stringify(nextStep) })
  }

  function visibleTranscript(rawId) {
    const brainDir = join(dir, 'brain', rawId)
    const rawTr = readTranscript(brainDir, true)
    const cut = nativeCuts.get(rawId)
    let steps = rawTr.steps
    let cutSuffix = ''
    if (cut) {
      if (cutMatches(cut, rawTr)) {
        const filtered = rawTr.steps.filter((step, index) => stepIndexOf(step, index) < cut.limit)
        if (filtered.length < rawTr.steps.length) {
          steps = filtered
          cutSuffix = `:cut:${cut.limit}`
        }
      } else {
        nativeCuts.delete(rawId)
        listSummaryCache.delete(rawId)
      }
    }
    return { brainDir, rawTr, steps, cutSuffix }
  }

  function transcript(id, full = false) {
    const rawId = raw(id)
    const { brainDir, rawTr, steps, cutSuffix } = visibleTranscript(rawId)
    const mapped = stepsToItems(steps, {
      brainDir, full,
      clientMsgIdFor: clientMsgIdFor(rawId),
      clientMsgKey: String(sentMsgVersionOf(rawId)),
      userImage: media => userImage(media, brainDir),
      userImageKey: 'desktop-v1',
    })
    const branchSuffix = rawTr.branch ? `:branch:${rawTr.branch}` : ''
    const revisionSuffix = rawTr.revision ? `:revision:${rawTr.revision}` : ''
    return { ...mapped, steps, history: `${id}:user-media-v1:wake-v1${branchSuffix}${revisionSuffix}${cutSuffix}` }
  }

  function listSummary(id) {
    const rawId = raw(id)
    const brainDir = join(dir, 'brain', rawId)
    const logs = join(brainDir, '.system_generated', 'logs')
    const fullPath = join(logs, 'transcript_full.jsonl')
    const compactPath = join(logs, 'transcript.jsonl')
    const target = existsSync(fullPath) ? fullPath : existsSync(compactPath) ? compactPath : null
    if (!target) {
      listSummaryCache.delete(rawId)
      return { toSeq: 0, lastText: '', turnError: undefined, stepDone: false }
    }
    let fileMeta = ''
    let settled = false
    let size = 0
    try {
      const info = statSync(target, { bigint: true })
      size = Number(info.size)
      fileMeta = [target, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
      settled = Math.max(Number(info.mtimeMs), Number(info.ctimeMs)) <= Date.now() - 1000
    } catch {}
    const cached = listSummaryCache.get(rawId)
    if (cached && fileMeta && cached.fileMeta === fileMeta && (settled || size > 65536)) {
      return cached
    }
    let entry
    if (nativeCuts.has(rawId)) {
      const t = transcript(id, false)
      entry = { fileMeta, toSeq: t.toSeq, lastText: t.lastText, turnError: t.turnError, stepDone: isStepDone(t.steps) }
    } else {
      const s = readTranscriptSummary(brainDir, true)
      entry = { fileMeta, toSeq: s.toSeq, lastText: s.lastText, turnError: s.turnError, stepDone: s.stepDone }
    }
    setBounded(listSummaryCache, rawId, entry, 512)
    return entry
  }

  function readAnnotationViewTimeMs(rawId) {
    const file = join(dir, 'annotations', `${rawId}.pbtxt`)
    let fileMeta = ''
    try {
      const info = statSync(file, { bigint: true })
      fileMeta = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
    } catch {
      annotationViewCache.delete(rawId)
      return 0
    }
    const cached = annotationViewCache.get(rawId)
    if (cached && cached.fileMeta === fileMeta) return cached.viewMs
    let viewMs = 0
    try {
      viewMs = parseAnnotationViewTimeMs(readFileSync(file, 'utf8'))
    } catch {
      viewMs = 0
    }
    setBounded(annotationViewCache, rawId, { fileMeta, viewMs }, 1000)
    return viewMs
  }

  async function getHub(force = false) {
    if (!force && hubCacheMs > 0 && cachedHub && Date.now() - cachedHubAt < hubCacheMs) return cachedHub
    cachedHub = await discover(dir)
    cachedHubAt = Date.now()
    return cachedHub
  }

  async function withHub(fn, { allowOffline = false } = {}) {
    let hub = await getHub(false)
    if (!hub) {
      if (allowOffline) return
      throw new Error('Antigravity Desktop is offline')
    }
    try {
      return await fn(hub)
    } catch (err) {
      if (!RETRY_CODES.has(err?.code)) throw err
      cachedHub = undefined
      cachedHubAt = 0
      hub = await getHub(true)
      if (!hub) {
        if (allowOffline) return
        throw new Error('Antigravity Desktop is offline')
      }
      return await fn(hub)
    }
  }

  const callConv = (hub, method, body) => {
    if (!convFn) throw new RpcError('Antigravity Desktop ConversationService is unavailable', 'unsupported')
    return convFn(hub, method, body)
  }

  async function summaries(hub) {
    const result = await call(hub, 'GetAllCascadeTrajectories', {})
    return result.trajectorySummaries || {}
  }

  async function loadTrajs(hub) {
    try {
      return await summaries(hub)
    } catch (err) {
      if (!convFn || RETRY_CODES.has(err?.code)) throw err
      return {}
    }
  }

  async function listAllConversations(hub) {
    const list = []
    let pageToken = ''
    for (let i = 0; i < 2; i++) {
      const res = await convFn(hub, 'ListConversations', {
        pageSize: 100,
        includeArchived: false,
        ...(pageToken ? { pageToken } : {}),
      })
      if (Array.isArray(res?.conversations)) list.push(...res.conversations)
      pageToken = trim(res?.nextPageToken)
      if (!pageToken) break
    }
    return list
  }

  const publicModels = (list = catalog) => list.map(({ native, supportsImages, supportedMimeTypes, ...model }) => model)

  function launcherEntry(modelsList = publicModels()) {
    const selected = modelsList.find(m => m.default)?.id || explicitDefault || readConfiguredModel()
    return {
      name: launcherName,
      agent: agentId,
      display_name: displayName,
      ...(selected ? { model: selected } : {}),
      models: modelsList,
      prompt_optional: true,
    }
  }

  // The native UI's friendly modelId is Persona's selection id; the enum is what a send's planModel takes.
  async function loadCatalog(hub, cascadeId, refresh = false) {
    if (!refresh && catalogLoaded && catalog.length && Date.now() - catalogAt < 300_000) return catalog
    if (refresh) catalogFlight = undefined
    if (!catalogFlight) {
      catalogFlight = (async () => {
        let next = []
        try {
          const data = await call(hub, 'GetCascadeModelConfigData', cascadeId ? { cascadeId } : {})
          const defaultNative = data.defaultOverrideModelConfig?.modelOrAlias?.model
          const seen = new Set()
          next = (data.clientModelConfigs || []).flatMap(entry => {
            if (entry?.disabled) return []
            const id = entry?.modelId
            const native = entry?.modelOrAlias?.model
            if (typeof id !== 'string' || !id || typeof native !== 'string' || !native || seen.has(id)) return []
            seen.add(id)
            return [{
              id,
              name: entry.label || id,
              native,
              description: entry.tagDescription || '',
              supportsImages: entry.supportsImages,
              supportedMimeTypes: entry.supportedMimeTypes,
              default: Boolean(defaultNative && native === defaultNative),
            }]
          })
        } catch (err) {
          if (RETRY_CODES.has(err?.code)) throw err
        }
        if (!next.length && convFn) {
          try {
            const res = await convFn(hub, 'ListModels', {})
            const rawModels = Array.isArray(res) ? res : Array.isArray(res?.models) ? res.models : []
            const seen = new Set()
            const defId = validModelId(res?.defaultModel)
            next = rawModels.flatMap(item => {
              const id = validModelId(item?.id ?? item?.modelId ?? item?.model)
              if (!id || seen.has(id)) return []
              seen.add(id)
              return [{
                id,
                name: trim(item?.displayName) || trim(item?.label) || trim(item?.name) || id,
                default: Boolean(item?.default === true || item?.isDefault === true || (defId && id === defId)),
              }]
            })
          } catch (err) {
            if (RETRY_CODES.has(err?.code)) throw err
          }
        }
        if (!next.length) {
          const configured = explicitDefault || readConfiguredModel()
          const base = configured ? [{ id: configured, name: configured, default: true }] : []
          const seen = new Set(base.map(m => m.id))
          next = [...base, ...AUTO_ALIASES.filter(a => !seen.has(a.id)).map(a => ({ ...a, default: !configured && a.id === 'pro' }))]
        }
        if (explicitDefault && next.some(m => m.id === explicitDefault)) {
          next = next.map(m => ({ ...m, default: m.id === explicitDefault }))
        }
        catalog = next
        catalogAt = Date.now()
        catalogLoaded = true
        rt.launchersChanged([launcherEntry(publicModels(next))])
        return next
      })().finally(() => { catalogFlight = undefined })
    }
    return catalogFlight
  }

  function lastInputIndex(summary) {
    const index = Number(summary?.lastUserInputStepIndex)
    return Number.isSafeInteger(index) && index >= 0 ? index : -1
  }

  async function currentModel(hub, cascadeId, summary) {
    const index = lastInputIndex(summary)
    const picked = selectedModels.get(cascadeId)
    if (picked) {
      if (index <= picked.stepIndex) return picked.id
      selectedModels.delete(cascadeId)
    }
    if (index < 0) return sessionMeta.get(cascadeId)?.model || ''
    let cached = stepModels.get(cascadeId)
    if (!cached || cached.stepIndex !== index) {
      const tail = await call(hub, 'GetCascadeTrajectorySteps', { cascadeId, stepOffset: index })
      const pc = tail.steps?.[0]?.userInput?.userConfig?.plannerConfig
      cached = { stepIndex: index, native: pc?.requestedModel?.model || pc?.planModel || '' }
      stepModels.set(cascadeId, cached)
    }
    if (!cached.native) return sessionMeta.get(cascadeId)?.model || ''
    const models = await loadCatalog(hub, cascadeId)
    return models.find(model => model.native === cached.native)?.id || sessionMeta.get(cascadeId)?.model || ''
  }

  const ensureWorkingPoll = () => {
    if (stopped || workingPollTimer || workingPollMs <= 0) return
    workingPollTimer = setInterval(() => rt.sessionsChanged(0), workingPollMs)
    workingPollTimer.unref?.()
  }

  const stopWorkingPoll = () => {
    if (!workingPollTimer) return
    clearInterval(workingPollTimer)
    workingPollTimer = undefined
  }

  const stopAnnotationsWatch = () => {
    clearTimeout(annotationsTimer)
    annotationsTimer = undefined
    if (!annotationsWatcher) return
    try { annotationsWatcher.close() } catch {}
    annotationsWatcher = undefined
  }

  const startAnnotationsWatch = () => {
    if (stopped || annotationsWatcher || annotationsDebounceMs < 0) return
    const annDir = join(dir, 'annotations')
    if (!existsSync(annDir)) return
    try {
      annotationsWatcher = watch(annDir, (_event, filename) => {
        if (stopped || workingPollTimer) return
        if (filename && !String(filename).endsWith('.pbtxt')) return
        clearTimeout(annotationsTimer)
        annotationsTimer = setTimeout(() => {
          annotationsTimer = undefined
          if (!stopped && !workingPollTimer) rt.sessionsChanged(0)
        }, annotationsDebounceMs)
        annotationsTimer.unref?.()
      })
      annotationsWatcher.unref?.()
      annotationsWatcher.on('error', () => stopAnnotationsWatch())
    } catch {
      annotationsWatcher = undefined
    }
  }

  async function refreshUsageWindows({ force = false } = {}) {
    if (stopped || !rt.nodeHas('usage_windows')) return
    if (!force && lastUsageAccount && Date.now() - lastUsageAt < 30_000) {
      rt.usageWindows(lastUsageAccount)
      return
    }
    if (usageFlight) return usageFlight
    const flight = (async () => {
      try {
        const account = await withHub(async hub => {
          let quota
          try {
            quota = await call(hub, 'RetrieveUserQuotaSummary', { request: { forceRefresh: true } })
          } catch (err) {
            if (RETRY_CODES.has(err?.code)) throw err
            quota = await call(hub, 'RetrieveUserQuotaSummary', { request: { forceRefresh: false } })
          }
          if (!quota || typeof quota.response !== 'object' || quota.response === null) return null
          if (!usagePlanLoaded) {
            usagePlanLoaded = true
            try {
              const status = await call(hub, 'GetUserStatus', {})
              usagePlan = trim(status?.userStatus?.planStatus?.planInfo?.planName)
            } catch {}
          }
          return usageAccountFromQuota(quota, new Date(), { plan: usagePlan })
        }, { allowOffline: true })
        if (stopped || !account) return
        if (account.windows.length > 0 || lastUsageAccount) {
          lastUsageAccount = account.windows.length > 0 ? account : undefined
          lastUsageAt = Date.now()
          rt.usageWindows(account)
        }
        usageError = ''
      } catch (err) {
        if (!stopped && err?.message && usageError !== err.message) {
          usageError = err.message
          log?.(`antigravity-desktop usage windows: ${err.message}`)
        }
      }
    })()
    usageFlight = flight
    flight.finally(() => { if (usageFlight === flight) usageFlight = undefined })
    return flight
  }

  async function confirmExists(hub, cascadeId) {
    if (!convFn) throw new RpcError('Desktop session no longer listed', 'not_found')
    try {
      const res = await convFn(hub, 'GetConversation', { conversationId: cascadeId })
      return res?.conversation ?? res
    } catch (err) {
      throw RETRY_CODES.has(err?.code) ? err : new RpcError('Desktop session no longer listed', 'not_found')
    }
  }

  function buildQueuedEntry(params, media) {
    const rawText = typeof params.text === 'string' ? params.text : ''
    const context = typeof params.context === 'string' && params.context.trim() ? params.context : undefined
    const images = Array.isArray(params.images)
      ? params.images
          .filter(im => typeof im?.data === 'string' && im.data)
          .map(im => ({ mime: im.mime || im.media_type || 'image/png', data: im.data }))
      : []
    return {
      rawText,
      displayText: rawText,
      context,
      images,
      media,
      clientMsgId: typeof params.client_msg_id === 'string' && params.client_msg_id ? params.client_msg_id : undefined,
    }
  }

  function mergeQueuedEntries(entries) {
    if (entries.length === 1) return entries[0]
    const rawText = entries.map(e => e.rawText).filter(t => t.trim()).join('\n\n')
    const context = entries.map(e => e.context).filter(c => trim(c)).join('\n\n') || undefined
    const images = entries.flatMap(e => e.images)
    const media = entries.flatMap(e => e.media)
    return {
      rawText,
      displayText: rawText,
      context,
      images,
      media,
      clientMsgId: entries[0].clientMsgId,
    }
  }

  async function isNativeWorking(hub, cascadeId, summary, existingConv) {
    if (summary?.status === 'CASCADE_RUN_STATUS_RUNNING') return true
    if (!convFn) return false
    let conv = existingConv
    if (!conv) {
      try {
        const res = await convFn(hub, 'GetConversation', { conversationId: cascadeId })
        conv = res?.conversation ?? res
      } catch (err) {
        if (RETRY_CODES.has(err?.code)) throw err
      }
    }
    const runState = conv?.state?.runState
    return runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING'
  }

  async function prepareSend(hub, cascadeId, entry, { checkWorking = false } = {}) {
    const text = [entry.context, entry.rawText].filter(Boolean).join('\n\n')
    const fields = {
      items: text.trim() ? [{ text }] : [],
      ...(entry.media.length && { media: entry.media }),
      ...(entry.clientMsgId && { clientMessageId: entry.clientMsgId }),
    }
    const summary = (await loadTrajs(hub))[cascadeId]
    const meta = sessionMeta.get(cascadeId)
    const savedRewind = rewoundConfigs.get(cascadeId)
    let conv
    if (summary) {
      const index = lastInputIndex(summary)
      let gotConfig = false
      if (index >= 0) {
        try {
          const tail = await call(hub, 'GetCascadeTrajectorySteps', { cascadeId, stepOffset: index })
          const previous = tail.steps?.[0]?.userInput
          if (previous?.userConfig?.plannerConfig) {
            fields.cascadeConfig = structuredClone(previous.userConfig)
            if (previous.userAgentSpec) fields.customAgentSpec = previous.userAgentSpec
            gotConfig = true
          }
        } catch (err) {
          if (!meta?.createdViaConv && !savedRewind && (!convFn || RETRY_CODES.has(err?.code))) throw err
        }
      }
      if (!gotConfig && savedRewind?.userConfig?.plannerConfig) {
        fields.cascadeConfig = structuredClone(savedRewind.userConfig)
        if (savedRewind.userAgentSpec) fields.customAgentSpec = savedRewind.userAgentSpec
        gotConfig = true
      }
      if (!gotConfig && !meta?.createdViaConv) {
        if (!convFn) {
          throw new Error(index >= 0
            ? 'Send a message in Antigravity Desktop to initialize the session configuration'
            : 'Send the first message in Antigravity Desktop')
        }
        conv = await confirmExists(hub, cascadeId)
      }
    } else {
      conv = await confirmExists(hub, cascadeId)
    }
    const picked = selectedModels.get(cascadeId)
    const index = lastInputIndex(summary)
    if (fields.cascadeConfig?.plannerConfig && picked && index <= picked.stepIndex) {
      const models = await loadCatalog(hub, cascadeId)
      const model = models.find(m => m.id === picked.id)
      if (model?.native) {
        fields.cascadeConfig.plannerConfig.planModel = model.native
        if (fields.cascadeConfig.plannerConfig.requestedModel) {
          fields.cascadeConfig.plannerConfig.requestedModel = { model: model.native }
        }
      }
    }
    if (fields.media?.length) {
      const models = await loadCatalog(hub, cascadeId)
      const planner = fields.cascadeConfig?.plannerConfig
      const targetNative = planner?.requestedModel?.model || planner?.planModel
      const selectedId = picked?.id || meta?.model
      const model = (targetNative && models.find(m => m.native === targetNative)) ||
        (selectedId && models.find(m => m.id === selectedId))
      checkModelMedia(model, fields.media)
    }
    const working = checkWorking ? await isNativeWorking(hub, cascadeId, summary, conv) : false
    const baseStepCount = Math.max(Number(summary?.stepCount) || 0, listSummary(prefix + cascadeId).toSeq || 0)
    return { fields, working, baseStepCount }
  }

  async function dispatchPrepared(hub, cascadeId, entry, prep) {
    let recordedKey = ''
    if (entry.clientMsgId) {
      const baseOrdinal = explicitInputCount(visibleTranscript(cascadeId).steps) + 1
      const ordinal = nextClientMsgOrdinal(cascadeId, baseOrdinal, entry.clientMsgId)
      const existed = sentMsgIds.get(`${cascadeId}:${ordinal}`)?.clientMsgId === entry.clientMsgId
      recordedKey = recordClientMsgId(cascadeId, ordinal, entry.rawText, entry.clientMsgId)
      if (existed) recordedKey = ''
    }
    try {
      await call(hub, 'SendUserCascadeMessage', { cascadeId, ...prep.fields })
    } catch (err) {
      if (recordedKey && sentMsgIds.get(recordedKey)?.clientMsgId === entry.clientMsgId) {
        sentMsgIds.delete(recordedKey)
        bumpSentMsgVersion(cascadeId)
      }
      throw err
    }
    rewoundConfigs.delete(cascadeId)
  }

  async function cancelAndAwaitIdle(hub, cascadeId, { checkTrajectory = false } = {}) {
    await call(hub, 'CancelCascadeInvocation', { cascadeId })
    if (interruptTimeoutMs <= 0 || (!convFn && !checkTrajectory)) return false
    const deadline = Date.now() + interruptTimeoutMs
    for (;;) {
      try {
        if (convFn) {
          const res = await convFn(hub, 'GetConversation', { conversationId: cascadeId })
          const state = (res?.conversation ?? res)?.state?.runState
          if (state === 'RUN_STATE_IDLE') {
            const traj = (await loadTrajs(hub))[cascadeId]
            if (traj?.status !== 'CASCADE_RUN_STATUS_RUNNING') return true
          } else if (!state) {
            return false
          }
        } else {
          const traj = (await loadTrajs(hub))[cascadeId]
          if (traj?.status !== 'CASCADE_RUN_STATUS_RUNNING') return true
        }
      } catch {
        return false
      }
      if (Date.now() >= deadline) return false
      await delay(Math.min(interruptPollMs, Math.max(1, deadline - Date.now())))
    }
  }

  function drainQueue(cascadeId, { hub: existingHub, forceMerge = false } = {}) {
    if (stopped || draining.has(cascadeId) || archivedIds.has(cascadeId) || rewinding.has(cascadeId)) return Promise.resolve()
    const queue = queuedTurns.get(cascadeId)
    if (!queue?.length) return Promise.resolve()
    if (!forceMerge && (drainBackoff.get(cascadeId) || 0) > Date.now()) return Promise.resolve()

    const flushAll = forceMerge || sendNowRequested.delete(cascadeId)
    const taken = flushAll ? queue.splice(0, queue.length) : [queue.shift()]
    if (queue.length === 0) queuedTurns.delete(cascadeId)
    const entry = mergeQueuedEntries(taken)

    const flight = (async () => {
      try {
        const runOnHub = async hub => {
          const prep = await prepareSend(hub, cascadeId, entry, { checkWorking: false })
          await dispatchPrepared(hub, cascadeId, entry, prep)
          return prep.baseStepCount
        }
        const baseStepCount = existingHub ? await runOnHub(existingHub) : await withHub(runOnHub)
        drainBackoff.delete(cascadeId)
        if (!stopped && (queuedTurns.get(cascadeId)?.length ?? 0) > 0) {
          awaitingTurn.set(cascadeId, { dispatchedAt: Date.now(), baseStepCount, sawRunning: false })
        }
        ensureWorkingPoll()
      } catch (err) {
        const permanent = err?.code === 'not_found' || err?.code === 'bad_request' || err?.code === 'unsupported'
        if (!stopped && !archivedIds.has(cascadeId) && !permanent) {
          const cur = queuedTurns.get(cascadeId) || []
          queuedTurns.set(cascadeId, [...taken, ...cur])
          if (flushAll && taken.length > 1) sendNowRequested.add(cascadeId)
          drainBackoff.set(cascadeId, Date.now() + 3000)
          ensureWorkingPoll()
        }
        log?.(`antigravity-desktop queue drain (${cascadeId}): ${err?.message || err}`)
      } finally {
        if (draining.get(cascadeId) === flight) draining.delete(cascadeId)
        if (!stopped) rt.sessionsChanged(0)
      }
    })()
    draining.set(cascadeId, flight)
    rt.sessionsChanged(0)
    return flight
  }

  const updateConversation = (rawId, annotations) =>
    withHub(hub => callConv(hub, 'UpdateConversation', { conversationId: rawId, annotations }))

  const initialLauncher = launcherEntry([])

  const rt = createRuntime({
    async listSessions() {
      const fetched = await withHub(async hub => {
        let convs = null
        if (convFn) {
          try {
            convs = await listAllConversations(hub)
          } catch (err) {
            if (RETRY_CODES.has(err?.code)) throw err
          }
        }
        return { hub, convs, trajs: await (convs ? loadTrajs(hub) : summaries(hub)) }
      }, { allowOffline: true })
      if (!fetched) {
        stopWorkingPoll()
        return []
      }
      const { hub, convs, trajs } = fetched
      const now = Date.now()
      for (const [id, info] of recentlyCreated) {
        if (now - info.createdAt > 120_000) recentlyCreated.delete(id)
      }
      for (const id of stepModels.keys()) {
        if (!Object.hasOwn(trajs, id)) stepModels.delete(id)
      }
      const byId = new Map()
      const listedConvIds = convs !== null ? new Set() : null
      const excludedIds = new Set(archivedIds)
      if (convs !== null) {
        for (const conv of convs) {
          const id = conv?.id
          if (!id || !uuid.test(id)) continue
          if (conv?.annotations?.archived === true || (Array.isArray(conv?.metadata?.tags) && conv.metadata.tags.includes(PROBE_TAG))) {
            excludedIds.add(id)
            continue
          }
          byId.set(id, conv)
          listedConvIds.add(id)
        }
      }
      for (const key of Object.keys(trajs)) {
        if (!uuid.test(key) || byId.has(key) || excludedIds.has(key)) continue
        if (trajs[key]?.annotations?.archived === true) {
          excludedIds.add(key)
          continue
        }
        byId.set(key, null)
      }
      for (const [id, info] of recentlyCreated) {
        if (!byId.has(id) && !excludedIds.has(id)) {
          const iso = new Date(info.createdAt).toISOString()
          byId.set(id, {
            id,
            metadata: { createTime: iso },
            annotations: info.title ? { title: info.title } : {},
            state: { runState: info.working ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE', updateTime: iso },
          })
        }
      }

      const trajectoryCwd = traj => workspacePathOf({
        WorkspaceURIs: [
          ...(traj?.workspaces?.map(w => w?.workspaceFolderAbsoluteUri) || []),
          ...(traj?.trajectoryMetadata?.workspaces?.map(w => w?.workspaceFolderAbsoluteUri) || []),
          ...(Array.isArray(traj?.trajectoryMetadata?.workspaceUris) ? traj.trajectoryMetadata.workspaceUris : []),
        ].filter(Boolean),
      })
      for (const [key, traj] of Object.entries(trajs)) {
        const trajCwd = trajectoryCwd(traj)
        if (!trajCwd) continue
        setBounded(knownCwds, key, trajCwd, 1000)
        const projectId = trim(traj?.trajectoryMetadata?.projectId) || trim(byId.get(key)?.metadata?.projectId)
        if (projectId) setBounded(projectCwds, projectId, trajCwd, 500)
      }

      const rows = []
      const bySession = new Map()
      const summariesRead = new Map()
      for (const [key, conv] of byId) {
        const traj = trajs[key]
        const meta = sessionMeta.get(key) || {}
        const session_id = prefix + key
        const updated_at = conv?.state?.updateTime || traj?.lastModifiedTime || traj?.createdTime || conv?.metadata?.createTime || (meta.createdAt ? new Date(meta.createdAt).toISOString() : undefined)
        const queue = queuedTurns.get(key)
        const hasQueued = Boolean(queue?.length)
        const nativeIsWorking = conv?.state?.runState === 'RUN_STATE_RUNNING' ||
          conv?.state?.runState === 'RUN_STATE_CANCELLING' ||
          traj?.status === 'CASCADE_RUN_STATUS_RUNNING'
        const awaiting = awaitingTurn.get(key)
        if (awaiting) {
          const t = listSummary(session_id)
          summariesRead.set(session_id, t)
          const stepCount = Math.max(t.toSeq || 0, Number(traj?.stepCount) || 0)
          if (nativeIsWorking) {
            awaiting.sawRunning = true
          } else if (awaiting.sawRunning || stepCount >= awaiting.baseStepCount + 2 || now - awaiting.dispatchedAt >= drainStartTimeoutMs) {
            awaitingTurn.delete(key)
          }
        }
        const stillAwaiting = awaitingTurn.has(key)
        if (hasQueued && !nativeIsWorking && !draining.has(key) && !sendingTurns.has(key) && !stillAwaiting && !rewinding.has(key) && !archivedIds.has(key)) {
          void drainQueue(key)
        }
        const status = (hasQueued || draining.has(key) || stillAwaiting || nativeIsWorking) ? 'working' : 'idle'
        const projectId = trim(conv?.metadata?.projectId) || trim(traj?.trajectoryMetadata?.projectId)
        const trajCwd = trajectoryCwd(traj)
        const cwd = meta.cwd || trajCwd || (projectId && projectCwds.get(projectId)) || knownCwds.get(key) || ''
        if (cwd) {
          setBounded(knownCwds, key, cwd, 1000)
          if (projectId && !projectCwds.has(projectId)) setBounded(projectCwds, projectId, cwd, 500)
        }
        const title = trim(conv?.annotations?.title) || trim(meta.title) || trim(conv?.state?.summary) || trim(traj?.summary) || (cwd ? basename(cwd) : '') || displayName
        bySession.set(session_id, { key, conv, value: traj })
        rows.push({
          session_id,
          title,
          cwd,
          agent_label: displayName,
          space_id: cwd,
          space_name: basename(cwd),
          updated_at,
          launcher: launcherName,
          capabilities: { modes: false },
          rev: Math.max(1, Number(traj?.stepCount) || 1),
          status,
          ...(hasQueued ? { queued: queue.map(q => q.displayText) } : {}),
          ...(meta.startedByPersona ? { started_by_persona: true } : {}),
        })
      }

      const kept = selectDesktopSessions({
        dir, prefix, label: displayName, allSummaries: trajs, listedConvIds, rows, recent: (list, opts) => rt.recent(list, opts), caches: subagentCaches,
      })
      const viewMsCache = new Map()
      const viewMsOf = rawId => {
        if (viewMsCache.has(rawId)) return viewMsCache.get(rawId)
        const info = bySession.get(prefix + rawId)
        const viewMs = Math.max(
          parseTimestampMs(info?.conv?.annotations?.lastUserViewTime),
          parseTimestampMs(info?.value?.annotations?.lastUserViewTime),
          readAnnotationViewTimeMs(rawId),
          localSeenMs.get(rawId) || 0,
        )
        viewMsCache.set(rawId, viewMs)
        return viewMs
      }
      let anyWorking = false
      for (const row of kept) {
        const info = bySession.get(row.session_id)
        const key = info?.key
        const traj = info?.value
        const t = summariesRead.get(row.session_id) ?? listSummary(row.session_id)
        row.rev = Math.max(1, t.toSeq || Number(traj?.stepCount) || 1)
        if (t.lastText) row.last_text = t.lastText
        if (row.status === 'working') {
          anyWorking = true
        } else {
          if (!row.is_subagent && t.stepDone) {
            const viewedSelf = key ? isViewedOnDesktop(viewMsOf(key), row.updated_at) : false
            const parentKey = row.parent_agent_id ? row.parent_agent_id.slice(prefix.length) : ''
            const viewedParent = parentKey ? isViewedOnDesktop(viewMsOf(parentKey), row.updated_at) : false
            if (!viewedSelf && !viewedParent) row.status = 'done'
          }
          if (t.turnError) Object.assign(row, t.turnError)
        }
      }
      if (anyWorking) ensureWorkingPoll()
      else stopWorkingPoll()
      startAnnotationsWatch()
      await Promise.all(kept.map(async row => {
        const meta = bySession.get(row.session_id)
        const model = meta ? await currentModel(hub, meta.key, meta.value).catch(() => sessionMeta.get(meta.key)?.model || '') : ''
        if (model) row.model = model
      }))
      if (!catalogLoaded) await loadCatalog(hub).catch(() => {})
      if (!lastUsageAt && rt.nodeHas('usage_windows')) void refreshUsageWindows()
      return kept
    },

    items(params) {
      const { items: allItems, toSeq, history } = transcript(params.session_id)
      if (params?.user_inputs === true) {
        const inputs = allItems.filter(it => it.role === 'user' && (it.kind === 'text' || it.kind === 'image') && !it.tool_use_id)
        return { items: inputs, has_more: false, from_seq: inputs[0]?.seq ?? 0, to_seq: toSeq, history }
      }
      return page(allItems, params, { toSeq, history })
    },

    cursor(sessionId) {
      const { toSeq, history } = transcript(sessionId)
      return { to_seq: toSeq, history }
    },

    item(params) {
      const item = transcript(params.session_id, true).items.find(it => it.id === params.item_id)
      if (!item) throw new RpcError('Unknown desktop transcript item', 'not_found')
      return item
    },

    async image(params) {
      const { brainDir, steps } = visibleTranscript(raw(params.session_id))
      const item = stepsToItems(steps, { userImage: media => userImage(media, brainDir), userImageKey: 'desktop-v1' }).items
        .find(it => it.id === params.item_id && it.kind === 'image')
      if (!item) throw mediaError('missing', 'not_found')
      const step = steps.find((step, i) => (typeof step.step_index === 'number' ? step.step_index : i) + 1 === item.seq)
      const index = Number(item.id.slice(item.id.lastIndexOf('#') + 1)) - 1
      return readUserImage(step?.media?.[index], brainDir)
    },

    watchChanged(id, on, options) {
      clearInterval(watched.get(id)?.timer)
      watched.delete(id)
      if (!on || options?.transcript) return
      let previous = transcript(id)
      const sync = () => {
        const current = transcript(id)
        const rewritten = current.history !== previous.history
        if (rewritten || current.toSeq !== previous.toSeq) {
          let deltaItems = []
          let fromSeq = previous.toSeq
          if (rewritten) {
            if (current.toSeq === 0 || current.items.length <= 40) {
              deltaItems = current.items
              fromSeq = 0
            } else {
              fromSeq = current.toSeq
            }
          } else {
            let cut = current.items.length
            while (cut > 0 && current.items[cut - 1].seq > previous.toSeq) cut--
            deltaItems = current.items.slice(cut)
          }
          rt.append(id, { items: deltaItems, fromSeq, toSeq: current.toSeq, history: current.history })
          previous = current
          rt.sessionsChanged(queuedTurns.get(raw(id))?.length ? 0 : undefined)
        }
      }
      const timer = setInterval(sync, pollMs)
      timer.unref?.()
      watched.set(id, { timer, sync })
    },

    async start(params = {}) {
      if (params.images?.length) throw new RpcError('Desktop session start accepts text prompts; send images after creating the session', 'unsupported')
      const cwd = trim(params.cwd)
      const rawPrompt = trim(params.prompt)
      const explicitTitle = trim(params.title)
      const initialText = buildStartPrompt({ cwd, context: params.context, text: rawPrompt, home })
      return withHub(async hub => {
        if (!convFn) throw new RpcError('Antigravity Desktop ConversationService is unavailable', 'unsupported')
        if (!catalogLoaded) {
          try {
            await loadCatalog(hub)
          } catch (err) {
            if (RETRY_CODES.has(err?.code)) throw err
          }
        }
        const resolvedModel = resolveModel(params.model, params.effort, catalog, explicitDefault || readConfiguredModel())
        const res = await callConv(hub, 'CreateConversation', {
          ...(resolvedModel ? { model: resolvedModel } : {}),
          tags: ['persona'],
          ...(explicitTitle ? { title: explicitTitle } : {}),
          ...(initialText ? { prompt: [{ text: initialText }] } : {}),
        })
        const conv = res?.conversation ?? res
        const rawId = conv?.id
        if (typeof rawId !== 'string' || !uuid.test(rawId)) {
          throw new Error('Antigravity CreateConversation returned no conversation ID')
        }
        const now = Date.now()
        const nowIso = conv?.metadata?.createTime || conv?.state?.updateTime || new Date(now).toISOString()
        const title = trim(conv?.annotations?.title) || explicitTitle || (rawPrompt ? snippet(rawPrompt, 60) : '') || (cwd ? basename(cwd) : '') || displayName
        archivedIds.delete(rawId)
        rememberMeta(rawId, { cwd, model: resolvedModel || undefined, title: explicitTitle || undefined, createdAt: now, startedByPersona: true, createdViaConv: true })
        if (initialText && params.client_msg_id) recordClientMsgId(rawId, 1, rawPrompt, params.client_msg_id)
        recentlyCreated.set(rawId, { createdAt: now, title, working: Boolean(initialText) })
        if (initialText) ensureWorkingPoll()
        return {
          session: {
            session_id: prefix + rawId,
            title,
            cwd,
            status: initialText ? 'working' : 'idle',
            updated_at: nowIso,
            rev: 1,
            ...(resolvedModel ? { model: resolvedModel } : {}),
            launcher: launcherName,
            agent_label: displayName,
            started_by_persona: true,
            capabilities: { modes: false },
            space_id: cwd,
            space_name: basename(cwd),
          },
        }
      })
    },

    async send(params) {
      const cascadeId = raw(params.session_id)
      const media = inputMedia(params.images)
      if (!params.text?.trim() && !media.length) throw mediaError('empty')
      const entry = buildQueuedEntry(params, media)
      while (sendingTurns.has(cascadeId)) {
        await sendingTurns.get(cascadeId).catch(() => {})
      }
      if (rewinding.has(cascadeId)) {
        throw new RpcError('The conversation is being rewound', 'rewind_busy')
      }
      let queuedResult = false
      const flight = (async () => {
        await withHub(async hub => {
          const prep = await prepareSend(hub, cascadeId, entry, { checkWorking: true })
          const busy = prep.working ||
            draining.has(cascadeId) ||
            awaitingTurn.has(cascadeId) ||
            (queuedTurns.get(cascadeId)?.length ?? 0) > 0
          if (busy) {
            let queue = queuedTurns.get(cascadeId)
            if (!queue) queuedTurns.set(cascadeId, (queue = []))
            queue.push(entry)
            queuedResult = true
            return
          }
          await dispatchPrepared(hub, cascadeId, entry, prep)
        })
      })()
      sendingTurns.set(cascadeId, flight)
      try {
        await flight
      } finally {
        if (sendingTurns.get(cascadeId) === flight) sendingTurns.delete(cascadeId)
      }
      ensureWorkingPoll()
      rt.sessionsChanged(0)
      return queuedResult ? { ok: true, queued: true } : { ok: true }
    },

    async editQueue(params) {
      const cascadeId = raw(params.session_id)
      const queue = queuedTurns.get(cascadeId)
      if (!queue?.length) {
        throw new RpcError('nothing is queued for the conversation any more', 'nothing_queued')
      }
      const texts = queue.map(q => q.displayText)
      const images = queue.map(q => (q.images.length ? q.images.map(im => ({ mime: im.mime, data: im.data })) : null))
      const answer = images.some(Boolean) ? { queue: texts, images } : { queue: texts }
      const keep = Array.isArray(params.keep) ? params.keep : []
      const seen = new Set()
      for (const k of keep) {
        if (!Number.isInteger(k) || k < 0 || k >= queue.length || seen.has(k)) {
          throw new RpcError('the queue changed meanwhile: look again', 'queue_changed')
        }
        seen.add(k)
      }
      const next = keep.map(k => queue[k])
      if (next.length > 0) queuedTurns.set(cascadeId, next)
      else {
        queuedTurns.delete(cascadeId)
        sendNowRequested.delete(cascadeId)
      }
      rt.sessionsChanged(0)
      return answer
    },

    async sendQueueNow(params) {
      const cascadeId = raw(params.session_id)
      while (sendingTurns.has(cascadeId)) {
        await sendingTurns.get(cascadeId).catch(() => {})
      }
      while (draining.has(cascadeId)) {
        await draining.get(cascadeId).catch(() => {})
      }
      const queue = queuedTurns.get(cascadeId)
      if (!queue?.length) {
        throw new RpcError('nothing is queued for the conversation any more', 'nothing_queued')
      }
      const combined = queue.length > 1 ? queue.slice(1).map(q => q.displayText) : undefined
      await withHub(async hub => {
        const summary = (await loadTrajs(hub))[cascadeId]
        let conv
        if (!summary) conv = await confirmExists(hub, cascadeId)
        const working = await isNativeWorking(hub, cascadeId, summary, conv)
        if (working) {
          sendNowRequested.add(cascadeId)
          const settled = await cancelAndAwaitIdle(hub, cascadeId, { checkTrajectory: true })
          setBounded(recentInterrupts, cascadeId, Date.now(), 128)
          if (settled) {
            awaitingTurn.delete(cascadeId)
            await drainQueue(cascadeId, { hub, forceMerge: true })
          } else {
            ensureWorkingPoll()
          }
        } else {
          awaitingTurn.delete(cascadeId)
          await drainQueue(cascadeId, { hub, forceMerge: true })
        }
      })
      rt.sessionsChanged(0)
      return combined?.length ? { sent: true, combined } : { sent: true }
    },

    async interrupt(params) {
      const cascadeId = raw(params.session_id)
      let settled = false
      await withHub(async hub => {
        if (!(await loadTrajs(hub))[cascadeId]) await confirmExists(hub, cascadeId)
        settled = await cancelAndAwaitIdle(hub, cascadeId)
      })
      setBounded(recentInterrupts, cascadeId, Date.now(), 128)
      if (settled && (queuedTurns.get(cascadeId)?.length ?? 0) > 0) {
        awaitingTurn.delete(cascadeId)
        void drainQueue(cascadeId)
        settled = false
      }
      rt.sessionsChanged(0)
      return settled ? { ok: true, settled: true } : { ok: true }
    },

    async rewind(params) {
      const rawId = raw(params.session_id)
      const sid = prefix + rawId
      if (params.restore !== 'conversation') {
        throw new RpcError('This session supports conversation rewind', 'rewind_unsupported')
      }
      if (typeof params.prompt !== 'string' || !params.prompt.trim() || !Number.isInteger(params.occurrence) || params.occurrence < 1 ||
          (params.prompts_after !== undefined && (!Number.isInteger(params.prompts_after) || params.prompts_after < 0))) {
        throw new RpcError('A rewind needs the message and its current position', 'bad_params')
      }
      if (archivedIds.has(rawId)) throw new RpcError('The session is closed', 'rewind_unsupported')
      if (rewinding.has(rawId) || draining.has(rawId) || awaitingTurn.has(rawId) || (queuedTurns.get(rawId)?.length ?? 0) > 0) {
        throw new RpcError('Wait for the current turn to finish before rewinding', 'rewind_busy')
      }
      const { brainDir, steps } = visibleTranscript(rawId)
      const exportedInputs = steps.flatMap((step, i) =>
        step?.type === 'USER_INPUT' && (!step.source || step.source === 'USER_EXPLICIT') &&
          (cleanUserText(step.content) || (Array.isArray(step.media) && step.media.some(m => userImage(m, brainDir))))
          ? [{ index: stepIndexOf(step, i), shown: cleanUserText(step.content) }]
          : []
      )
      const want = squash(params.prompt)
      const matches = exportedInputs.filter(input => squash(input.shown) === want)
      const target = matches.at(-params.occurrence)
      if (!target || (params.prompts_after !== undefined && exportedInputs.length - 1 - exportedInputs.indexOf(target) !== params.prompts_after)) {
        throw new RpcError('The selected message moved. Reload the conversation before rewinding', 'rewind_mismatch')
      }
      rewinding.add(rawId)
      try {
        return await withHub(async hub => {
          const checkIdle = async () => {
            const [trajs, convRes] = await Promise.all([
              loadTrajs(hub),
              convFn ? convFn(hub, 'GetConversation', { conversationId: rawId }).catch(() => null) : Promise.resolve(null),
            ])
            const traj = trajs[rawId]
            const conv = convRes?.conversation ?? convRes
            if (!traj && !conv) throw new RpcError('Desktop session no longer listed', 'not_found')
            const convState = conv?.state?.runState
            const trajStatus = traj?.status
            return !(convState === 'RUN_STATE_RUNNING' || convState === 'RUN_STATE_CANCELLING' || trajStatus === 'CASCADE_RUN_STATUS_RUNNING')
          }
          let idleNow = await checkIdle()
          const interruptedAt = recentInterrupts.get(rawId) || 0
          if (!idleNow && interruptedAt && Date.now() - interruptedAt < 10_000 && interruptTimeoutMs > 0) {
            const deadline = Date.now() + Math.min(interruptTimeoutMs, 3000)
            while (!idleNow && Date.now() < deadline) {
              await delay(Math.min(interruptPollMs, 150, Math.max(1, deadline - Date.now())))
              idleNow = await checkIdle()
            }
          }
          if (!idleNow) {
            throw new RpcError('Wait for the current turn to finish before rewinding', 'rewind_busy')
          }

          // Bounded tail fetch avoids >16MB GetCascadeTrajectory responses on long Desktop conversations.
          const tail = await call(hub, 'GetCascadeTrajectorySteps', {
            cascadeId: rawId,
            stepOffset: target.index,
            disableRehydration: true,
          })
          const tailSteps = Array.isArray(tail?.steps) ? tail.steps : []
          const first = tailSteps[0]
          if (!isNativeExplicitInput(first)) {
            throw new RpcError('The selected message moved. Reload the conversation before rewinding', 'rewind_mismatch')
          }
          const nativeText = nativeStepText(first)
          if (!nativeText || (squash(target.shown.replace(/^\/plan\s+/, '')) !== squash(nativeText) && squash(target.shown) !== squash(nativeText))) {
            throw new RpcError('The selected message moved. Reload the conversation before rewinding', 'rewind_mismatch')
          }
          const nativeAfter = tailSteps.slice(1).filter(isNativeExplicitInput).length
          if (params.prompts_after !== undefined && nativeAfter !== params.prompts_after) {
            throw new RpcError('The selected message moved. Reload the conversation before rewinding', 'rewind_mismatch')
          }
          if (first.userInput?.userConfig?.plannerConfig) {
            setBounded(rewoundConfigs, rawId, {
              userConfig: structuredClone(first.userInput.userConfig),
              ...(first.userInput.userAgentSpec ? { userAgentSpec: first.userInput.userAgentSpec } : {}),
              limit: target.index,
            }, 128)
          }

          await call(hub, 'RevertToCascadeStep', {
            cascadeId: rawId,
            stepIndex: target.index - 1,
            conversationOnly: true,
            suppressErrorStep: true,
          })

          const afterOffset = target.index > 0 ? target.index - 1 : 0
          const after = await call(hub, 'GetCascadeTrajectorySteps', {
            cascadeId: rawId,
            stepOffset: afterOffset,
            disableRehydration: true,
          })
          const afterSteps = Array.isArray(after?.steps) ? after.steps : []
          const afterExact = target.index === 0 ? afterSteps.length === 0 : afterSteps.length === 1
          if (!afterExact) {
            throw new RpcError('The native conversation changed during rewind. Reload its history', 'rewind_failed')
          }

          for (const k of sentMsgIds.keys()) if (k.startsWith(`${rawId}:`)) sentMsgIds.delete(k)
          bumpSentMsgVersion(rawId)
          listSummaryCache.delete(rawId)
          stepModels.delete(rawId)
          recentInterrupts.delete(rawId)
          rememberCut(rawId, readTranscript(brainDir, true), target.index)
          watched.get(sid)?.sync()
          rt.sessionsChanged(0)
          return { prompt: nativeText || target.shown, restore: 'conversation', code_restored: false, input_cleared: true }
        })
      } finally {
        rewinding.delete(rawId)
      }
    },

    async rename(params) {
      const rawId = raw(params.session_id)
      const title = trim(params?.title)
      if (!title) return { ok: true }
      await updateConversation(rawId, { title })
      rememberMeta(rawId, { title })
      const recent = recentlyCreated.get(rawId)
      if (recent) recent.title = title
      rt.sessionsChanged()
    },

    async archive(params) {
      const rawId = raw(params.session_id)
      await updateConversation(rawId, { archived: true })
      recentlyCreated.delete(rawId)
      queuedTurns.delete(rawId)
      sendNowRequested.delete(rawId)
      awaitingTurn.delete(rawId)
      drainBackoff.delete(rawId)
      archivedIds.add(rawId)
      rt.sessionsChanged()
    },

    async unarchive(params) {
      const rawId = raw(params.session_id)
      await updateConversation(rawId, { archived: false })
      archivedIds.delete(rawId)
      rt.sessionsChanged()
    },

    seen(params) {
      const rawId = raw(params.session_id)
      setBounded(localSeenMs, rawId, Date.now(), 1000)
      rt.sessionsChanged(0)
    },

    async models(params = {}) {
      return withHub(async hub => {
        const models = await loadCatalog(hub, undefined, Boolean(params.refresh))
        return { agent: agentId, models: publicModels(models) }
      })
    },

    async modes(params) {
      const cascadeId = raw(params.session_id)
      if (params.permission_mode && params.permission_mode !== 'default') {
        throw new RpcError('Desktop permission modes are controlled by Antigravity', 'unsupported')
      }
      if (params.effort) throw new RpcError('Desktop thinking levels are part of the selected model', 'unsupported')
      if (!params.model) return
      await withHub(async hub => {
        const summary = (await loadTrajs(hub))[cascadeId]
        if (!summary) await confirmExists(hub, cascadeId)
        const models = await loadCatalog(hub, cascadeId)
        const model = models.find(m => m.id === params.model)
        if (!model) throw new RpcError('Model unavailable', 'not_found')
        selectedModels.set(cascadeId, { id: model.id, stepIndex: lastInputIndex(summary) })
        rememberMeta(cascadeId, { model: model.id })
      })
      rt.sessionsChanged()
    },
  }, {
    runtime: runtimeId,
    agent: agentId,
    name: displayName,
    launcher: launcherName,
    ...(initialLauncher.model ? { launcherModel: initialLauncher.model } : {}),
    launchers: [initialLauncher],
    modelSwitch: true,
    socketPath,
    log,
    onHub(connected) {
      if (connected) void refreshUsageWindows()
    },
    ...(refreshMs !== undefined ? { refreshMs } : {}),
  })

  const baseStart = rt.start.bind(rt)
  rt.start = () => {
    stopped = false
    clearInterval(usageTimer)
    usageTimer = undefined
    if (usageWindowsEveryMs > 0) {
      usageTimer = setInterval(() => { void refreshUsageWindows({ force: true }) }, usageWindowsEveryMs)
      usageTimer.unref?.()
    }
    startAnnotationsWatch()
    return baseStart()
  }

  const baseStop = rt.stop.bind(rt)
  rt.stop = () => {
    stopped = true
    stopWorkingPoll()
    stopAnnotationsWatch()
    clearInterval(usageTimer)
    usageTimer = undefined
    for (const entry of watched.values()) clearInterval(entry.timer)
    watched.clear()
    queuedTurns.clear()
    sendNowRequested.clear()
    awaitingTurn.clear()
    drainBackoff.clear()
    return baseStop()
  }
  return rt
}
