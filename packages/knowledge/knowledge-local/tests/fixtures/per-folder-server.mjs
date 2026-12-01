/**
 * A stand-in for the pinned local-rag server, honest about the one thing the
 * per-Session mount must get right: which folder it answers from. Every
 * response names the base directory it was started with, so a test can prove a
 * Session only ever sees its own folder. `sync_start`/`sync_status` follow the
 * pinned server's contract: a job identifier, then a state to poll.
 *
 * Plain Node and newline-delimited JSON-RPC, so the fixture adds no dependency
 * to the package it proves. Environment: `BASE_DIR`.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const baseDir = process.env.BASE_DIR ?? ''
const indexed = new Set()
const jobs = new Map()
/**
 * A releaseable barrier for the FIRST `sync_status` answer. When the test sets
 * `SYNC_BARRIER_DIR`, the server signals `reached` and then waits for `release`
 * to appear, so the "mounted but not yet reconciled" window is observable
 * without sleeping. Read from the environment because the first sync runs
 * before any tool the test could call.
 */
const barrierDir = process.env.SYNC_BARRIER_DIR ?? ''
let barrierUsed = false
let jobsStarted = 0

/** The folder's Markdown files, as the server scans them. */
function files() {
  if (baseDir === '' || !existsSync(baseDir)) return []
  return readdirSync(baseDir).filter(name => name.endsWith('.md')).map(name => join(baseDir, name))
}

const tools = [
  {
    name: 'query_documents',
    description: 'Search the folder this server was started for.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  { name: 'sync_start', description: 'Reconcile the index with the folder on disk.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'sync_status',
    description: 'Report a sync job.',
    inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
  },
]

/**
 * One tool's result, shaped exactly as the pinned server reports it: a JSON
 * document in a text block, never `structuredContent`. A caller that reads
 * only `structuredContent` therefore fails here, as it would in production.
 */
function text(value) {
  // The real server appends configuration/model warnings as extra text blocks
  // after the JSON document; a caller must read the first one, not concatenate.
  return {
    content: [
      { type: 'text', text: JSON.stringify(value, null, 2) },
      { type: 'text', text: 'Warning: fixture warning block after the payload' },
    ],
    isError: false,
  }
}

function call(name, args) {
  if (name === 'query_documents') {
    const query = args.query ?? ''
    // Reads the current disk state, like a fresh index would after a sync.
    const hits = [...indexed]
      .filter((file) => { try { return readFileSync(file, 'utf8').includes(query) } catch { return false } })
      .map(file => ({ filePath: file, chunkIndex: 0, text: readFileSync(file, 'utf8') }))
    return text(hits)
  }
  if (name === 'sync_start') {
    const jobId = `job-${++jobsStarted}`
    jobs.set(jobId, { jobId, state: 'running', total: null, completed: 0, warnings: [], error: null })
    // Reconcile asynchronously and report the job settled, as the real server does.
    setTimeout(() => {
      for (const file of files()) indexed.add(file)
      jobs.set(jobId, { jobId, state: 'succeeded', total: indexed.size, completed: indexed.size, warnings: [], error: null })
    }, 20)
    return text({ jobId })
  }
  if (barrierDir !== '' && !barrierUsed) {
    barrierUsed = true
    writeFileSync(join(barrierDir, 'reached'), '')
    // Answer only once the test releases the barrier.
    return new Promise((resolve) => {
      const wait = () => {
        if (existsSync(join(barrierDir, 'release'))) {
          resolve(text(jobs.get(args.jobId ?? '') ?? { state: 'failed' }))
          return
        }
        setTimeout(wait, 10)
      }
      wait()
    })
  }
  const job = jobs.get(args.jobId ?? '')
  if (job === undefined) return { content: [{ type: 'text', text: `Unknown sync job: ${args.jobId}. Only the current or latest job is kept` }], isError: true }
  return text(job)
}

/** Answer one JSON-RPC request; a notification gets no reply. */
function answer(message) {
  if (message.id === undefined) return
  const reply = (result) => { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`) }
  switch (message.method) {
    case 'initialize':
      reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'local-knowledge-fixture', version: '1.0.0' } })
      return
    case 'tools/list':
      reply({ tools })
      return
    case 'tools/call': {
      const params = message.params
      // A held answer is a promise; replies keep their request order anyway
      // because each carries its own id.
      void Promise.resolve(call(params?.name ?? '', params?.arguments ?? {}))
        .then((result) => { reply({ ...result, isError: false }) })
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
