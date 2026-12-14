import http from 'node:http'
import https from 'node:https'

export const DEFAULT_CANDIDATES = [
  'http://127.0.0.1:19009', // macOS MASO Cowork Desktop
  'http://127.0.0.1:9009', // Linux / DevBox managed MASO Cowork
]

const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g
export const redactTokens = (text) => String(text ?? '').replace(JWT_RE, '<jwt-redacted>')

export class MasoHttpError extends Error {
  constructor(status, detail, method = '', path = '') {
    const rendered = typeof detail === 'string' ? detail : JSON.stringify(detail)
    super(`MASO HTTP ${status}${method || path ? ` (${method} ${path})` : ''}: ${redactTokens(rendered).slice(0, 400)}`)
    this.name = 'MasoHttpError'
    this.status = status
    this.detail = detail
  }
}

/**
 * Direct loopback HTTP/SSE client for local MASO Cowork.
 * Uses node:http / node:https directly so ambient HTTP_PROXY/HTTPS_PROXY never intercepts localhost traffic.
 */
export class MasoClient {
  constructor({ baseUrl = '', candidates = DEFAULT_CANDIDATES, probeTimeoutMs = 900, timeoutMs = 60_000 } = {}) {
    this.explicitBaseUrl = baseUrl ? baseUrl.replace(/\/+$/, '') : ''
    this.candidates = candidates.map((u) => u.replace(/\/+$/, ''))
    this.resolvedBaseUrl = this.explicitBaseUrl
    this.probeTimeoutMs = probeTimeoutMs
    this.timeoutMs = timeoutMs
    this.probing = null
  }

  get baseUrl() {
    return this.resolvedBaseUrl || this.explicitBaseUrl || this.candidates[0] || 'http://127.0.0.1:19009'
  }

  invalidateBaseUrl() {
    if (!this.explicitBaseUrl) this.resolvedBaseUrl = ''
  }

  async resolveBaseUrl({ force = false } = {}) {
    if (this.explicitBaseUrl) return this.explicitBaseUrl
    if (this.resolvedBaseUrl && !force) return this.resolvedBaseUrl
    if (this.probing) return this.probing
    this.probing = (async () => {
      for (const candidate of this.candidates) {
        if (await this.probeHealth(candidate)) {
          this.resolvedBaseUrl = candidate
          return candidate
        }
      }
      return this.resolvedBaseUrl || this.candidates[0]
    })().finally(() => { this.probing = null })
    return this.probing
  }

  async probeHealth(candidate) {
    try {
      const { status, data } = await this.rawRequest(candidate, 'GET', '/api/health', undefined, { timeoutMs: this.probeTimeoutMs })
      if (status !== 200 || !data || typeof data !== 'object') return false
      const st = String(data.status || 'ok').toLowerCase()
      return st === 'ok' || st === 'healthy' || st === 'up' || st === 'running'
    } catch {
      return false
    }
  }

