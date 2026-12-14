import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildModelCatalog,
  historyToTranscript,
  mapToolInput,
  mapToolName,
  resolveWireModel,
  splitWireModel,
} from '../lib/map.js'

const SAMPLE_MODELS = [
  {
    key: 'gemini-4-neon',
    display_name: 'gemini-4-neon',
    compatible: true,
    deprecated: false,
    selector_primary_key: 'gemini-4-neon',
    selector_variant_mode: 'low',
    selector_variants: [
      { key: 'gemini-4-neon', label: 'Low', mode: 'low', compatible: true },
      { key: 'gemini-4-neon_reasoning_medium', label: 'Medium', mode: 'medium', compatible: true },
      { key: 'gemini-4-neon_reasoning_high', label: 'High', mode: 'high', compatible: true },
      { key: 'gemini-4-neon_reasoning_xhigh', label: 'Extra High', mode: 'xhigh', compatible: true },
    ],
  },
  {
    key: 'seed-stable',
    display_name: 'seed-stable',
    compatible: true,
    recommended: true,
    selector_primary_key: 'seed-stable',
    selector_variant_mode: 'none',
    selector_variants: [
      { key: 'seed-stable', label: 'Disabled', mode: 'none', compatible: true },
      { key: 'seed-stable-reasoning', label: 'Medium', mode: 'medium', compatible: true },
      { key: 'seed-stable-reasoning-high', label: 'High', mode: 'high', compatible: true },
    ],
  },
  {
    key: 'broken-model',
    display_name: 'broken-model',
    compatible: false,
  },
]

test('buildModelCatalog groups variants and resolves efforts cleanly', () => {
  const cat = buildModelCatalog(SAMPLE_MODELS, 'gemini-4-neon_reasoning_xhigh')
  assert.equal(cat.models.length, 2)
  const neon = cat.models.find((m) => m.id === 'gemini-4-neon')
  assert.ok(neon)
  assert.equal(neon.default, true)
  assert.deepEqual(neon.efforts, ['low', 'medium', 'high', 'xhigh'])
  assert.equal(neon.default_effort, 'xhigh')

  assert.equal(resolveWireModel(cat, 'gemini-4-neon', 'medium'), 'gemini-4-neon_reasoning_medium')
  assert.equal(resolveWireModel(cat, 'gemini-4-neon', 'low'), 'gemini-4-neon')
  assert.equal(resolveWireModel(cat, 'gemini-4-neon_reasoning_high', ''), 'gemini-4-neon_reasoning_high')
  assert.equal(resolveWireModel(cat, 'seed-stable', 'none'), 'seed-stable')
  assert.equal(resolveWireModel(cat, 'seed-stable', 'off'), 'seed-stable')
  assert.equal(resolveWireModel(cat, 'seed-stable', 'high'), 'seed-stable-reasoning-high')

  assert.deepEqual(splitWireModel(cat, 'gemini-4-neon_reasoning_medium'), {
    model: 'gemini-4-neon',
    effort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  })
})

test('mapToolName and mapToolInput normalize MASO tools to Persona conventions', () => {
  assert.equal(mapToolName('local_bash'), 'Bash')
  assert.equal(mapToolName('edit_file'), 'Edit')
  assert.equal(mapToolName('read_file'), 'Read')
  assert.deepEqual(mapToolInput('Bash', { cmd: 'ls -la' }), { cmd: 'ls -la', command: 'ls -la' })
  assert.deepEqual(
    mapToolInput('Edit', { path: 'a.txt', oldText: 'foo', newText: 'bar' }),
    { path: 'a.txt', oldText: 'foo', newText: 'bar', file_path: 'a.txt', old_string: 'foo', new_string: 'bar' },
  )
})

test('historyToTranscript converts user, reasoning, text, tool_calls, and tool results', () => {
  const tr = historyToTranscript([
    { role: 'system', content: 'hidden system' },
    { role: 'user', content: 'check file' },
    {
      role: 'assistant',
      reasoning_content: 'thinking step',
      content: 'Let me read it.',
      tool_calls: [{ id: 'tc1', tool: 'read_file', args: { path: 'README.md' } }],
    },
    { role: 'tool', tool_call_id: 'tc1', output: 'hello world', success: true },
  ])
  assert.equal(tr.items.length, 5)
  assert.equal(tr.items[0].kind, 'text')
  assert.equal(tr.items[0].role, 'user')
  assert.equal(tr.items[1].kind, 'thinking')
  assert.equal(tr.items[2].kind, 'text')
  assert.equal(tr.items[3].kind, 'tool_use')
  assert.equal(tr.items[3].tool_name, 'Read')
  assert.equal(tr.items[3].tool_input.file_path, 'README.md')
  assert.equal(tr.items[4].kind, 'tool_result')
  assert.equal(tr.items[4].is_error, false)
  assert.equal(tr.items[4].text, 'hello world')
})
