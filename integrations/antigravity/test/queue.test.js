import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startFakeNode, until } from '../../runtime-sdk/testing/fake-node.js'
import { toPersonaId } from '../lib/map.js'
import { createAgyRuntime } from '../lib/runtime.js'

const FAKE = fileURLToPath(new URL('./fake-acp-cancel.mjs', import.meta.url))
const SESSION = '0c7d2c4e-5b1a-4f3e-9a6d-2f8b1c3d4e5f'
const SLOW = 15_000

function received(record) {
  return readFileSync(record, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-queue-'))
  const record = join(dir, 'record.jsonl')
  writeFileSync(record, '')
  const agyBin = join(dir, 'agy')
  writeFileSync(agyBin, `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' --record '${record}' "$@"\n`)
  chmodSync(agyBin, 0o755)
  const agyDir = join(dir, 'config')
  mkdirSync(join(agyDir, 'brain', SESSION), { recursive: true })
  const n = await startFakeNode(t)
  const runtime = createAgyRuntime({ agyBin, agyDir, home: dir, socketPath: n.path, log: () => {} })
  t.after(async () => {
    await runtime.stop()
    for (const m of received(record)) {
      if (m.started) {
        try { process.kill(m.started, 'SIGKILL') } catch {}
      }
    }
    rmSync(dir, { recursive: true, force: true })
  })
  runtime.start()
  await n.ready
  const rowOf = (pid) => n.last('runtime.sessions')?.sessions.find((s) => s.session_id === pid)
  return { n, dir, record, rowOf }
}

test('agy advertises queue capabilities, queues messages while busy, and supports edit/reorder/delete', async (t) => {
  const { n, dir, record, rowOf } = await setup(t)
  assert.equal(n.hello.caps.queue_edit, true)
  assert.equal(n.hello.caps.queue_send_now, true)

  const { session } = await n.peer.call('session.start', { cwd: dir, prompt: 'hold' })
  const pid = session.session_id
  assert.equal(pid, toPersonaId(SESSION))
  await until('first prompt running', () => received(record).some((m) => m.method === 'session/prompt'), SLOW)

  const q1 = await n.peer.call('session.send', { session_id: pid, text: 'First queued', client_msg_id: 'q1' })
  assert.equal(q1.queued, true)
  const q2 = await n.peer.call('session.send', {
    session_id: pid,
    text: 'Second queued',
    images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }],
    client_msg_id: 'q2',
  })
  assert.equal(q2.queued, true)
  const q3 = await n.peer.call('session.send', { session_id: pid, text: 'Third queued', client_msg_id: 'q3' })
  assert.equal(q3.queued, true)

  await until('queued list published', () => JSON.stringify(rowOf(pid)?.queued) === JSON.stringify(['First queued', 'Second queued', 'Third queued']), SLOW)

  // Reorder: move third before first
  const reordered = await n.peer.call('session.queue.edit', { session_id: pid, keep: [2, 0, 1] })
  assert.deepEqual(reordered.queue, ['First queued', 'Second queued', 'Third queued'])
  assert.equal(reordered.images?.[1]?.[0]?.data, 'iVBORw0KGgo=')
  await until('reordered queue published', () => JSON.stringify(rowOf(pid)?.queued) === JSON.stringify(['Third queued', 'First queued', 'Second queued']), SLOW)

  // Pull back / delete index 2 ('Second queued')
  const pulled = await n.peer.call('session.queue.edit', { session_id: pid, keep: [0, 1] })
  assert.deepEqual(pulled.queue, ['Third queued', 'First queued', 'Second queued'])
  assert.equal(pulled.images?.[2]?.[0]?.mime, 'image/png')
  await until('deleted queue published', () => JSON.stringify(rowOf(pid)?.queued) === JSON.stringify(['Third queued', 'First queued']), SLOW)

  // Invalid keep index is rejected with queue_changed
  await assert.rejects(
    n.peer.call('session.queue.edit', { session_id: pid, keep: [0, 9] }),
    (err) => err.code === 'queue_changed',
  )

  // Clear all remaining queued items
  await n.peer.call('session.queue.edit', { session_id: pid, keep: [] })
  await until('queue cleared', () => !rowOf(pid)?.queued?.length, SLOW)

  // Empty queue refuses edit and send_now with nothing_queued
  await assert.rejects(
    n.peer.call('session.queue.edit', { session_id: pid, keep: [] }),
    (err) => err.code === 'nothing_queued',
  )
  await assert.rejects(
    n.peer.call('session.queue.send_now', { session_id: pid }),
    (err) => err.code === 'nothing_queued',
  )
})

test('agy session.queue.send_now cancels the running turn and immediately sends queued messages', async (t) => {
  const { n, dir, record, rowOf } = await setup(t)
  const { session } = await n.peer.call('session.start', { cwd: dir, prompt: 'hold' })
  const pid = session.session_id
  await until('first prompt running', () => received(record).some((m) => m.method === 'session/prompt'), SLOW)

  await n.peer.call('session.send', { session_id: pid, text: 'Urgent 1', client_msg_id: 'u1' })
  await n.peer.call('session.send', { session_id: pid, text: 'Urgent 2', client_msg_id: 'u2' })
  await until('two queued', () => rowOf(pid)?.queued?.length === 2, SLOW)

  const res = await n.peer.call('session.queue.send_now', { session_id: pid })
  assert.equal(res.sent, true)
  assert.deepEqual(res.combined, ['Urgent 2'])

  await until('cancel sent and second prompt started', () => {
    const msgs = received(record)
    return msgs.some((m) => m.method === 'session/cancel') && msgs.filter((m) => m.method === 'session/prompt').length === 2
  }, SLOW)

  const prompts = received(record).filter((m) => m.method === 'session/prompt')
  const secondTexts = (prompts[1].params?.prompt || []).map((b) => b.text).filter(Boolean)
  assert.deepEqual(secondTexts, ['Urgent 1', 'Urgent 2'])
  await until('queue drained after send_now', () => !rowOf(pid)?.queued?.length, SLOW)
})