  rawRequest(base, method, path, body, { timeoutMs = this.timeoutMs, signal } = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, `${base}/`)
      const transport = url.protocol === 'https:' ? https : http
      const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null
      const headers = { Accept: 'application/json' }
      if (payload) {
        headers['Content-Type'] = 'application/json'
        headers['Content-Length'] = String(payload.length)
      }
      let settled = false
      const done = (err, value) => {
        if (settled) return
        settled = true
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        if (err) reject(err)
        else resolve(value)
      }
      const req = transport.request(url, { method, headers, timeout: timeoutMs }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('error', (err) => done(new MasoHttpError(0, err.message, method, path)))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode || 0
          let parsed = null
          if (raw.trim()) {
            try { parsed = JSON.parse(raw) } catch { parsed = raw }
          }
          if (status >= 200 && status < 300) {
            done(null, { status, data: parsed })
          } else {
            const detail = parsed && typeof parsed === 'object' && 'detail' in parsed ? parsed.detail : parsed
            done(new MasoHttpError(status, detail || `HTTP ${status}`, method, path))
          }
        })
      })
      const onAbort = signal ? () => {
        req.destroy()
        done(new MasoHttpError(0, 'aborted', method, path))
      } : null
      if (signal) {
        if (signal.aborted) {
          req.destroy()
          return done(new MasoHttpError(0, 'aborted', method, path))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      req.on('timeout', () => {
        req.destroy()
        done(new MasoHttpError(0, `timeout after ${timeoutMs}ms`, method, path))
      })
      req.on('error', (err) => {
        done(new MasoHttpError(0, err.message || err.code || 'connection error', method, path))
      })
      if (payload) req.write(payload)
      req.end()
    })
  }

  async requestJson(method, path, body, opts = {}) {
    const base = await this.resolveBaseUrl()
    try {
      const { data } = await this.rawRequest(base, method, path, body, opts)
      return data
    } catch (err) {
      if (!this.explicitBaseUrl && err instanceof MasoHttpError && err.status === 0 && err.detail !== 'aborted') {
        this.invalidateBaseUrl()
        const retried = await this.resolveBaseUrl({ force: true })
        if (retried && retried !== base) {
          const { data } = await this.rawRequest(retried, method, path, body, opts)
          return data
        }
      }
      throw err
    }
  }

  health(opts) {
    return this.requestJson('GET', '/api/health', undefined, { timeoutMs: 5000, ...opts })
  }

  listModels(opts) {
    return this.requestJson('GET', '/api/models', undefined, { timeoutMs: 15_000, ...opts })
  }

  listSessions(opts) {
    return this.requestJson('GET', '/api/sessions', undefined, { timeoutMs: 15_000, ...opts })
  }

  getStatus(sid, opts) {
    return this.requestJson('GET', `/api/sessions/${encodeURIComponent(sid)}/status`, undefined, { timeoutMs: 15_000, ...opts })
  }

  createSession({ cwd, model, injectMemory = false } = {}, opts) {
    const body = {
      agent_name: 'MASOAgent',
      working_dir: cwd,
      ...(model ? { model } : {}),
      isolation: 'shared',
      ...(injectMemory === false ? { inject_memory: false } : {}),
    }
    return this.requestJson('POST', '/api/sessions', body, { timeoutMs: 120_000, ...opts })
  }

  resumeSession(sid, { cwd } = {}, opts) {
    return this.requestJson('POST', `/api/sessions/${encodeURIComponent(sid)}/resume`, cwd ? { working_dir: cwd } : {}, { timeoutMs: 30_000, ...opts })
  }

  postMessage(sid, content, messageId, opts) {
    const body = { content, ...(messageId ? { message_id: messageId } : {}) }
    return this.requestJson('POST', `/api/sessions/${encodeURIComponent(sid)}/messages`, body, { timeoutMs: 30_000, ...opts })
  }

  control(sid, action, agentId, opts) {
    const body = { action, ...(agentId ? { agent_id: agentId } : {}) }
    return this.requestJson('POST', `/api/sessions/${encodeURIComponent(sid)}/control`, body, { timeoutMs: 20_000, ...opts })
  }

  confirm(sid, { toolCallId, confirmed, agentId }, opts) {
    const body = { tool_call_id: toolCallId, confirmed: Boolean(confirmed), ...(agentId ? { agent_id: agentId } : {}) }
    return this.requestJson('POST', `/api/sessions/${encodeURIComponent(sid)}/confirm`, body, { timeoutMs: 30_000, ...opts })
  }

  patchModel(sid, model, opts) {
    return this.requestJson('PATCH', `/api/sessions/${encodeURIComponent(sid)}/model`, { model }, { timeoutMs: 20_000, ...opts })
  }

  putExtraSystemPrompt(sid, text, opts) {
    return this.requestJson('PUT', `/api/sessions/${encodeURIComponent(sid)}/extra-system-prompt`, { extra_system_prompt: text }, { timeoutMs: 20_000, ...opts })
  }

  closeSession(sid, opts) {
    return this.requestJson('DELETE', `/api/sessions/${encodeURIComponent(sid)}`, undefined, { timeoutMs: 20_000, ...opts })
  }

  async fetchHistory(sid, { limit = 200, pageSize = 100, maxPages = 6, signal } = {}) {
    const pages = []
    let topData = null
    let collected = 0
    let offset = 0
    try {
      for (let i = 0; i < maxPages && collected < limit; i++) {
        const pageLimit = Math.min(pageSize, limit - collected)
        const qs = `limit=${pageLimit}${offset > 0 ? `&offset=${offset}` : ''}`
        const data = await this.requestJson('GET', `/api/sessions/${encodeURIComponent(sid)}/history?${qs}`, undefined, { timeoutMs: 30_000, signal })
        if (!data || typeof data !== 'object') break
        if (!topData) topData = data
        const rawPage = Array.isArray(data.messages) ? data.messages.filter((m) => m && typeof m === 'object') : []
        if (!rawPage.length) break
        pages.push(rawPage)
        collected += rawPage.length
        offset += rawPage.length
        if (!data.has_more) break
      }
      const ordered = []
      const seen = new Set()
      for (let i = pages.length - 1; i >= 0; i--) {
        for (const msg of pages[i]) {
          if (typeof msg.id === 'string' && msg.id) {
            if (seen.has(msg.id)) continue
            seen.add(msg.id)
          }
          ordered.push(msg)
        }
      }
      return { messages: ordered, meta: topData, raw: false }
    } catch (err) {
      if (err instanceof MasoHttpError && (err.status === 404 || err.detail === 'aborted')) throw err
      const data = await this.requestJson('GET', `/api/sessions/${encodeURIComponent(sid)}/history?format=raw&limit=${limit}`, undefined, { timeoutMs: 30_000, signal })
      const msgs = Array.isArray(data?.messages) ? data.messages.filter((m) => m && typeof m === 'object').slice(-limit) : []
      return { messages: msgs, meta: data && typeof data === 'object' ? data : null, raw: true }
    }
  }

  /**
   * Opens GET /api/sessions/{sid}/stream and parses SSE frames.
   * Resolves once the stream closes or onDone signals termination.
   * Calls onConnected() as soon as the first line (usually `: connected`) or HTTP 200 header arrives.
   */
  async streamSession(sid, { signal, onConnected, onEvent, socketTimeoutMs = 600_000 } = {}) {
    const base = await this.resolveBaseUrl()
    const url = new URL(`/api/sessions/${encodeURIComponent(sid)}/stream`, `${base}/`)
    const transport = url.protocol === 'https:' ? https : http

    return new Promise((resolve, reject) => {
      let settled = false
      let connected = false
      let buffer = ''
      let eventName = 'message'
      let dataLines = []
      let resRef = null

      const finish = (err) => {
        if (settled) return
        settled = true
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        try { resRef?.destroy() } catch {}
        try { req.destroy() } catch {}
        if (err) reject(err)
        else resolve()
      }

      const markConnected = () => {
        if (connected) return
        connected = true
        try { onConnected?.() } catch {}
      }

      const flushFrame = () => {
        if (!dataLines.length) {
          eventName = 'message'
          return
        }
        const raw = dataLines.join('\n')
        const ev = eventName || 'message'
        eventName = 'message'
        dataLines = []
        let parsed = raw
        try { parsed = JSON.parse(raw) } catch {}
        try {
          const stop = onEvent?.(ev, parsed)
          if (stop === true) finish(null)
        } catch (err) {
          finish(err)
        }
      }

      const processLine = (line) => {
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line === '') {
          flushFrame()
          return
        }
        if (line.startsWith(':')) {
          markConnected()
          return
        }
        markConnected()
        const idx = line.indexOf(':')
        const field = idx === -1 ? line : line.slice(0, idx)
        let val = idx === -1 ? '' : line.slice(idx + 1)
        if (val.startsWith(' ')) val = val.slice(1)
        if (field === 'event') eventName = val
        else if (field === 'data') dataLines.push(val)
      }

      const req = transport.request(url, {
        method: 'GET',
        headers: { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' },
      }, (res) => {
        resRef = res
        const status = res.statusCode || 0
        if (status < 200 || status >= 300) {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            finish(new MasoHttpError(status, raw || `HTTP ${status}`, 'GET', url.pathname))
          })
          return
        }
        res.setEncoding('utf8')
        res.setTimeout(socketTimeoutMs, () => {
          finish(new MasoHttpError(0, 'SSE stream idle timeout', 'GET', url.pathname))
        })
        // Allow server to flush `: connected` first; if nothing arrives within 200ms after 200 OK, proceed.
        const connTimer = setTimeout(markConnected, 200)
        connTimer.unref?.()
        res.on('data', (chunk) => {
          clearTimeout(connTimer)
          buffer += chunk
          let nl
          while ((nl = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, nl)
            buffer = buffer.slice(nl + 1)
            processLine(line)
            if (settled) return
          }
        })
        res.on('end', () => {
          clearTimeout(connTimer)
          if (buffer) processLine(buffer)
          flushFrame()
          finish(null)
        })
        res.on('error', (err) => {
          clearTimeout(connTimer)
          finish(signal?.aborted ? null : new MasoHttpError(0, err.message, 'GET', url.pathname))
        })
      })

      const onAbort = signal ? () => finish(null) : null
      if (signal) {
        if (signal.aborted) return finish(null)
        signal.addEventListener('abort', onAbort, { once: true })
      }
      req.on('error', (err) => {
        finish(signal?.aborted ? null : new MasoHttpError(0, err.message || err.code || 'SSE error', 'GET', url.pathname))
      })
      req.end()
    })
  }
}
