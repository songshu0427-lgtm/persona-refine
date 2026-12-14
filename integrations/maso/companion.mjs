#!/usr/bin/env node
// MASO Cowork loopback HTTP/SSE companion runtime for Persona.
// Connects directly to local MASO Cowork (127.0.0.1:19009 Mac / 127.0.0.1:9009 Linux)
// and exposes it to ~/.persona/runtime.sock without modifying MASO Cowork.

import { parseArgs } from 'node:util'
import { createMasoRuntime } from './lib/runtime.js'

const { values } = parseArgs({
  options: {
    socket: { type: 'string' },
    'base-url': { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    'permission-mode': { type: 'string' },
    launcher: { type: 'string' },
    'display-name': { type: 'string' },
    'no-existing': { type: 'boolean' },
    'inject-memory': { type: 'boolean' },
    assistant: { type: 'boolean' },
    'parent-stdin': { type: 'boolean' },
  },
  strict: false,
})

const log = (msg) => process.stderr.write(`persona-maso: ${msg}\n`)

const runtime = createMasoRuntime({
  socketPath: values.socket || undefined,
  baseUrl: values['base-url'] || undefined,
  model: values.model || undefined,
  effort: values.effort || undefined,
  permissionMode: values['permission-mode'] || undefined,
  launcher: values.launcher || undefined,
  displayName: values['display-name'] || undefined,
  includeExisting: values['no-existing'] !== true,
  injectMemory: values['inject-memory'] === true,
  assistant: values.assistant === true,
  log,
})

await runtime.start()
const alive = setInterval(() => {}, 1 << 30)
log(`started MASO runtime for Persona (probe: ${values['base-url'] || '127.0.0.1:19009 -> 9009'})`)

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
