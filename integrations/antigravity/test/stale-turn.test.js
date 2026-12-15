import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { startFakeNode, until } from '../../runtime-sdk/testing/fake-node.js'
import { AgyAcpClient } from '../lib/acp.js'
import { createAgyRuntime } from '../lib/runtime.js'

const RAW = '355f3bf8-009b-4b28-8af9-d354db9600e4'
const SESSION = `agy-${RAW}`

const FAKE_SCRIPT = `
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

if (process.argv.includes('models')) { console.log('test-model\\tTest Model'); process.exit(0) }
const dir = process.argv[2]
const calls = dir + '/calls.jsonl'
const modeFile = dir + '/mode.json'
const dbPath = dir + '/config/conversation_summaries.db'
const transcriptPath = dir + '/config/brain/${RAW}/.system_generated/logs/transcript_full.jsonl'
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const readMode = () => JSON.parse(readFileSync(modeFile, 'utf8'))

const rl = createInterface({ input: process.stdin })
let promptCount = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  appendFileSync(calls, JSON.stringify(msg) + '\\n')
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { version: 'test' } } })
  }
  if (msg.method === 'session/resume' || msg.method === 'session/close' || msg.method === 'session/set_mode' || msg.method === 'session/set_model') {
    return send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
  if (msg.method === 'session/prompt') {
    promptCount++
    const mode = readMode()
    if (mode.behavior === 'hang_after_idle_reply' && promptCount === 1) {
      // Simulate agy acp prompt.go:360 bug: the cascade finishes, exports the final reply, flips SQLite to IDLE,
      // yet session/prompt NEVER replies and session/cancel is ignored.
      const now = new Date().toISOString()
      appendFileSync(transcriptPath, [
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: now, content: 'First' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: now, content: 'Done reply' }),
      ].join('\\n') + '\\n')
      const db = new DatabaseSync(dbPath)
      db.prepare('UPDATE conversation_summaries SET status = ?, not_fully_idle = 0, step_count = 4, last_modified_time = ? WHERE conversation_id = ?')
        .run('CASCADE_RUN_STATUS_IDLE', now, '${RAW}')
      db.close()
      return
    }
    if (mode.behavior === 'running_forever') {
      const db = new DatabaseSync(dbPath)
      db.prepare('UPDATE conversation_summaries SET status = ?, not_fully_idle = 1, last_modified_time = ? WHERE conversation_id = ?')
        .run('CASCADE_RUN_STATUS_RUNNING', new Date().toISOString(), '${RAW}')
      db.close()
      return
    }
    if (mode.behavior === 'open_tool_idle_db') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: '${RAW}', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'Bash', rawInput: { cmd: 'sleep 60' } } },
      })
      return
    }
    if (mode.behavior === 'ignore_cancel_while_idle') {
      // Never answers prompt and ignores session/cancel while DB is already IDLE.
      return
    }
    // Normal prompt completion (including queued successor after stale-settle).
    const now = new Date().toISOString()
    appendFileSync(transcriptPath, [
      JSON.stringify({ step_index: 4, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: now, content: 'Queued follow-up' }),
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: now, content: 'Follow-up done' }),
    ].join('\\n') + '\\n')
    const db = new DatabaseSync(dbPath)
    db.prepare('UPDATE conversation_summaries SET status = ?, not_fully_idle = 0, step_count = 6, last_modified_time = ? WHERE conversation_id = ?')
      .run('CASCADE_RUN_STATUS_IDLE', now, '${RAW}')
    db.close()
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`

