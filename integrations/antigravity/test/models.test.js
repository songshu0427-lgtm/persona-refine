import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { startFakeNode, until } from '../../runtime-sdk/testing/fake-node.js'
import { createAgyRuntime } from '../lib/runtime.js'
import { mapModels } from '../lib/models.js'

const entries = ['medium', 'high', 'low'].map((level) => ({ modelId: `gemini-future-${level}`, name: `Gemini Future (${level})` }))

test('native catalog preserves new IDs, defaults and only advertised thinking variants', () => {
  const models = mapModels([...entries, entries[0], { modelId: 'single', name: 'Single' }], entries[1].name)
  assert.equal(models.length, 4)
  assert.equal(models[1].default, true)
  assert.deepEqual(models[0].efforts, ['low', 'medium', 'high'])
  assert.deepEqual(models[3].efforts, [])
  assert.equal(models[0].default_effort, 'medium')
})

async function fixture(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agy-models-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const catalog = (value) => writeFileSync(join(home, 'catalog.json'), JSON.stringify(value))
  catalog({ models: entries })
  const agyDir = join(home, 'settings')
  mkdirSync(agyDir)
  const settings = (value) => writeFileSync(join(agyDir, 'settings.json'), JSON.stringify(value))
  settings({ model: entries[1].name, agentMode: 'auto' })
  const bin = join(home, 'agy')
  const fake = fileURLToPath(new URL('./fake-acp-models.mjs', import.meta.url))
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${fake}' '${home}' "$@"\n`)
  chmodSync(bin, 0o755)
  const n = await startFakeNode(t)
  const runtime = createAgyRuntime({ home, agyDir, agyBin: bin, checkTimeoutMs: options.checkTimeoutMs, personadBin: '/missing', socketPath: n.path, log: () => {} })
  t.after(() => runtime.stop())
  runtime.start()
  await n.ready
  const calls = () => readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  if (options.noStart) return { n, home, catalog, calls, settings }
  const { session } = await n.peer.call('session.start', { cwd: home })
  const sessionId = session.session_id
  const row = () => n.last('runtime.sessions')?.sessions.find((entry) => entry.session_id === sessionId)
  return { n, home, catalog, settings, sessionId, row, session, calls }
}

test('catalog discovery and refresh use native CLI data and current settings', async (t) => {
  const { n, catalog, settings } = await fixture(t)
  let result = await n.peer.call('launchers.models', {})
  assert.equal(result.models.find((model) => model.default)?.id, entries[1].modelId)
  catalog({ models: [...entries, { modelId: 'new-native-model', name: 'New Native Model' }] })
  settings({ model: 'new-native-model' })
  result = await n.peer.call('launchers.models', { refresh: true })
  assert.equal(result.models.at(-1).default, true)
  await until('native configuration', () => n.last('runtime.launchers')?.launchers[0].model === 'New Native Model')
  catalog({ error: 'Please sign in' })
  await assert.rejects(n.peer.call('launchers.models', { refresh: true }), /Please sign in/)
})

test('session controls confirm native state and preserve acknowledged fields on failure', async (t) => {
  const { n, sessionId, row, session } = await fixture(t)
  assert.equal(n.hello.caps.model, true)
  assert.equal(n.hello.caps.models, true)
  assert.equal(session.model, entries[1].modelId)
  assert.equal(session.permission_mode, 'auto')
  assert.equal(session.effort, 'high')
  await until('empty owned session remains listed', () => row()?.status === 'idle')
  await n.peer.call('session.modes', { session_id: sessionId, model: entries[1].modelId, permission_mode: 'auto' })
  await until('native configuration', () => row()?.model === entries[1].modelId && row()?.permission_mode === 'auto')
  await assert.rejects(n.peer.call('session.modes', { session_id: sessionId, model: 'missing' }), /Model unavailable/)
  assert.equal(row().model, entries[1].modelId)
  await n.peer.call('session.modes', { session_id: sessionId, effort: 'low' })
  await until('native configuration', () => row()?.model === entries[2].modelId && row()?.effort === 'low')
  await assert.rejects(n.peer.call('session.modes', { session_id: sessionId, model: entries[1].modelId, effort: 'max' }), /Thinking level unavailable/)
  await until('native configuration', () => row()?.model === entries[1].modelId && row()?.effort === 'high')
  await n.peer.call('session.modes', { session_id: sessionId, permission_mode: 'bypassPermissions' })
  await until('native configuration', () => row()?.permission_mode === 'bypassPermissions')
})

