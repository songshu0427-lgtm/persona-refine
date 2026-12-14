import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startFakeNode, until } from '../../runtime-sdk/testing/fake-node.js'
import { createDoubaoRuntime } from '../lib/runtime.js'

class FakeDoubaoAcp extends EventEmitter {
  constructor(cfg) {
    super()
    this.cfg = cfg
    this.calls = []
    this.stopped = false
  }
  async ready() { return { protocolVersion: 1 } }
  async call(method, params) {
    this.calls.push({ method, params })
    if (method === 'session/new') {
      return {
        sessionId: 'db-sess-1',
        configOptions: [
          { id: 'model', currentValue: this.cfg.model || 'Auto' },
          { id: 'reasoning_effort', currentValue: this.cfg.effort || 'high' },
        ],
      }
    }
    if (method === 'session/prompt') {
      this.emit('notification', 'session/update', {
        sessionId: 'db-sess-1',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing...' } },
      })
      this.emit('notification', 'session/update', {
        sessionId: 'db-sess-1',
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'bash', rawInput: { command: 'pwd' } },
      })
      const perm = await this.request('session/request_permission', {
        sessionId: 'db-sess-1',
        toolCall: { toolCallId: 'tc-1', title: 'bash', rawInput: { command: 'pwd' } },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      assert.equal(perm.outcome.outcome, 'selected')
      assert.equal(perm.outcome.optionId, 'allow_once')
      this.emit('notification', 'session/update', {
        sessionId: 'db-sess-1',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: '/tmp/repo' },
      })
      this.emit('notification', 'session/update', {
        sessionId: 'db-sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done from Doubao.' } },
      })
      return { stopReason: 'end_turn' }
    }
    if (method === 'session/set_config_option') {
      return { configOptions: [{ id: params.configId, currentValue: params.value }] }
    }
    return {}
  }
  async setConfigOption(sessionId, configId, value) {
    return this.call('session/set_config_option', { sessionId, configId, value })
  }
  notify() {}
  async stop() { this.stopped = true }
}

test('Doubao runtime full lifecycle: models, check, start, prompt with permission approval, mode switch, close', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-doubao-test-'))
  const node = await startFakeNode(t, { strict: true })
  const spawned = []
  const cliCalls = []

  const runtime = createDoubaoRuntime({
    home,
    socketPath: node.path,
    prefsFile: join(home, 'doubao-prefs.json'),
    refreshMs: 60_000,
    pushDelayMs: 10,
    createAcp: (cfg) => {
      const inst = new FakeDoubaoAcp(cfg)
      spawned.push(inst)
      return inst
    },
    runCli: async (args) => {
      cliCalls.push(args)
      if (args[0] === 'model') {
        return {
          stdout: JSON.stringify({
            subtype: 'success',
            is_error: false,
            result: {
              models: [
                { id: '9', name: 'Auto', is_default: true, efforts: ['low', 'medium', 'high'], default_effort: 'high' },
                { id: '5101', name: 'Seed-Code', is_default: false, efforts: ['low', 'high', 'max'], default_effort: 'high' },
              ],
            },
          }),
          stderr: '',
        }
      }
      if (args[0] === 'auth') return { stdout: 'logged_in', stderr: '' }
      return { stdout: '', stderr: '' }
    },
  })

  await runtime.start()
  await node.ready
  t.after(async () => {
    await runtime.stop()
    await rm(home, { recursive: true, force: true })
  })

  const chk = await node.peer.call('launchers.check', {})
  assert.equal(chk.ok, true)

  const modRes = await node.peer.call('launchers.models', { refresh: true })
  assert.equal(modRes.models.length, 2)
  assert.equal(modRes.models[0].id, '9')

  const sessionsOf = () => node.last('runtime.sessions')?.sessions || []
  let resolveAsk
  node.resolve = () => new Promise((r) => { resolveAsk = r })

  const started = await node.peer.call('session.start', {
    cwd: '/tmp/repo',
    model: '9',
    effort: 'high',
    permission_mode: 'default',
  })
  const sid = started.session.session_id
  assert.equal(sid, 'doubao-db-sess-1')
  await until('session listed', () => sessionsOf().some((s) => s.session_id === sid))

  await node.peer.call('session.send', { session_id: sid, text: 'check cwd', client_msg_id: 'db-msg-1' })
  await until('permission asked', () => node.asked.length === 1 && resolveAsk)
  assert.equal(node.asked[0].tool_name, 'Bash')
  resolveAsk({ allow: true })

  await until('turn done', () => {
    const row = sessionsOf().find((r) => r.session_id === sid)
    return row && row.status === 'done' && row.last_text.includes('Done from Doubao')
  })

  const pageRes = await node.peer.call('session.items', { session_id: sid })
  assert.deepEqual(pageRes.items.map((i) => i.kind), ['text', 'thinking', 'tool_use', 'tool_result', 'text'])

  await node.peer.call('session.modes', { session_id: sid, model: '5101', effort: 'max' })
  assert.ok(spawned[0].calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'model' && c.params.value === '5101'))

  await node.peer.call('session.close', { session_id: sid })
  assert.equal(spawned[0].stopped, true)
})
