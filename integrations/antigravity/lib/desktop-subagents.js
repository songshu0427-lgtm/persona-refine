import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const SYS_SENDER_RE = /\[Message\][^\n]*\bsender=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b[^\n]*\bcontent=([\s\S]*)/i
const CREATED_ID_RE = /Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})"/i
const MANAGED_SUB_RE = /"role"\s*:\s*"((?:[^"\\]|\\.)*)"[^}]*?"conversationId"\s*:\s*"([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})"/gi
const FIRST_LINE_BYTES = 16 * 1024
const MAX_MSG_BYTES = 256 * 1024
const PROMPT_KEY_LEN = 80
const TITLE_MAX = 60
const SIDE_QUESTION_TYPE = 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION'
const MAX_TOP_LEVEL = 80
const MAX_SIDE_SESSIONS = 80
const MAX_FINISHED_SUBAGENTS_PER_ROOT = 20
const MAX_FINISHED_SUBAGENTS_TOTAL = 80

const trim = v => (typeof v === 'string' ? v.trim() : '')

function isNativeHiddenSubagent(summary) {
  const tm = summary?.trajectoryMetadata
  const sm = tm?.sourceMetadata
  return Boolean(
    sm?.hideFromConversationList === true ||
    sm?.tool?.conversationId ||
    tm?.subagentSpec ||
    tm?.interactionMode === 'INTERACTION_MODE_NON_INTERACTIVE',
  )
}

function nativeParentOf(summary, key, { promoted = false } = {}) {
  const tm = summary?.trajectoryMetadata
  const sm = tm?.sourceMetadata
  const explicit = validParent(
    summary?.parentCascadeId ||
    summary?.parentConversationId ||
    tm?.parentConversationId ||
    sm?.tool?.conversationId ||
    sm?.parentConversationId,
    key,
  )
  if (explicit) return explicit
  if (!promoted && isNativeHiddenSubagent(summary)) {
    return validParent(tm?.rootConversationId, key)
  }
  return ''
}

function nativeRootOf(summary, key) {
  return validParent(summary?.trajectoryMetadata?.rootConversationId, key)
}

function nativeSubagentTitleOf(summary) {
  const tm = summary?.trajectoryMetadata
  return trim(tm?.sourceMetadata?.tool?.title) || trim(tm?.subagentSpec?.role)
}

function validParent(candidate, selfKey) {
  if (typeof candidate !== 'string') return ''
  const s = candidate.trim()
  return UUID_RE.test(s) && s.toLowerCase() !== selfKey.toLowerCase() ? s : ''
}

function unquoteArg(v) {
  if (typeof v !== 'string') return ''
  const s = v.trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s)
      if (typeof parsed === 'string') return parsed.trim()
    } catch {}
  }
  return s
}

function normalizePromptKey(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, PROMPT_KEY_LEN)
}

function firstPromptTitle(prompt) {
  const cleaned = String(prompt ?? '').replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim()
  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim()
    if (!line) continue
    return line.length > TITLE_MAX ? line.slice(0, TITLE_MAX - 1).trimEnd() + '…' : line
  }
  return ''
}