test('a rejected startup configuration closes the newly created native session', async (t) => {
  const { n, calls } = await fixture(t)
  await assert.rejects(n.peer.call('session.start', { model: 'missing' }), /Model unavailable/)
  assert.equal(calls().filter((call) => call.method === 'session/close').length, 1)
})


test('availability checks use native ACP and deny tools without phone cards', async (t) => {
  const { n, home, catalog, calls } = await fixture(t, { noStart: true })
  catalog({ models: entries, askPermission: true })
  const result = await n.peer.call('launchers.check', { cwd: home, prompt: 'Reply with OK' })
  assert.equal(n.hello.caps.check, true)
  assert.equal(result.ok, true)
  assert.equal(result.answer, 'OK')
  assert.equal(result.model, entries[1].modelId)
  assert.equal(n.asked.length, 0)
  assert.equal(calls().find((call) => call.method === 'session/set_mode')?.params?.modeId, 'default')
  assert.equal(calls().find((call) => call.id === 'check-permission')?.result?.outcome?.outcome, 'cancelled')
  assert.equal(calls().filter((call) => call.method === 'session/close').length, 1)
  assert.equal(n.last('runtime.sessions')?.sessions.length ?? 0, 0)
})

test('failed availability inference closes the check session and propagates the native error', async (t) => {
  const { n, home, catalog, calls } = await fixture(t, { noStart: true })
  catalog({ models: entries, promptError: 'Provider unavailable' })
  await assert.rejects(n.peer.call('launchers.check', { cwd: home, prompt: 'Reply with OK' }), /Provider unavailable/)
  assert.equal(calls().filter((call) => call.method === 'session/close').length, 1)
})

test('an availability timeout cancels its prompt and closes the session', async (t) => {
  // Warm the ACP process before measuring the prompt timeout.
  const { n, home, catalog, calls } = await fixture(t, { checkTimeoutMs: 200 })
  catalog({ models: entries, holdPrompt: true })
  await assert.rejects(n.peer.call('launchers.check', { cwd: home, prompt: 'Reply with OK' }), /timed out/)
  assert.equal(calls().filter((call) => call.method === 'session/cancel').length, 1)
  assert.equal(calls().filter((call) => call.method === 'session/close').length, 1)
})


for (const model of [entries[1].name, entries[1].modelId]) {
  test(`new sessions apply the configured default ${model}`, async (t) => {
    const { n, home, settings, calls } = await fixture(t, { noStart: true })
    settings({ model })
    const result = await n.peer.call('session.start', { cwd: home })
    assert.equal(result.session.model, entries[1].modelId)
    assert.equal(calls().find((call) => call.method === 'session/set_model')?.params?.modelId, entries[1].modelId)
  })
}

test('an explicit caller model overrides the configured default', async (t) => {
  const { n, home } = await fixture(t, { noStart: true })
  const result = await n.peer.call('session.start', { cwd: home, model: entries[2].modelId })
  assert.equal(result.session.model, entries[2].modelId)
  assert.equal(result.session.effort, 'low')
})

test('resuming a session does not replace its native model with the configured default', async (t) => {
  const { n, calls } = await fixture(t, { noStart: true })
  await n.peer.call('session.modes', { session_id: 'agy-11111111-2222-3333-4444-555555555555', permission_mode: 'default' })
  assert.equal(calls().filter((call) => call.method === 'session/set_model').length, 0)
})

