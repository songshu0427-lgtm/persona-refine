import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { MCP_SERVER_NAMES } from '../../runtime-sdk/lib/compat.js'
import {
  agyModeToPersona,
  cleanGenericOutput,
  cleanUserText,
  mapToolCall,
  mapToolInput,
  mapToolName,
  personaModeToAgy,
  readTranscript,
  readTranscriptSummary,
  stepsToItems,
  summarizeSteps,
  toAgyId,
  toPersonaId,
} from '../lib/map.js'

describe('antigravity transcript and tool mapping', () => {
  it('keeps reply previews within the latest explicit user turn', () => {
    const question = { type: 'PLANNER_RESPONSE', content: 'Which configuration should I use?' }
    const prompt = { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'What were the results?' }
    const tools = [
      { type: 'PLANNER_RESPONSE', thinking: 'Should I inspect the logs?', tool_calls: [{ name: 'run_command', args: { CommandLine: 'cat result.log' } }] },
      { type: 'GENERIC', content: 'Retry the command?' },
    ]
    const cases = [
      ['user question alone', [prompt], ''],
      ['answered assistant question', [question, prompt], ''],
      ['thinking and tools after user question', [question, prompt, ...tools], ''],
      ['new assistant question', [prompt, ...tools, question], question.content],
      ['empty explicit prompt', [question, { ...prompt, content: '' }], ''],
      ['system input preserves assistant reply', [question, { ...prompt, source: 'SYSTEM' }], question.content],
    ]
    for (const [name, steps, expected] of cases) {
      assert.equal(stepsToItems(steps).lastText, expected, name)
    }
    const { items } = stepsToItems([prompt, ...tools])
    assert.equal(items[0].role, 'user')
    assert.equal(items[0].text, prompt.content)
    assert.equal(items.at(-1).text, tools[1].content)
  })

  it('omits unresolvable tool media but preserves Read preview metadata', () => {
    const { items } = stepsToItems([
      { step_index: 0, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'view_file', args: { AbsolutePath: '/tmp/chart.png' } }] },
      { step_index: 1, type: 'GENERIC', content: 'Image loaded', media: [{ mime_type: 'image/png' }] },
    ])
    assert.equal(items.filter(item => item.kind === 'image').length, 0)
    assert.equal(items[0].tool_name, 'Read')
    assert.equal(items[0].tool_input.file_path, '/tmp/chart.png')
    assert.equal(items.at(-1).text, 'Image loaded')
  })

  it('converts session ids between persona and agy', () => {
    assert.equal(toPersonaId('ad40e999-0253-4097-8ee2-a70f9259e88b'), 'agy-ad40e999-0253-4097-8ee2-a70f9259e88b')
    assert.equal(toPersonaId('agy-ad40e999-0253-4097-8ee2-a70f9259e88b'), 'agy-ad40e999-0253-4097-8ee2-a70f9259e88b')
    assert.equal(toAgyId('agy-ad40e999-0253-4097-8ee2-a70f9259e88b'), 'ad40e999-0253-4097-8ee2-a70f9259e88b')
  })

  it('extracts user request and strips persona-context', () => {
    const raw = `<USER_REQUEST>\n<persona-context>\nsnapshot\n</persona-context>\n\nHello world\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>`
    assert.equal(cleanUserText(raw), 'Hello world')
  })

  it('maps tool names and inputs to Persona conventions', () => {
    assert.equal(mapToolName('run_command'), 'Bash')
    assert.deepEqual(mapToolInput('run_command', { CommandLine: 'npm test', toolSummary: 'Run tests' }), {
      command: 'npm test',
      description: 'Run tests',
    })
    assert.equal(mapToolName('view_file'), 'Read')
    assert.deepEqual(mapToolInput('view_file', { AbsolutePath: '/tmp/a.txt' }), { file_path: '/tmp/a.txt' })
    assert.equal(mapToolName('replace_file_content'), 'Edit')
    assert.deepEqual(
      mapToolInput('replace_file_content', {
        TargetFile: '/tmp/a.txt',
        TargetContent: 'old',
        ReplacementContent: 'new',
      }),
      { file_path: '/tmp/a.txt', old_string: 'old', new_string: 'new' },
    )
  })

  it('normalizes Antigravity eager, scoped, compatibility, and proxied Persona MCP tool names', () => {
    for (const server of MCP_SERVER_NAMES) {
      for (const prefix of [`mcp_${server}`, `mcp_${server}_0c671287`, `mcp_${server}_55a1c59d`]) {
        assert.equal(mapToolName(`${prefix}_notify_user`), 'mcp__persona__notify_user')
        assert.equal(mapToolName(`${prefix}_ask_user`), 'mcp__persona__ask_user')
        assert.equal(mapToolName(`${prefix}_task_review`), 'mcp__persona__task_review')
        assert.equal(mapToolName(`${prefix}_supervision_finish`), 'mcp__persona__supervision_finish')
        assert.equal(mapToolName(`${prefix}_persona_settings`), 'mcp__persona__persona_settings')
      }
      assert.deepEqual(
        mapToolCall(`mcp_${server}_0c671287_persona_call`, {
          name: 'task_review',
          arguments: { todo_id: 'todo_1', verdict: 'accepted' },
        }),
        {
          toolName: 'mcp__persona__task_review',
          toolInput: { todo_id: 'todo_1', verdict: 'accepted' },
        },
      )
      assert.deepEqual(mapToolCall(`mcp_${server}_persona_call`, {}), {
        toolName: 'mcp__persona__persona_call',
        toolInput: {},
      })
    }
    assert.equal(mapToolName('mcp_github_create_issue'), 'mcp_github_create_issue')
    assert.equal(mapToolName('mcp__github__create_issue'), 'mcp__github__create_issue')
    assert.equal(mapToolName('mcp_persona_other_notify_user'), 'mcp__persona__other_notify_user')

    const { items } = stepsToItems([
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-18T10:00:00Z',
        tool_calls: [
          { name: 'mcp_persona_0c671287_notify_user', args: { message: 'Reminder ready' } },
          {
            name: 'mcp_persona_55a1c59d_persona_call',
            args: { name: 'task_review', arguments: { todo_id: 'todo_1', verdict: 'accepted' } },
          },
        ],
      },
    ])
    assert.equal(items[0].tool_name, 'mcp__persona__notify_user')
    assert.deepEqual(items[0].tool_input, { message: 'Reminder ready' })
    assert.equal(items[1].tool_name, 'mcp__persona__task_review')
    assert.deepEqual(items[1].tool_input, { todo_id: 'todo_1', verdict: 'accepted' })
  })

  it('maps transcript steps into ordered Persona items with paired tool results', () => {
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-05T10:00:00Z',
        content: '<USER_REQUEST>\nCheck files\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-05T10:00:01Z',
        thinking: 'Listing files first',
        content: 'I will list the directory.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls -la', toolSummary: 'List files' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-05T10:00:02Z',
        content: 'Created At: 2026-11-05T10:00:02Z\nOutput:\ntotal 0\n',
      },
    ]

    const { items, toSeq, lastText } = stepsToItems(steps)
    assert.equal(toSeq, 3)
    assert.equal(lastText, 'I will list the directory.')
    assert.equal(items.length, 5)
    assert.equal(items[0].kind, 'text')
    assert.equal(items[0].role, 'user')
    assert.equal(items[0].text, 'Check files')
    assert.equal(items[1].kind, 'thinking')
    assert.equal(items[2].kind, 'text')
    assert.equal(items[3].kind, 'tool_use')
    assert.equal(items[3].tool_name, 'Bash')
    assert.equal(items[4].kind, 'tool_result')
    assert.equal(items[4].tool_use_id, items[3].tool_use_id)
    assert.equal(items[4].text.trim(), 'total 0')
  })

  it('maps modes between Persona and Antigravity ACP', () => {
    assert.equal(personaModeToAgy('plan'), 'plan')
    assert.equal(personaModeToAgy('acceptEdits'), 'accept-edits')
    assert.equal(personaModeToAgy('auto'), 'auto')
    assert.equal(agyModeToPersona('auto'), 'auto')
    assert.equal(personaModeToAgy('default'), 'default')
    assert.equal(agyModeToPersona('accept-edits'), 'acceptEdits')
    assert.equal(cleanGenericOutput('Created At: 2026\nOutput:\nhello'), 'hello')
  })

  it('reads transcript appends incrementally, handles partial lines, CHECKPOINT notices, and user ordinals', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-map-inc-'))
    try {
      const logs = join(dir, '.system_generated', 'logs')
      mkdirSync(logs, { recursive: true })
      const file = join(logs, 'transcript.jsonl')
      writeFileSync(file, JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'first' }) + '\n')
      const r1 = readTranscript(dir, false)
      assert.equal(r1.steps.length, 1)

      // Partial line without trailing newline, then completed on next append.
      const s1 = JSON.stringify({ step_index: 1, type: 'CHECKPOINT' })
      appendFileSync(file, s1.slice(0, 12))
      const rPartial = readTranscript(dir, false)
      assert.equal(rPartial.steps.length, 1)

      appendFileSync(file, s1.slice(12) + '\n' + JSON.stringify({ step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'second' }) + '\n')
      const r2 = readTranscript(dir, false)
      assert.equal(r2.steps.length, 3)

      const seenOrdinals = []
      const mapped = stepsToItems(r2.steps, {
        clientMsgKey: 'v1',
        clientMsgIdFor: (idx, text, ord) => {
          seenOrdinals.push([idx, text, ord])
          return `msg-${ord}`
        },
      })
      assert.deepEqual(seenOrdinals, [[0, 'first', 1], [2, 'second', 2]])
      assert.equal(mapped.items[0].client_msg_id, 'msg-1')
      assert.equal(mapped.items[1].kind, 'notice')
      assert.equal(mapped.items[1].text, '上下文已压缩')
      assert.equal(mapped.items[2].client_msg_id, 'msg-2')

      // WeakMap cache returns identical reference for same immutable steps + key.
      const mappedAgain = stepsToItems(r2.steps, {
        clientMsgKey: 'v1',
        clientMsgIdFor: () => 'should-not-run',
      })
      assert.equal(mappedAgain, mapped)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('emits wake notices for post-answer SYSTEM_MESSAGE wakeups without splitting mid-turn notifications', () => {
    const steps = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nCheck P0s\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'python3 scan.py', toolSummary: 'Run full 4,409-template scan' } }] },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv-1/task-2\nTask Description: scan' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '<SYSTEM_MESSAGE>\n[Message] sender=conv-1/task-0 content=Task id "conv-1/task-0" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>' },
      { step_index: 4, type: 'PLANNER_RESPONSE', content: 'Full P0 report with tables and details.' },
      { step_index: 5, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '<SYSTEM_MESSAGE>\n[Message] sender=conv-1/task-2 content=Task id "conv-1/task-2" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>' },
      { step_index: 6, type: 'PLANNER_RESPONSE', content: '（补充确认：后台扫描收尾，与上面一致。）' },
    ]
    const { items } = stepsToItems(steps)
    const wakes = items.filter((it) => it.wake)
    assert.equal(wakes.length, 1)
    assert.equal(wakes[0].kind, 'notice')
    assert.equal(wakes[0].seq, 6)
    assert.equal(wakes[0].text, '后台任务已完成 · Run full 4,409-template scan')
    assert.deepEqual(wakes[0].task, {
      kind: 'shell',
      status: 'completed',
      title: 'Run full 4,409-template scan',
      task_id: 'conv-1/task-2',
      exit_code: 0,
    })
    // Full report sits before the wake notice, follow-up sits after it.
    const reportIdx = items.findIndex((it) => it.text === 'Full P0 report with tables and details.')
    const wakeIdx = items.findIndex((it) => it.wake)
    const followIdx = items.findIndex((it) => it.text === '（补充确认：后台扫描收尾，与上面一致。）')
    assert.ok(reportIdx >= 0 && wakeIdx > reportIdx && followIdx > wakeIdx)
  })

  it('incrementally extends stepsToItems across appends and resets cleanly on rewind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-map-tail-'))
    try {
      const logs = join(dir, '.system_generated', 'logs')
      mkdirSync(logs, { recursive: true })
      const file = join(logs, 'transcript_full.jsonl')
      writeFileSync(file, [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-17T01:00:00Z', content: 'first' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-17T01:00:01Z', tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo hi', toolSummary: 'Echo hi' } }] }),
      ].join('\n') + '\n')

      let invocations = 0
      const r1 = readTranscript(dir, true)
      const m1 = stepsToItems(r1.steps, {
        clientMsgKey: 'v1',
        clientMsgIdFor: (_idx, _text, ord) => { invocations++; return `cid-${ord}` },
      })
      assert.equal(invocations, 1)
      assert.equal(m1.items.length, 2)

      // Append tool result + final reply + second user input: incremental mapping must only process new steps.
      appendFileSync(file, [
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-17T01:00:02Z', content: 'Tool is running as a background task with task id: conv/t1' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-17T01:00:03Z', content: 'done reply' }),
        JSON.stringify({ step_index: 4, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: '2026-12-17T01:00:04Z', content: '<SYSTEM_MESSAGE>\n[Message] sender=conv/t1 content=Task id "conv/t1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>' }),
        JSON.stringify({ step_index: 5, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-17T01:00:05Z', content: 'second' }),
      ].join('\n') + '\n')

      const r2 = readTranscript(dir, true)
      const m2 = stepsToItems(r2.steps, {
        clientMsgKey: 'v1',
        clientMsgIdFor: (_idx, _text, ord) => { invocations++; return `cid-${ord}` },
      })
      assert.equal(invocations, 2, 'incremental append only invoked clientMsgIdFor for the new user input')
      const fresh = stepsToItems(r2.steps, {
        skipCache: true,
        clientMsgIdFor: (_idx, _text, ord) => `cid-${ord}`,
      })
      assert.deepEqual(m2, fresh, 'incremental stepsToItems matches full fresh mapping identically')

      // Native rewind replacement line invalidates parent lineage and produces exact fresh output.
      appendFileSync(file, JSON.stringify({ step_index: 5, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-17T01:00:10Z', content: 'second-rewound' }) + '\n')
      const r3 = readTranscript(dir, true)
      const m3 = stepsToItems(r3.steps, {
        clientMsgKey: 'v1',
        clientMsgIdFor: (_idx, _text, ord) => `cid-${ord}`,
      })
      assert.equal(m3.items.at(-1).text, 'second-rewound')
      assert.equal(m3.items.at(-1).client_msg_id, 'cid-2')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('summarizes large uncached transcripts from the tail window with exact parity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-map-summary-'))
    try {
      const logs = join(dir, '.system_generated', 'logs')
      mkdirSync(logs, { recursive: true })
      const file = join(logs, 'transcript_full.jsonl')
      // Write > 320KB of earlier history so readTranscriptSummary takes the uncached tail path.
      const pad = 'x'.repeat(8000)
      const lines = []
      for (let i = 0; i < 45; i++) {
        lines.push(JSON.stringify({ step_index: i * 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `old prompt ${i}` }))
        lines.push(JSON.stringify({ step_index: i * 2 + 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: `old reply ${i} ${pad}` }))
      }
      lines.push(JSON.stringify({ step_index: 90, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'latest prompt' }))
      lines.push(JSON.stringify({ step_index: 91, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'neon-xhigh', content: 'latest final answer' }))
      writeFileSync(file, lines.join('\n') + '\n')

      const tailSummary = readTranscriptSummary(dir, true)
      assert.equal(tailSummary.toSeq, 92)
      assert.equal(tailSummary.lastText, 'latest final answer')
      assert.equal(tailSummary.lastModel, 'neon-xhigh')
      assert.equal(tailSummary.stepDone, true)
      assert.equal(tailSummary.turnError, undefined)

      // Exact parity with full readTranscript + stepsToItems.
      const full = stepsToItems(readTranscript(dir, true).steps)
      assert.equal(tailSummary.toSeq, full.toSeq)
      assert.equal(tailSummary.lastText, full.lastText)
      assert.equal(tailSummary.turnError, full.turnError)
      assert.deepEqual(summarizeSteps(readTranscript(dir, true).steps), tailSummary)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