function readFirstLine(file) {
  let fd
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.allocUnsafe(FIRST_LINE_BYTES)
    const n = readSync(fd, buf, 0, buf.length, 0)
    if (n <= 0) return ''
    const text = buf.subarray(0, n).toString('utf8')
    const nl = text.indexOf('\n')
    return (nl >= 0 ? text.slice(0, nl) : text).trim()
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

function readParentFromMessages(brainDir, key) {
  const msgDir = join(brainDir, '.system_generated', 'messages')
  let entries
  try {
    entries = readdirSync(msgDir)
  } catch {
    return null
  }
  let best = null
  for (const name of entries) {
    if (!name.endsWith('.json') || name === 'read.json') continue
    const file = join(msgDir, name)
    try {
      const st = statSync(file)
      if (!st.isFile() || st.size > MAX_MSG_BYTES) continue
      const msg = JSON.parse(readFileSync(file, 'utf8'))
      const sender = validParent(msg?.sender, key)
      if (!sender) continue
      const title = msg?.renderDetails?.messageTitle
      if (title !== 'Message from Parent Agent') continue
      const ts = Date.parse(msg?.timestamp) || st.mtimeMs || 0
      if (!best || ts < best.ts) {
        best = { parentKey: sender, prompt: typeof msg.content === 'string' ? msg.content : '', ts }
      }
    } catch {}
  }
  return best ? { parentKey: best.parentKey, prompt: best.prompt } : null
}

function readParentFromTranscript(brainDir, key) {
  const file = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
  const line = readFirstLine(file)
  if (!line) return { parentKey: '', prompt: '', settled: false }
  try {
    const step = JSON.parse(line)
    if (step?.type === 'USER_INPUT') return { parentKey: '', prompt: '', settled: true }
    if (step?.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
      const m = SYS_SENDER_RE.exec(step.content)
      const sender = m ? validParent(m[1], key) : ''
      if (sender) {
        const prompt = m[2].replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim()
        return { parentKey: sender, prompt, settled: true }
      }
    }
    return { parentKey: '', prompt: '', settled: false }
  } catch {
    return { parentKey: '', prompt: '', settled: false }
  }
}

function inspectChild(dir, key, summary, cache, { promoted = false } = {}) {
  if (promoted) return { parentKey: '', prompt: '', settled: true }
  const nativeParent = nativeParentOf(summary, key, { promoted })
  const nativeTitle = nativeSubagentTitleOf(summary)
  const cached = cache.get(key)
  if (cached?.settled) {
    if (!cached.parentKey && nativeParent) {
      const res = { parentKey: nativeParent, prompt: '', settled: true }
      cache.set(key, res)
      return res
    }
    return cached
  }
  if (nativeParent && (nativeTitle || trim(summary?.summary))) {
    const res = { parentKey: nativeParent, prompt: '', settled: true }
    cache.set(key, res)
    return res
  }
  const brainDir = join(dir, 'brain', key)
  const fromMsg = readParentFromMessages(brainDir, key)
  if (fromMsg) {
    const res = { ...fromMsg, parentKey: nativeParent || fromMsg.parentKey, settled: true }
    cache.set(key, res)
    return res
  }
  const fromLog = readParentFromTranscript(brainDir, key)
  if (fromLog.parentKey || fromLog.settled) {
    const res = fromLog.parentKey
      ? { ...fromLog, parentKey: nativeParent || fromLog.parentKey }
      : { parentKey: nativeParent, prompt: '', settled: true }
    cache.set(key, res)
    return res
  }
  if (nativeParent) {
    const res = { parentKey: nativeParent, prompt: '', settled: true }
    cache.set(key, res)
    return res
  }
  return { parentKey: '', prompt: '', settled: false }
}

function readParentSubagentRoles(dir, parentKey, cache) {
  const file = join(dir, 'brain', parentKey, '.system_generated', 'logs', 'transcript.jsonl')
  let st
  try {
    st = statSync(file, { bigint: true })
  } catch {
    return null
  }
  const size = Number(st.size)
  const version = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`
  const cached = cache.get(parentKey)
  if (cached && cached.version === version) return cached.roles

  const incremental = Boolean(cached && cached.dev === st.dev && cached.ino === st.ino && size >= cached.offset)
  const byManagedId = incremental ? cached.roles.byManagedId : new Map()
  const byCallOrder = incremental ? cached.roles.byCallOrder : new Map()
  const byPrompt = incremental ? cached.roles.byPrompt : new Map()
  const pendingRoles = incremental ? cached.pendingRoles : []
  let nextOffset = incremental ? cached.offset : 0
  try {
    let raw = ''
    if (size > nextOffset) {
      let fd
      try {
        fd = openSync(file, 'r')
        const len = size - nextOffset
        const buf = Buffer.allocUnsafe(len)
        let done = 0
        while (done < len) {
          const n = readSync(fd, buf, done, len - done, nextOffset + done)
          if (n <= 0) break
          done += n
        }
        const chunk = buf.subarray(0, done)
        const lastNl = chunk.lastIndexOf(10)
        const completeLen = lastNl >= 0 ? lastNl + 1 : 0
        if (completeLen > 0) {
          raw = chunk.subarray(0, completeLen).toString('utf8')
          nextOffset += completeLen
        }
      } finally {
        if (fd !== undefined) {
          try { closeSync(fd) } catch {}
        }
      }
    }
    for (const line of raw.split('\n')) {
      if (!line || (!line.includes('invoke_subagent') && !line.includes('Created the following subagent') && !line.includes('"conversationId"'))) {
        continue
      }
      let step
      try {
        step = JSON.parse(line)
      } catch {
        continue
      }
      if (step?.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (tc?.name !== 'invoke_subagent') continue
          const role = unquoteArg(tc.args?.Role ?? tc.args?.role)
          const promptKey = normalizePromptKey(unquoteArg(tc.args?.Prompt ?? tc.args?.prompt))
          pendingRoles.push(role)
          if (role && promptKey) byPrompt.set(promptKey, role)
        }
      } else if (step?.type === 'GENERIC' && typeof step.content === 'string') {
        const created = CREATED_ID_RE.exec(step.content)
        if (created) {
          const role = pendingRoles.shift() || ''
          if (role) byCallOrder.set(created[1].toLowerCase(), role)
          continue
        }
        if (step.content.includes('"role"') && step.content.includes('"conversationId"')) {
          MANAGED_SUB_RE.lastIndex = 0
          let m
          while ((m = MANAGED_SUB_RE.exec(step.content)) !== null) {
            const role = unquoteArg(`"${m[1]}"`)
            if (role) byManagedId.set(m[2].toLowerCase(), role)
          }
        }
      }
    }
  } catch {
    return null
  }
  const roles = { byManagedId, byPrompt, byCallOrder }
  cache.set(parentKey, { version, dev: st.dev, ino: st.ino, offset: nextOffset, roles, pendingRoles })
  return roles
}

function resolveSubagentTitle(key, info, dir, parentRolesCache) {
  const roles = readParentSubagentRoles(dir, info.parentKey, parentRolesCache)
  if (roles) {
    const id = key.toLowerCase()
    const managed = roles.byManagedId.get(id)
    if (managed) return managed
    const pKey = normalizePromptKey(info.prompt)
    if (pKey) {
      const matched = roles.byPrompt.get(pKey)
      if (matched) return matched
    }
    const ordered = roles.byCallOrder.get(id)
    if (ordered) return ordered
  }
  return firstPromptTitle(info.prompt)
}

export function createSubagentCaches() {
  return { children: new Map(), parentRoles: new Map() }
}

/**
 * Enrich Antigravity Desktop session rows with subagent / side-question parent/root links, resolved titles,
 * ancestor pinning (so active parents are never dropped by recent() limits), and parent background tasks.
 */
export function selectDesktopSessions({ dir, prefix, label, allSummaries, listedConvIds = null, rows, recent, caches }) {
  const sideQuestions = new Map()
  for (const [parentKey, summary] of Object.entries(allSummaries || {})) {
    if (!UUID_RE.test(parentKey)) continue
    const ids = summary?.annotations?.sideQuestionCascadeIds
    const titles = summary?.annotations?.sideQuestionTitles
    if (!Array.isArray(ids)) continue
    for (const rawChild of ids) {
      const childKey = validParent(rawChild, parentKey)
      if (!childKey || sideQuestions.has(childKey)) continue
      const title = typeof titles?.[childKey] === 'string' ? titles[childKey].trim() : ''
      sideQuestions.set(childKey, { parentKey, title })
    }
  }

  const rowByKey = new Map()
  const activeRows = []
  for (const row of rows) {
    const key = row.session_id.slice(prefix.length)
    const summary = allSummaries[key]
    const promoted = listedConvIds instanceof Set && listedConvIds.has(key)
    const isSideQuestion = !promoted && summary?.trajectoryType === SIDE_QUESTION_TYPE
    const side = !promoted ? sideQuestions.get(key) : undefined
    if (isSideQuestion && !side) continue // orphaned side question with no listed parent: never promote to standalone
    rowByKey.set(key, row)
    activeRows.push(row)
    const created = summary?.createdTime
    if (created) row.started_at = created
  }
  for (const key of caches.children.keys()) {
    if (!rowByKey.has(key)) caches.children.delete(key)
  }
  for (const key of caches.parentRoles.keys()) {
    if (!rowByKey.has(key)) caches.parentRoles.delete(key)
  }

  const childMeta = new Map()
  const filteredRows = []
  for (const row of activeRows) {
    const key = row.session_id.slice(prefix.length)
    const summary = allSummaries[key]
    const promoted = listedConvIds instanceof Set && listedConvIds.has(key)
    const side = !promoted ? sideQuestions.get(key) : undefined
    if (side) {
      if (!rowByKey.has(side.parentKey)) {
        if (summary?.trajectoryType === SIDE_QUESTION_TYPE) {
          rowByKey.delete(key)
          continue
        }
      } else {
        childMeta.set(key, { parentKey: side.parentKey, prompt: '', sideTitle: side.title, isSideQuestion: true })
        filteredRows.push(row)
        continue
      }
    }
    const info = inspectChild(dir, key, summary, caches.children, { promoted })
    if (info.parentKey) {
      childMeta.set(key, info)
      filteredRows.push(row)
      continue
    }
    if (!promoted && summary?.trajectoryMetadata?.sourceMetadata?.hideFromConversationList === true) {
      rowByKey.delete(key)
      continue
    }
    filteredRows.push(row)
  }

  const rootKeyOf = key => {
    const seen = new Set([key])
    let cur = childMeta.get(key)?.parentKey || ''
    let last = cur
    while (cur && childMeta.has(cur) && !seen.has(cur)) {
      seen.add(cur)
      cur = childMeta.get(cur).parentKey
      if (cur) last = cur
    }
    if (seen.has(cur)) return ''
    if (last && rowByKey.has(last)) return last
    const nativeRoot = nativeRootOf(allSummaries[key], key)
    if (nativeRoot && rowByKey.has(nativeRoot)) return nativeRoot
    return last
  }

  const orphanedIds = new Set()
  for (const [key, info] of childMeta) {
    const row = rowByKey.get(key)
    const rootKey = rootKeyOf(key)
    if (!row || !rootKey) continue
    if (info.isSideQuestion) {
      const anchor = rowByKey.get(info.parentKey) || rowByKey.get(rootKey)
      if (!row.cwd && anchor?.cwd) {
        row.cwd = anchor.cwd
        row.space_id = anchor.space_id
        row.space_name = anchor.space_name || basename(anchor.cwd)
      }
      row.parent_agent_id = prefix + info.parentKey
      if (info.sideTitle) row.title = info.sideTitle
      continue
    }
    const anchor = rowByKey.get(info.parentKey) || rowByKey.get(rootKey)
    if (!anchor) {
      orphanedIds.add(row.session_id)
      rowByKey.delete(key)
      continue
    }
    if (!row.cwd && anchor.cwd) {
      row.cwd = anchor.cwd
      row.space_id = anchor.space_id
      row.space_name = anchor.space_name || basename(anchor.cwd)
    }
    row.is_subagent = true
    row.parent_session_id = prefix + info.parentKey
    row.root_session_id = prefix + rootKey
    const summary = allSummaries[key]
    const explicitTitle = trim(summary?.annotations?.title)
    const nativeTitle = nativeSubagentTitleOf(summary)
    if (explicitTitle) {
      row.title = explicitTitle
    } else if (nativeTitle) {
      row.title = nativeTitle
    } else if (!trim(summary?.summary)) {
      const resolved = resolveSubagentTitle(key, info, dir, caches.parentRoles)
      if (resolved) row.title = resolved
      else row.title = label
    }
  }

  const parentKeyOf = row => {
    const parentId = row.parent_session_id || row.parent_agent_id
    return parentId ? parentId.slice(prefix.length) : ''
  }

  const topRows = []
  const sideRows = []
  const subRows = []
  const pinnedIds = new Set()
  for (const row of filteredRows) {
    if (orphanedIds.has(row.session_id)) continue
    if (row.is_subagent) subRows.push(row)
    else if (row.parent_agent_id) sideRows.push(row)
    else topRows.push(row)
    if (row.status !== 'working') continue
    pinnedIds.add(row.session_id)
    let cur = parentKeyOf(row)
    const seen = new Set([row.session_id.slice(prefix.length)])
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      const parentRow = rowByKey.get(cur)
      if (!parentRow) break
      pinnedIds.add(parentRow.session_id)
      cur = parentKeyOf(parentRow)
    }
  }

  const keptTop = recent(topRows, { days: 14, max: MAX_TOP_LEVEL, pinned: row => pinnedIds.has(row.session_id) })
  const keptById = new Map(keptTop.map(r => [r.session_id, r]))

  const attachedSides = sideRows.filter(row => keptById.has(row.parent_agent_id))
  for (const row of recent(attachedSides, { days: 14, max: MAX_SIDE_SESSIONS, pinned: row => pinnedIds.has(row.session_id) })) {
    keptById.set(row.session_id, row)
  }

  const subsByRoot = new Map()
  for (const row of subRows) {
    const rootId = row.root_session_id || row.parent_session_id
    if (!keptById.has(rootId) && !keptById.has(row.parent_session_id)) continue
    let group = subsByRoot.get(rootId)
    if (!group) {
      group = []
      subsByRoot.set(rootId, group)
    }
    group.push(row)
  }

  const finishedSubs = []
  for (const group of subsByRoot.values()) {
    let workingCount = 0
    for (const row of group) {
      if (pinnedIds.has(row.session_id)) workingCount++
    }
    const picked = recent(group, {
      days: 14,
      max: workingCount + MAX_FINISHED_SUBAGENTS_PER_ROOT,
      pinned: row => pinnedIds.has(row.session_id),
    })
    for (const row of picked) {
      if (pinnedIds.has(row.session_id)) keptById.set(row.session_id, row)
      else finishedSubs.push(row)
    }
  }
  finishedSubs.sort((a, b) => (Date.parse(b.updated_at || '') || 0) - (Date.parse(a.updated_at || '') || 0))
  for (const row of finishedSubs.slice(0, MAX_FINISHED_SUBAGENTS_TOTAL)) {
    keptById.set(row.session_id, row)
  }

  // Ensure every kept subagent / side-question's listed ancestors stay present so the Hub can fold them cleanly.
  for (const row of [...keptById.values()]) {
    let cur = parentKeyOf(row)
    const seen = new Set([row.session_id.slice(prefix.length)])
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      const parentRow = rowByKey.get(cur)
      if (!parentRow) break
      if (!keptById.has(parentRow.session_id)) keptById.set(parentRow.session_id, parentRow)
      cur = parentKeyOf(parentRow)
    }
  }

  const kept = [...keptById.values()]
  for (const row of kept) {
    if (!row.is_subagent || row.status !== 'working' || !row.parent_session_id) continue
    const parentRow = keptById.get(row.parent_session_id)
    if (!parentRow) continue
    if (!parentRow.background) parentRow.background = []
    parentRow.background.push({
      id: row.session_id.slice(prefix.length),
      kind: 'agent',
      description: row.title,
      ...(row.started_at ? { started_at: row.started_at } : {}),
    })
  }

  return kept
}
