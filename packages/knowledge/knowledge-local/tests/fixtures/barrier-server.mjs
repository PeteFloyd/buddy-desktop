/**
 * A minimal MCP server whose very first answer waits for a release file, so a
 * test can hold one account's mount while the account changes underneath it.
 *
 * It records every tool call it receives in `CALLS_DIR`, named after the
 * account root it was started for, so a test can prove one account's work never
 * reached another account's process.
 *
 * Environment: CALLS_DIR, BARRIER_DIR (both optional).
 */
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const callsDir = process.env.CALLS_DIR ?? ''
const barrierDir = process.env.BARRIER_DIR ?? ''
const baseDir = process.env.BASE_DIR ?? ''

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}

function toolResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false }
}

function record(name, args) {
  if (callsDir === '') return
  const line = JSON.stringify({ name, args, baseDir })
  const file = join(callsDir, `${baseDir.replace(/[^A-Za-z0-9]/gu, '_')}.log`)
  writeFileSync(file, `${line}\n`, { flag: 'a' })
}

/** Hold the first initialize until the release file appears. */
function gate() {
  if (barrierDir === '') return Promise.resolve()
  writeFileSync(join(barrierDir, 'reached'), '')
  return new Promise((resolve) => {
    const wait = () => {
      if (existsSync(join(barrierDir, 'release'))) resolve()
      else setTimeout(wait, 5)
    }
    wait()
  })
}

const tools = [
  { name: 'ingest_file', description: 'ingest', inputSchema: { type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'] } },
  { name: 'delete_file', description: 'delete', inputSchema: { type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'] } },
  { name: 'query_documents', description: 'query', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
]

let gated = false
function answer(message) {
  if (message.id === undefined) return
  switch (message.method) {
    case 'initialize':
      if (!gated) {
        gated = true
        void gate().then(() => {
          reply(message.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'barrier-fixture', version: '1.0.0' } })
        })
        return
      }
      reply(message.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'barrier-fixture', version: '1.0.0' } })
      return
    case 'tools/list':
      reply(message.id, { tools })
      return
    case 'tools/call': {
      const name = message.params?.name ?? ''
      const args = message.params?.arguments ?? {}
      record(name, args)
      // The pinned server refuses a delete while another write owns its lock.
      if (name === 'delete_file' && process.env.REFUSE_DELETE === '1') {
        reply(message.id, {
          content: [{ type: 'text', text: 'Another write operation is already running. Try again later.' }],
          isError: true,
        })
        return
      }
      reply(message.id, toolResult({ filePath: String(args.filePath ?? ''), chunkCount: 1 }))
      return
    }
    default:
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } })}\n`)
  }
}

let buffered = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffered += chunk
  let newline = buffered.indexOf('\n')
  while (newline >= 0) {
    const line = buffered.slice(0, newline).trim()
    buffered = buffered.slice(newline + 1)
    if (line !== '') answer(JSON.parse(line))
    newline = buffered.indexOf('\n')
  }
})
