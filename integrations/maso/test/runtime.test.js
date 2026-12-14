import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startFakeNode, until } from '../../runtime-sdk/testing/fake-node.js'
import { createMasoRuntime } from '../lib/runtime.js'

const MOCK_MODELS = [
  {
    key: 'gemini-4-neon',
    display_name: 'gemini-4-neon',
    compatible: true,
    selector_primary_key: 'gemini-4-neon',
    selector_variants: [
      { key: 'gemini-4-neon', label: 'Low', mode: 'low', compatible: true },
      { key: 'gemini-4-neon_reasoning_medium', label: 'Medium', mode: 'medium', compatible: true },
      { key: 'gemini-4-neon_reasoning_xhigh', label: 'Extra High', mode: 'xhigh', compatible: true },
    ],
  },
]

function startMockMaso(t) {
  const state = {
    created: [],
    posted: [],
    confirmed: [],
    patchedModels: [],
    controls: [],
    closed: [],
    sseClients: new Map(), // sid -> res
    sessions: [
      {
        session_id: 'existing-1',
        working_dir: '/tmp/proj-existing',
        model: 'gemini-4-neon_reasoning_medium',
        name: 'Existing MASO Chat',
        status: 'exit',
        updated_at: Date.now() / 1000,
      },
      {
        session_id: 'master',
        working_dir: '/tmp',
        model: 'gemini-4-neon',
        status: 'idle',
      },
    ],
    histories: {
      'existing-1': [
        { id: 'm1', role: 'user', content: 'hi existing' },
        { id: 'm2', role: 'assistant', content: 'hello from existing' },
      ],
    },
    onMessage: null,
  }

  const sendSse = (sid, event, payload) => {
    const res = state.sseClients.get(sid)
    if (!res || res.writableEnded) return
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
  }

  const readBody = (req) => new Promise((resolve) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try { resolve(raw ? JSON.parse(raw) : {}) } catch { resolve({}) }
    })
  })

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const p = url.pathname
    if (req.method === 'GET' && p === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', version: 'v0.9.2', master_ready: true }))
      return
    }
    if (req.method === 'GET' && p === '/api/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(MOCK_MODELS))
      return
    }
    if (req.method === 'GET' && p === '/api/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(state.sessions))
      return
    }
    if (req.method === 'POST' && p === '/api/sessions') {
      const body = await readBody(req)
      const sid = `sid-${state.created.length + 1}`
      state.created.push({ sid, body })
      state.sessions.push({
        session_id: sid,
        working_dir: body.working_dir,
        model: body.model,
        status: 'idle',
        updated_at: Date.now() / 1000,
      })
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ session_id: sid, agent_id: sid }))
      return
    }
    const streamMatch = p.match(/^\/api\/sessions\/([^/]+)\/stream$/)
    if (req.method === 'GET' && streamMatch) {
      const sid = decodeURIComponent(streamMatch[1])
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.write(': connected\n\n')
      state.sseClients.set(sid, res)
      req.on('close', () => {
        if (state.sseClients.get(sid) === res) state.sseClients.delete(sid)
      })
      return
    }
    const msgMatch = p.match(/^\/api\/sessions\/([^/]+)\/messages$/)
    if (req.method === 'POST' && msgMatch) {
      const sid = decodeURIComponent(msgMatch[1])
      const body = await readBody(req)
      state.posted.push({ sid, body })
      res.writeHead(202, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      if (state.onMessage) state.onMessage(sid, body, sendSse)
      return
    }
    const confirmMatch = p.match(/^\/api\/sessions\/([^/]+)\/confirm$/)
    if (req.method === 'POST' && confirmMatch) {
      const sid = decodeURIComponent(confirmMatch[1])
      const body = await readBody(req)
      state.confirmed.push({ sid, body })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      sendSse(sid, 'tool_result', { agent_id: sid, tool_call_id: body.tool_call_id, output: body.confirmed ? 'ran ok' : 'denied', success: body.confirmed })
      sendSse(sid, 'llm_token', { agent_id: sid, content: 'All done.' })
      sendSse(sid, 'agent_end', { agent_id: sid, stop_reason: 'completed' })
      return
    }
    const modelMatch = p.match(/^\/api\/sessions\/([^/]+)\/model$/)
    if (req.method === 'PATCH' && modelMatch) {
      const sid = decodeURIComponent(modelMatch[1])
      const body = await readBody(req)
      state.patchedModels.push({ sid, body })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    const controlMatch = p.match(/^\/api\/sessions\/([^/]+)\/control$/)
    if (req.method === 'POST' && controlMatch) {
      const sid = decodeURIComponent(controlMatch[1])
      const body = await readBody(req)
      state.controls.push({ sid, body })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      sendSse(sid, 'agent_end', { agent_id: sid, stop_reason: 'aborted' })
      return
    }
    const histMatch = p.match(/^\/api\/sessions\/([^/]+)\/history$/)
    if (req.method === 'GET' && histMatch) {
      const sid = decodeURIComponent(histMatch[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ messages: state.histories[sid] || [], has_more: false }))
      return
    }
    const delMatch = p.match(/^\/api\/sessions\/([^/]+)$/)
    if (req.method === 'DELETE' && delMatch) {
      const sid = decodeURIComponent(delMatch[1])
      state.closed.push(sid)
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(404)
    res.end(JSON.stringify({ detail: 'not found' }))
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      t.after(() => new Promise((r) => server.close(r)))
      resolve({ baseUrl: `http://127.0.0.1:${addr.port}`, state, sendSse })
    })
  })
}

