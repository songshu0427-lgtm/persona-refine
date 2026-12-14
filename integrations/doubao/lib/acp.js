import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { doubaoEnv } from './map.js'

/**
 * ACP v1 JSON-RPC 2.0 stdio client for `doubao acp serve`.
 * One instance manages one `doubao acp serve` child process.
 */
export class DoubaoAcp extends EventEmitter {
  constructor({ bin = 'doubao', args = ['acp', 'serve'], cwd, env = process.env, log = () => {}, request } = {}) {
    super()
    this.bin = bin
    this.args = args
    this.cwd = cwd
    this.env = doubaoEnv(env)
    this.log = log
    this.request = request
    this.child = null
    this.starting = null
    this.initialized = null
    this.stopped = false
    this.pending = new Map()
    this.nextId = 0
  }

  async ready() {
    if (this.stopped) throw new Error('Doubao ACP client is stopped')
    if (this.starting) return this.starting
    const child = spawn(this.bin, this.args, {
      cwd: this.cwd || undefined,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed || !trimmed.startsWith('{')) return
      let msg
      try { msg = JSON.parse(trimmed) } catch { return }
      if (child !== this.child) return
      if (msg.method) {
        if (msg.id === undefined) this.emit('notification', msg.method, msg.params)
        else void this.answer(child, msg)
      } else if (msg.id !== undefined) {
        const pending = this.pending.get(msg.id)
        if (!pending) return
        this.pending.delete(msg.id)
        if (pending.timer) clearTimeout(pending.timer)
        if (msg.error) {
          const err = new Error(msg.error.message || 'Doubao ACP request failed')
          err.code = msg.error.code
          pending.reject(err)
        } else {
          pending.resolve(msg.result)
        }
      }
    })

    const errLines = createInterface({ input: child.stderr, crlfDelay: Infinity })
    errLines.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('[cli-chat] ')) return
      this.log(`stderr: ${trimmed.slice(0, 300)}`)
    })

    child.on('error', (err) => this.lost(child, err))
    child.stdin.on('error', (err) => {
      this.lost(child, err)
      try { child.kill('SIGTERM') } catch {}
    })
    child.on('exit', (code, signal) => {
      this.lost(child, new Error(`doubao exited (${signal || code})`))
    })

    this.starting = this.raw(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'persona', version: '0.1.0' },
      },
      30_000,
    ).then((res) => {
      this.initialized = res
      return res
    }).catch((err) => {
      this.lost(child, err)
      try { child.kill('SIGTERM') } catch {}
      throw err
    })

    return this.starting
  }

  lost(child, err) {
    if (this.child !== child) return
    this.child = null
    this.starting = null
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
    this.emit('gone', err)
  }

  async answer(child, msg) {
    let response
    try {
      if (!this.request) throw new Error(`Unsupported Doubao ACP request: ${msg.method}`)
      response = { result: await this.request(msg.method, msg.params) }
    } catch (err) {
      response = { error: { code: -32000, message: err?.message || String(err) } }
    }
    if (this.child === child && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...response })}\n`)
    }
  }

  raw(method, params, timeoutMs = 30_000) {
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new Error('Doubao ACP is not connected'))
    }
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id)
            reject(new Error(`Doubao ACP ${method} timed out`))
          }, timeoutMs)
        : null
      timer?.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  async call(method, params, timeoutMs = 30_000) {
    await this.ready()
    return this.raw(method, params, timeoutMs)
  }

  async setConfigOption(sessionId, configId, value, timeoutMs = 15_000) {
    try {
      return await this.call('session/set_config_option', { sessionId, configId, value }, timeoutMs)
    } catch (err) {
      if (err?.code === -32601) {
        return this.call('session/config/set', { sessionId, configId, value }, timeoutMs)
      }
      throw err
    }
  }

  notify(method, params) {
    if (this.child?.stdin?.writable) {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }
  }

  async stop(sessionId = '') {
    this.stopped = true
    const child = this.child
    if (!child) return
    if (sessionId && child.stdin.writable) {
      await this.raw('session/close', { sessionId }, 3000).catch(() => {})
    }
    this.lost(child, new Error('Doubao ACP stopped'))
    if (!child.pid || child.exitCode !== null || child.signalCode) return
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        resolve()
      }, 3000)
      timer.unref?.()
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try { child.kill('SIGTERM') } catch { resolve() }
    })
  }
}
