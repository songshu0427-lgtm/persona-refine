import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyAcpUpdate,
  blankTranscript,
  buildDoubaoAcpArgs,
  doubaoEnv,
  parseDoubaoModels,
} from '../lib/map.js'

test('doubaoEnv sets DOUBAO_CLI_NO_UPDATE_CHECK and merges no_proxy without duplicates', () => {
  const env = doubaoEnv({ no_proxy: 'localhost,doubao.com' })
  assert.equal(env.DOUBAO_CLI_NO_UPDATE_CHECK, '1')
  assert.equal(env.no_proxy, 'localhost,doubao.com,.doubao.com,byteimg.com,.byteimg.com')
  assert.equal(env.NO_PROXY, 'localhost,doubao.com,.doubao.com,byteimg.com,.byteimg.com')
})

test('buildDoubaoAcpArgs aligns default Auto+high and permission flags', () => {
  assert.deepEqual(
    buildDoubaoAcpArgs({ cwd: '/tmp/repo' }),
    ['acp', 'serve', '--permission-mode', 'default', '--model', 'Auto', '--effort', 'high', '-C', '/tmp/repo'],
  )
  assert.deepEqual(
    buildDoubaoAcpArgs({ cwd: '/tmp/repo', model: '5101', effort: 'max', permissionMode: 'bypassPermissions' }),
    ['acp', 'serve', '-y', '--model', '5101', '--effort', 'max', '-C', '/tmp/repo'],
  )
})

test('parseDoubaoModels decodes doubao model list --json envelope with stderr/prefix tolerance', () => {
  const raw = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: {
      type: 'model_list',
      models: [
        { id: '9', name: 'Auto', is_default: true, efforts: ['low', 'medium', 'high'], default_effort: 'high' },
        { id: '5101', name: 'Doubao-Seed-Code', is_default: false, efforts: ['low', 'high', 'max'], default_effort: 'high' },
      ],
    },
  })
  const parsed = parseDoubaoModels(`some telemetry line\n${raw}\n`)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].id, '9')
  assert.equal(parsed[0].name, 'Auto')
  assert.equal(parsed[0].default, true)
  assert.deepEqual(parsed[0].efforts, ['low', 'medium', 'high'])
  assert.equal(parsed[0].default_effort, 'high')
  assert.deepEqual(parsed[0].aliases, ['Auto'])
})

test('applyAcpUpdate skips placeholder tool calls and records thinking/text/tool/diff cleanly', () => {
  const st = blankTranscript()
  assert.equal(applyAcpUpdate(st, { sessionUpdate: 'tool_call', toolCallId: 'p1', title: '继续处理任务中' }), null)
  applyAcpUpdate(st, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } })
  applyAcpUpdate(st, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } })
  applyAcpUpdate(st, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', rawInput: { command: 'ls' } })
  applyAcpUpdate(st, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: 'a.txt' })
  assert.deepEqual(st.items.map((i) => i.kind), ['thinking', 'text', 'tool_use', 'tool_result'])
  assert.equal(st.items[2].tool_name, 'Bash')
  assert.equal(st.items[3].text, 'a.txt')
})