test('MASO runtime full lifecycle: models, existing history, start, streaming, permission ask, mode switch, close', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'persona-maso-test-'))
  const mock = await startMockMaso(t)
  const node = await startFakeNode(t, { strict: true })
  const runtime = createMasoRuntime({
    home,
    baseUrl: mock.baseUrl,
    socketPath: node.path,
    prefsFile: join(home, 'maso-prefs.json'),
    refreshMs: 60_000,
    pushDelayMs: 10,
  })
  await runtime.start()
  await node.ready
  t.after(async () => {
    await runtime.stop()
    await rm(home, { recursive: true, force: true })
  })

  // 1. Check health & models
  const chk = await node.peer.call('launchers.check', {})
  assert.equal(chk.ok, true)
  assert.equal(chk.model, 'gemini-4-neon')

  const modRes = await node.peer.call('launchers.models', { refresh: true })
  assert.equal(modRes.models.length, 1)
  assert.deepEqual(modRes.models[0].efforts, ['low', 'medium', 'xhigh'])

  // 2. Existing MASO session discovered (master skipped) and history loads
  const sessionsOf = () => node.last('runtime.sessions')?.sessions || []
  await until('existing maso session listed', () => sessionsOf().some((s) => s.session_id === 'maso-existing-1'))
  assert.equal(sessionsOf().some((s) => s.session_id === 'maso-master'), false)
  const existingPage = await node.peer.call('session.items', { session_id: 'maso-existing-1' })
  assert.equal(existingPage.items.length, 2)
  assert.equal(existingPage.items[1].text, 'hello from existing')

  // 3. Start new session & run turn with thinking + tool_use + confirmation_required
  let resolveAsk
  node.resolve = () => new Promise((r) => { resolveAsk = r })

  mock.state.onMessage = (sid, _body, sendSse) => {
    sendSse(sid, 'llm_token', { agent_id: sid, reasoning: 'Plan step...' })
    sendSse(sid, 'tool_use', { agent_id: sid, tool_call_id: 'tc-42', tool: 'local_bash', args: { cmd: 'echo hi' } })
    sendSse(sid, 'confirmation_required', { agent_id: sid, tool_call_id: 'tc-42', tool: 'local_bash', args: { cmd: 'echo hi' } })
  }

  const started = await node.peer.call('session.start', {
    cwd: '/tmp/my-repo',
    model: 'gemini-4-neon',
    effort: 'medium',
    permission_mode: 'default',
  })
  const sid = started.session.session_id
  assert.equal(sid, 'maso-sid-1')
  assert.equal(mock.state.created[0].body.model, 'gemini-4-neon_reasoning_medium')
  assert.equal(mock.state.created[0].body.inject_memory, false)
  await until('new session published', () => sessionsOf().some((s) => s.session_id === sid))

  await node.peer.call('session.send', { session_id: sid, text: 'run echo', client_msg_id: 'cmsg-1' })

  // Wait for permission card on fake-node and approve it
  await until('permission card asked', () => node.asked.length > 0 && resolveAsk)
  const card = node.asked[0]
  assert.equal(card.kind, 'permission')
  assert.equal(card.tool_name, 'Bash')
  resolveAsk({ allow: true })

  await until('turn finished', () => {
    const row = sessionsOf().find((r) => r.session_id === sid)
    return row && row.status === 'done' && row.last_text.includes('All done')
  })

  assert.equal(mock.state.confirmed.length, 1)
  assert.equal(mock.state.confirmed[0].body.confirmed, true)

  const pageRes = await node.peer.call('session.items', { session_id: sid })
  const kinds = pageRes.items.map((i) => i.kind)
  assert.deepEqual(kinds, ['text', 'thinking', 'tool_use', 'tool_result', 'text'])
  assert.equal(pageRes.items[0].client_msg_id, 'cmsg-1')

  // 4. Switch model + effort + permission mode, verify bypassPermissions auto-confirms without asking phone
  await node.peer.call('session.modes', { session_id: sid, model: 'gemini-4-neon', effort: 'xhigh', permission_mode: 'bypassPermissions' })
  assert.equal(mock.state.patchedModels.at(-1).body.model, 'gemini-4-neon_reasoning_xhigh')

  mock.state.onMessage = (rawSid, _body, sendSse) => {
    sendSse(rawSid, 'tool_use', { agent_id: rawSid, tool_call_id: 'tc-43', tool: 'local_bash', args: { cmd: 'date' } })
    sendSse(rawSid, 'confirmation_required', { agent_id: rawSid, tool_call_id: 'tc-43', tool: 'local_bash', args: { cmd: 'date' } })
  }
  await node.peer.call('session.send', { session_id: sid, text: 'auto run', client_msg_id: 'cmsg-2' })
  await until('bypass auto-confirm finished', () => mock.state.confirmed.length === 2)
  assert.equal(node.asked.length, 1, 'bypassPermissions must not send a phone approval card')
  assert.equal(mock.state.confirmed[1].body.confirmed, true)

  // 5. Close session
  await node.peer.call('session.close', { session_id: sid })
  assert.deepEqual(mock.state.closed, ['sid-1'])
})