async function setup(t, behavior, extraOpts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agy-stale-turn-'))
  const config = join(home, 'config')
  const logs = join(config, 'brain', RAW, '.system_generated/logs')
  mkdirSync(logs, { recursive: true })
  const at = '2026-12-15T14:00:00Z'
  writeFileSync(join(logs, 'transcript_full.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: at, content: 'Old' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: at, content: 'Old answer' }),
  ].join('\n') + '\n')
  writeFileSync(join(home, 'calls.jsonl'), '')
  writeFileSync(join(home, 'mode.json'), JSON.stringify({ behavior }))
  const fakeMjs = join(home, 'fake.mjs')
  writeFileSync(fakeMjs, FAKE_SCRIPT)
  const agyBin = join(home, 'agy')
  writeFileSync(agyBin, `#!/bin/sh\nexec '${process.execPath}' '${fakeMjs}' '${home}' "$@"\n`)
  chmodSync(agyBin, 0o700)

  const db = new DatabaseSync(join(config, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER, killed INTEGER, step_count INTEGER, title TEXT, workspace_uris TEXT, last_modified_time TEXT)')
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, 0, 0, 2, ?, ?, ?)').run(
    RAW, 'CASCADE_RUN_STATUS_IDLE', 'webparse', JSON.stringify([`file://${home}`]), at,
  )

  const node = await startFakeNode(t)
  const runtime = createAgyRuntime({
    home,
    agyDir: config,
    agyBin,
    socketPath: node.path,
    log: () => {},
    turnPollMs: 40,
    staleTurnIdleMs: 120,
    staleConfirmMs: 80,
    cancelForceSettleMs: 120,
    interruptSettleMs: 150,
    ...extraOpts,
  })
  t.after(async () => {
    await runtime.stop()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  runtime.start()
  await node.ready
  await until('inventory ready', () => node.last('runtime.sessions')?.sessions.some((s) => s.session_id === SESSION))
  const calls = () => readFileSync(join(home, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const sessionRow = () => node.last('runtime.sessions')?.sessions.find((s) => s.session_id === SESSION)
  return { node, runtime, db, calls, sessionRow, home, agyBin }
}

test('self-heals a hung session/prompt once native state is IDLE with completed reply and drains queued work cleanly', async (t) => {
  const { node, calls, sessionRow } = await setup(t, 'hang_after_idle_reply', {
    staleTurnIdleMs: 350,
    staleConfirmMs: 150,
  })
  await node.peer.call('session.send', { session_id: SESSION, text: 'First' })
  await until('first prompt reached agy', () => calls().some((c) => c.method === 'session/prompt'))
  await until('session is working', () => sessionRow()?.status === 'working', 2_000)
  // Queue a second message while the first prompt is hung.
  await node.peer.call('session.send', { session_id: SESSION, text: 'Queued follow-up' })
  assert.equal(sessionRow()?.status, 'working')

  // Runtime detects stale working, closes the stale ACP session, re-resumes cleanly, and drains the queued turn.
  await until('queued follow-up runs and settles', () => calls().filter((c) => c.method === 'session/prompt').length === 2, 5_000)
  await until('session settles to done without turn_error', () => sessionRow()?.status !== 'working', 5_000)

  const row = sessionRow()
  assert.equal(row?.turn_error, undefined, 'stale self-heal must not report a bogus turn_error')
  assert.equal(calls().some((c) => c.method === 'session/cancel'), true)
  assert.equal(calls().some((c) => c.method === 'session/close'), true)
  assert.equal(calls().filter((c) => c.method === 'session/resume').length, 2, 're-resumes session before queued turn')
})

test('never falsely settles a legitimately running turn or open tool call', async (t) => {
  const { node, calls, sessionRow } = await setup(t, 'running_forever')
  await node.peer.call('session.send', { session_id: SESSION, text: 'Long job' })
  await until('prompt reached agy', () => calls().some((c) => c.method === 'session/prompt'))
  await new Promise((r) => setTimeout(r, 450))
  assert.equal(sessionRow()?.status, 'working')
  assert.equal(calls().some((c) => c.method === 'session/cancel'), false)

  const env2 = await setup(t, 'open_tool_idle_db')
  await env2.node.peer.call('session.send', { session_id: SESSION, text: 'Tool job' })
  await until('prompt reached agy', () => env2.calls().some((c) => c.method === 'session/prompt'))
  await new Promise((r) => setTimeout(r, 450))
  assert.equal(env2.sessionRow()?.status, 'working')
  assert.equal(env2.calls().some((c) => c.method === 'session/cancel'), false)
})

test('manual interrupt force-settles a hung prompt when agy acp ignores session/cancel after native IDLE', async (t) => {
  const { node, calls, sessionRow } = await setup(t, 'ignore_cancel_while_idle')
  await node.peer.call('session.send', { session_id: SESSION, text: 'Stuck' })
  await until('prompt reached agy', () => calls().some((c) => c.method === 'session/prompt'))
  await until('session is working', () => sessionRow()?.status === 'working', 2_000)

  const intr = await node.peer.call('session.interrupt', { session_id: SESSION })
  assert.equal(intr.ok, true)
  await until('session leaves working state after force-settled interrupt', () => sessionRow()?.status !== 'working', 3_000)
  assert.equal(sessionRow()?.turn_error, undefined)
})

test('AgyAcpClient.prompt cleans up pending entry on AbortSignal and ignores late responses', async (t) => {
  const { agyBin } = await setup(t, 'ignore_cancel_while_idle')
  const acp = new AgyAcpClient({ bin: agyBin, args: ['acp'] })
  t.after(() => acp.stop())
  await acp.ensureStarted()
  const ac = new AbortController()
  const p = acp.prompt(RAW, [{ type: 'text', text: 'hold' }], { signal: ac.signal })
  await until('prompt registered in pending', () => acp.pending.size === 1, 2_000)
  ac.abort(new Error('manual abort'))
  await assert.rejects(p, /manual abort/)
  assert.equal(acp.pending.size, 0)
})
