#!/usr/bin/env node
// Doubao Work CLI (`doubao acp serve`) companion runtime for Persona.
// Connects to ~/.persona/runtime.sock and drives official `@bytedance-dev/doubao-cli` via ACP v1 stdio.

import { parseArgs } from 'node:util'
import { createDoubaoRuntime } from './lib/runtime.js'

const { values } = parseArgs({
  options: {
    socket: { type: 'string' },
    'doubao-bin': { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    'permission-mode': { type: 'string' },
    launcher: { type: 'string' },
    'display-name': { type: 'string' },
    assistant: { type: 'boolean' },
    'parent-stdin': { type: 'boolean' },
  },
  strict: false,
})

const log = (msg) => process.stderr.write(`persona-doubao: ${msg}\n`)

const runtime = createDoubaoRuntime({
  socketPath: values.socket || undefined,
  bin: values['doubao-bin'] || undefined,
  model: values.model || undefined,
  effort: values.effort || undefined,
  permissionMode: values['permission-mode'] || undefined,
  launcher: values.launcher || undefined,
  displayName: values['display-name'] || undefined,
  assistant: values.assistant === true,
  log,
})

await runtime.start()
const alive = setInterval(() => {}, 1 << 30)
log(`started Doubao CLI runtime for Persona (bin: ${values['doubao-bin'] || process.env.DOUBAO_BIN || 'doubao'})`)

let stopping = false
function stopCompanion() {
  if (stopping) return
  stopping = true
  clearInterval(alive)
  void runtime.stop().finally(() => process.exit(0))
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, stopCompanion)
}

if (values['parent-stdin'] && !process.stdin.isTTY) {
  process.stdin.on('end', stopCompanion)
  process.stdin.on('error', stopCompanion)
  process.stdin.resume()
}
