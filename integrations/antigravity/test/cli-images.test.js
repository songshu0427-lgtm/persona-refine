import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startFakeNode, until } from '../../runtime-sdk/testing/fake-node.js'
import { createAgyRuntime } from '../lib/runtime.js'

const FAKE = fileURLToPath(new URL('./fake-acp-stream.mjs', import.meta.url))
const RAW = '11111111-2222-4333-8444-555555555555'
const SESSION = `agy-${RAW}`
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')

async function fixture(t, existingDir) {
  const directory = existingDir || mkdtempSync(join(tmpdir(), 'agy-cli-images-'))
  if (!existingDir) {
    writeFileSync(join(directory, 'updates.jsonl'), '')
    writeFileSync(join(directory, 'calls.jsonl'), '')
    const binary = join(directory, 'agy')
    writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' '${directory}' "$@"\n`)
    chmodSync(binary, 0o700)
    mkdirSync(join(directory, 'config/brain', RAW, '.user_uploaded'), { recursive: true })
    mkdirSync(join(directory, 'config/brain', RAW, '.system_generated/logs'), { recursive: true })
    t.after(() => rmSync(directory, { recursive: true, force: true }))
  }
  const node = await startFakeNode(t)
  const runtime = createAgyRuntime({
    agyBin: join(directory, 'agy'),
    agyDir: join(directory, 'config'),
    home: directory,
    socketPath: node.path,
    log: () => {},
  })
  t.after(async () => { await runtime.stop() })
  runtime.start()
  await node.ready
  const calls = () => readFileSync(join(directory, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const update = (value) => appendFileSync(join(directory, 'updates.jsonl'), `${JSON.stringify(value)}\n`)
  const promptCount = (count) => until(`${count} prompts started`, () => calls().filter((r) => r.method === 'session/prompt').length === count, 15_000)
  const writeTranscript = (rows) => {
    const body = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
    writeFileSync(join(directory, 'config/brain', RAW, '.system_generated/logs/transcript.jsonl'), body)
    writeFileSync(join(directory, 'config/brain', RAW, '.system_generated/logs/transcript_full.jsonl'), body)
  }
  return { node, runtime, directory, calls, update, promptCount, writeTranscript }
}

test('AGY CLI surfaces user images during live turns, after native export, and across reloads', { timeout: 20_000 }, async (t) => {
  const f = await fixture(t)
  await f.node.peer.call('session.start', { cwd: f.directory, assistant: true })
  await f.node.peer.call('session.watch', { session_id: SESSION })

  await f.node.peer.call('session.send', {
    session_id: SESSION,
    text: 'Check these two screenshots',
    images: [{ mime: 'image/png', data: png.toString('base64') }],
    client_msg_id: 'cli-img-1',
    assistant: true,
  })
  await f.promptCount(1)

  const livePage = await f.node.peer.call('session.items', { session_id: SESSION })
  assert.match(livePage.history, /user-media-v1/)
  assert.deepEqual(livePage.items.map((it) => it.kind), ['text', 'image'])
  assert.ok(livePage.items.every((it) => it.role === 'user' && it.seq === 1 && it.client_msg_id === 'cli-img-1'))
  assert.deepEqual(livePage.items[1].image, { mime: 'image/png', data: '', lazy: true })
  assert.equal(JSON.stringify(livePage).includes(png.toString('base64')), false, 'live items must stay lazy without inline bytes')
  assert.deepEqual(
    await f.node.peer.call('session.image', { session_id: SESSION, item_id: livePage.items[1].id }),
    { mime: 'image/png', data: png.toString('base64') },
  )

  const uploadA = join(f.directory, 'config/brain', RAW, '.user_uploaded/uploaded_1.png')
  const uploadB = join(f.directory, 'config/brain', RAW, '.user_uploaded/uploaded_mislabeled.png')
  writeFileSync(uploadA, png)
  writeFileSync(uploadB, jpeg)
  const exported = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      status: 'DONE',
      created_at: '2026-11-29T15:13:07Z',
      content: '<USER_REQUEST>\n<persona-context>\nnow\n</persona-context>\n\nCheck these two screenshots\n</USER_REQUEST>',
      media: [
        { mime_type: 'image/png', uri: uploadA },
        { mime_type: 'image/png', uri: uploadB },
        { mime_type: 'image/png', uri: 'https://example.com/blocked.png' },
        { mime_type: 'image/png', inline_data: png.toString('base64') },
      ],
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: '2026-11-29T15:13:10Z',
      content: 'Received both screenshots.',
    },
  ]
  f.writeTranscript(exported)
  f.update({ end: true })

  await until('exported reply with images lands', () => f.node.last('session.items')?.items?.some((it) => it.text === 'Received both screenshots.'))
  const finalPage = await f.node.peer.call('session.items', { session_id: SESSION })
  assert.deepEqual(finalPage.items.map((it) => it.kind), ['text', 'image', 'image', 'text'])
  assert.equal(finalPage.items[0].client_msg_id, 'cli-img-1')
  assert.equal(finalPage.items[1].client_msg_id, 'cli-img-1')
  assert.equal(finalPage.items[2].client_msg_id, 'cli-img-1')
  assert.equal(JSON.stringify(finalPage).includes(f.directory), false, 'private disk paths never leak into session.items')
  assert.deepEqual(
    await f.node.peer.call('session.image', { session_id: SESSION, item_id: finalPage.items[1].id }),
    { mime: 'image/png', data: png.toString('base64') },
  )
  assert.deepEqual(
    await f.node.peer.call('session.image', { session_id: SESSION, item_id: finalPage.items[2].id }),
    { mime: 'image/jpeg', data: jpeg.toString('base64') },
  )
  await assert.rejects(f.node.peer.call('session.image', { session_id: SESSION, item_id: finalPage.items[0].id }), { code: 'not_found' })

  await f.runtime.stop()
  const cold = await fixture(t, f.directory)
  const reloaded = await cold.node.peer.call('session.items', { session_id: SESSION })
  assert.deepEqual(reloaded.items.map((it) => it.kind), ['text', 'image', 'image', 'text'])
  assert.deepEqual(
    await cold.node.peer.call('session.image', { session_id: SESSION, item_id: reloaded.items[1].id }),
    { mime: 'image/png', data: png.toString('base64') },
  )
})