test('native catalog recognizes minimal, xhigh and max thinking levels', () => {
  const neon = ['low', 'medium', 'high', 'xhigh', 'max'].map((level) => ({
    modelId: `gemini-4-neon-${level}`,
    name: `Gemini 4 Neon (${level})`,
  }))
  const models = mapModels(neon, 'gemini-4-neon-xhigh')
  const xhigh = models.find((m) => m.id === 'gemini-4-neon-xhigh')
  assert.equal(xhigh?.default, true)
  assert.equal(xhigh?.default_effort, 'xhigh')
  assert.deepEqual(xhigh?.efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
})

test('persisted session model, effort and permission mode survive restart and re-apply on resume', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-prefs-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const agyDir = join(home, 'settings')
  mkdirSync(agyDir, { recursive: true })
  const catalogEntries = [...entries, { modelId: 'single', name: 'Single' }]
  writeFileSync(join(home, 'catalog.json'), JSON.stringify({ models: catalogEntries }))
  const bin = join(home, 'agy')
  const fake = fileURLToPath(new URL('./fake-acp-models.mjs', import.meta.url))
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${fake}' '${home}' "$@"\n`)
  chmodSync(bin, 0o755)

  const rawId = '11111111-2222-3333-4444-555555555555'
  const sessionId = `agy-${rawId}`
  const logsDir = join(agyDir, 'brain', rawId, '.system_generated', 'logs')
  mkdirSync(logsDir, { recursive: true })
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hi' })}\n` +
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'hello', model: 'gemini-4-neon-xhigh' })}\n`,
  )

  // First runtime: before any saved pref, transcript model & xhigh effort are inferred automatically.
  const n1 = await startFakeNode(t)
  const rt1 = createAgyRuntime({ home, agyDir, agyBin: bin, personadBin: '/missing', socketPath: n1.path, log: () => {} })
  rt1.start()
  await n1.ready
  const row1 = () => n1.last('runtime.sessions')?.sessions.find((entry) => entry.session_id === sessionId)
  await until('transcript model fallback', () => row1()?.model === 'gemini-4-neon-xhigh' && row1()?.effort === 'xhigh')

  // User switches model + permission mode; both persist to disk.
  await n1.peer.call('session.modes', { session_id: sessionId, model: entries[2].modelId, permission_mode: 'bypassPermissions' })
  await until('saved mode and model', () => row1()?.model === entries[2].modelId && row1()?.effort === 'low' && row1()?.permission_mode === 'bypassPermissions')
  await rt1.stop()

  // Second runtime (simulating companion/service restart): prefs hydrate immediately before any ACP call.
  writeFileSync(join(home, 'calls.jsonl'), '')
  const n2 = await startFakeNode(t)
  const rt2 = createAgyRuntime({ home, agyDir, agyBin: bin, personadBin: '/missing', socketPath: n2.path, log: () => {} })
  t.after(() => rt2.stop())
  rt2.start()
  await n2.ready
  const row2 = () => n2.last('runtime.sessions')?.sessions.find((entry) => entry.session_id === sessionId)
  await until('hydrated prefs after restart', () => row2()?.model === entries[2].modelId && row2()?.effort === 'low' && row2()?.permission_mode === 'bypassPermissions')

  // Sending a message with no explicit model/mode resumes the session and re-applies persisted options to ACP.
  await n2.peer.call('session.send', { session_id: sessionId, text: 'continue' })
  await until('send turn settles', () => {
    const raw = readFileSync(join(home, 'calls.jsonl'), 'utf8')
    return raw.includes('"session/prompt"') && row2()?.status !== 'working'
  })
  const callsAfterSend = readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  assert.equal(callsAfterSend.some((call) => call.method === 'session/resume'), true)
  assert.equal(callsAfterSend.some((call) => call.method === 'session/set_model' && call.params?.modelId === entries[2].modelId), true)
  assert.equal(callsAfterSend.some((call) => call.method === 'session/set_mode' && call.params?.modeId === 'accept-edits'), true)
  assert.equal(row2()?.model, entries[2].modelId)
  assert.equal(row2()?.effort, 'low')
  assert.equal(row2()?.permission_mode, 'bypassPermissions')

  // Switching to a model without thinking levels clears stale persisted effort.
  await n2.peer.call('session.modes', { session_id: sessionId, model: 'single' })
  await until('non-thinking model clears effort', () => row2()?.model === 'single' && row2()?.effort === undefined && row2()?.permission_mode === 'bypassPermissions')
  const savedOnDisk = JSON.parse(readFileSync(join(agyDir, 'persona-session-prefs.json'), 'utf8'))
  assert.equal(savedOnDisk[rawId]?.model, 'single')
  assert.equal(savedOnDisk[rawId]?.mode, 'bypassPermissions')
  assert.equal('effort' in (savedOnDisk[rawId] || {}), false)
})