test('AGY CLI handles image-only prompts during live turns and after native export', { timeout: 20_000 }, async (t) => {
  const f = await fixture(t)
  await f.node.peer.call('session.start', { cwd: f.directory, assistant: true })
  await f.node.peer.call('session.watch', { session_id: SESSION })

  await f.node.peer.call('session.send', {
    session_id: SESSION,
    text: '',
    context: 'live snapshot',
    images: [{ mime: 'image/jpeg', data: jpeg.toString('base64') }],
    client_msg_id: 'image-only-1',
    assistant: true,
  })
  await f.promptCount(1)

  const livePage = await f.node.peer.call('session.items', { session_id: SESSION })
  assert.deepEqual(livePage.items.map((it) => it.kind), ['image'])
  assert.equal(livePage.items[0].client_msg_id, 'image-only-1')
  assert.deepEqual(
    await f.node.peer.call('session.image', { session_id: SESSION, item_id: livePage.items[0].id }),
    { mime: 'image/jpeg', data: jpeg.toString('base64') },
  )

  const upload = join(f.directory, 'config/brain', RAW, '.user_uploaded/uploaded_only.jpg')
  writeFileSync(upload, jpeg)
  f.writeTranscript([
    {
      step_index: 0,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      status: 'DONE',
      created_at: '2026-11-29T15:17:39Z',
      content: '<USER_REQUEST>\n<persona-context>\nlive snapshot\n</persona-context>\n\n</USER_REQUEST>',
      media: [{ mime_type: 'image/jpeg', uri: upload }],
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: '2026-11-29T15:17:42Z',
      content: 'Saw the image.',
    },
  ])
  f.update({ end: true })

  await until('image-only export settles', () => f.node.last('session.items')?.items?.some((it) => it.text === 'Saw the image.'))
  const finalPage = await f.node.peer.call('session.items', { session_id: SESSION })
  assert.deepEqual(finalPage.items.map((it) => it.kind), ['image', 'text'])
  assert.equal(finalPage.items[0].client_msg_id, 'image-only-1')
  assert.deepEqual(
    await f.node.peer.call('session.image', { session_id: SESSION, item_id: finalPage.items[0].id }),
    { mime: 'image/jpeg', data: jpeg.toString('base64') },
  )
})
