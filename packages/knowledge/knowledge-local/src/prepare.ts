/**
 * Prepare the pinned local-knowledge npm package in an application-owned directory.
 * A readable, nonempty entry and matching package metadata are required before
 * promotion or offline reuse. This does not verify model readiness or inference.
 * Install scripts are disabled to avoid onnxruntime-node's GPU runtime download;
 * platform-specific optional dependencies remain enabled for CPU operation.
 *
 * @module @deepseek-ai/dsh-knowledge-local
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { access, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join, relative } from 'node:path'

/** Installing the whole dependency tree is a one-time, network-bound operation. */
export const PREPARE_TIMEOUT_MS = 30 * 60 * 1000

/** Progress states the first-use surface renders. */
export type PrepareState =
  | { readonly status: 'idle' }
  | { readonly status: 'ready' }
  | { readonly status: 'preparing'; readonly progress?: string }
  | { readonly status: 'failed'; readonly reason: 'network' | 'disk' | 'timeout' | 'interrupted' | 'verification' | 'spawn'; readonly message: string }

/** What the preparer needs from the desktop shell. */
export interface PrepareEnvironment {
  /** Node executable that runs the bundled package manager. */
  readonly node: string
  /** `pnpm.mjs` shipped with the application. */
  readonly pnpm: string
  /** Registry the download may use; empty asks the package manager default. */
  readonly registry: string
  /** Absolute staging and final tree directory. */
  readonly packageRoot: string
  /** Absolute entry path inside packageRoot. */
  readonly entry: string
  /** Explicit child environment; omitted means no inherited environment. */
  readonly env?: Record<string, string>
}

/** The one command that materializes the tree. */
export interface PrepareInvocation {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
}

/**
 * Build the package-manager invocation for one package specifier.
 * @param environment - bundled Node, pnpm, optional registry and target tree.
 * @param spec - pinned package specifier, such as `mcp-local-rag@0.23.3`.
 * @param staging - directory the tree is installed into before promotion.
 * @returns argv for the install run.
 */
export function prepareInvocation(environment: PrepareEnvironment, spec: string, staging: string): PrepareInvocation {
  return {
    command: environment.node,
    args: [
      environment.pnpm,
      'add',
      '--ignore-scripts',
      '--prod',
      '--reporter', 'ndjson',
      `--dir=${staging}`,
      ...(environment.registry === '' ? [] : [`--registry=${environment.registry}`]),
      spec,
    ],
    cwd: staging,
    env: {
      ...environment.env,
      // The dependency's own postinstall must not run (see above), and a
      // partial tree must never be reused.
      npm_config_ignore_scripts: 'true',
      CI: '1',
      // The desktop hands over its Electron binary as `node`; without this flag
      // it would try to interpret pnpm's entry as an application and fail.
      ELECTRON_RUN_AS_NODE: '1',
    },
  }
}

/**
 * Classify a failed install so the surface says what the employee can do.
 * @param state - process exit detail, or the reason no process ran.
 * @param output - pnpm NDJSON output tail; error codes determine classification.
 * @returns failure category and diagnostic tail.
 */
export function classifyFailure(state: { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null } | { kind: 'timeout' } | { kind: 'spawn'; message: string }, output: string): PrepareState {
  if (state.kind === 'spawn') return { status: 'failed', reason: 'spawn', message: state.message }
  if (state.kind === 'timeout') return { status: 'failed', reason: 'timeout', message: 'preparation timed out' }
  if (state.signal !== null) return { status: 'failed', reason: 'interrupted', message: `stopped by ${state.signal}` }
  let reason: 'disk' | 'network' | 'verification' = 'verification'
  for (const line of output.split('\n')) {
    let record: unknown
    try { record = JSON.parse(line) } catch { continue }
    if (typeof record !== 'object' || record === null) continue
    const detail = 'err' in record && typeof record.err === 'object' && record.err !== null ? record.err : record
    if (!('code' in detail) || typeof detail.code !== 'string') continue
    if (detail.code === 'ENOSPC' || detail.code === 'ERR_PNPM_ENOSPC') {
      reason = 'disk'
      break
    }
    if (/^(?:EAI_AGAIN|ETIMEDOUT|ENOTFOUND|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ERR_PNPM_(?:META_FETCH_FAIL|FETCH_.*))$/u.test(detail.code)) reason = 'network'
  }
  const tail = output.trim().split('\n').slice(-6).join('\n')
  return { status: 'failed', reason, message: tail === '' ? `exit ${String(state.code)}` : tail }
}

/**
 * Check installed package metadata and its readable, nonempty entry file.
 * @param entry - absolute mcp-local-rag dist/index.js path.
 * @returns false for missing, invalid, or unreadable files; does not run inference.
 */
export async function prepared(entry: string): Promise<boolean> {
  try {
    const info = await stat(entry)
    if (!info.isFile() || info.size === 0) return false
    await access(entry, constants.R_OK)
    const metadata: unknown = JSON.parse(await readFile(join(dirname(dirname(entry)), 'package.json'), 'utf8'))
    return typeof metadata === 'object' && metadata !== null
      && 'name' in metadata && metadata.name === 'mcp-local-rag'
      && 'version' in metadata && metadata.version === '0.23.3'
  } catch {
    return false
  }
}

/**
 * Prepare the install tree if it is not already usable. A concurrent caller
 * waits for the run already in progress instead of starting a second install.
 */
export class KnowledgePreparer {
  #running: Promise<PrepareState> | undefined
  #state: PrepareState = { status: 'idle' }

  /**
   * @param environment - bundled Node/pnpm and the target tree.
   * @param spawnProcess - process factory, replaced in tests.
   */
  constructor(
    private readonly environment: PrepareEnvironment,
    private readonly spawnProcess: typeof spawn = spawn,
  ) {}

  /** @returns the latest known state. */
  state(): PrepareState {
    return this.#state
  }

  /**
   * Caller-owned retries discard stale staging files. Completion waits for child
   * close, including timeout termination, before cleanup or another install.
   * @returns installation state; ready does not imply an initialized model cache.
   */
  prepare(): Promise<PrepareState> {
    this.#running ??= this.#run().finally(() => { this.#running = undefined })
    return this.#running
  }

  async #run(): Promise<PrepareState> {
    if (await prepared(this.environment.entry)) {
      this.#state = { status: 'ready' }
      return this.#state
    }
    this.#state = { status: 'preparing' }
    const staging = `${this.environment.packageRoot}.staging`
    try {
      // A previous run may have been interrupted after creating the staging tree.
      await rm(staging, { recursive: true, force: true })
      await mkdir(staging, { recursive: true })
      const outcome = await this.#install(staging)
      if (outcome.status !== 'ready') {
        await rm(staging, { recursive: true, force: true })
        this.#state = outcome
        return outcome
      }
      const stagedEntry = join(staging, relative(this.environment.packageRoot, this.environment.entry))
      if (!await prepared(stagedEntry)) {
        await rm(staging, { recursive: true, force: true })
        this.#state = { status: 'failed', reason: 'verification', message: 'installed package metadata or entry point is invalid' }
        return this.#state
      }
      // The existing tree failed validation; replace it only after staging verifies.
      await rm(this.environment.packageRoot, { recursive: true, force: true })
      await rename(staging, this.environment.packageRoot)
      this.#state = { status: 'ready' }
      return this.#state
    } catch (error) {
      let cleanupMessage = ''
      try { await rm(staging, { recursive: true, force: true }) } catch (cleanupError) {
        cleanupMessage = `; staging cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
      }
      this.#state = {
        status: 'failed',
        reason: (error as NodeJS.ErrnoException).code === 'ENOSPC' ? 'disk' : 'verification',
        message: (error instanceof Error ? error.message : String(error)) + cleanupMessage,
      }
      return this.#state
    }
  }

  #install(staging: string): Promise<PrepareState> {
    const invocation = prepareInvocation(this.environment, 'mcp-local-rag@0.23.3', staging)
    const { promise, resolve } = Promise.withResolvers<PrepareState>()
    let child: ChildProcess
    try {
      child = this.spawnProcess(invocation.command, invocation.args, {
        cwd: invocation.cwd,
        env: invocation.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve(classifyFailure({ kind: 'spawn', message: error instanceof Error ? error.message : String(error) }, ''))
      return promise
    }
    let output = ''
    let timedOut = false
    let spawnError: Error | undefined
    const timer = setTimeout(() => {
      timedOut = true
      // Installation is disposable; force termination even if SIGTERM is ignored.
      child.kill('SIGKILL')
    }, PREPARE_TIMEOUT_MS)
    timer.unref()
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { output = (output + chunk).slice(-8192) })
    child.stderr?.on('data', (chunk: string) => { output = (output + chunk).slice(-8192) })
    child.once('error', (error) => { spawnError = error })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve(timedOut ? classifyFailure({ kind: 'timeout' }, output)
        : spawnError !== undefined ? classifyFailure({ kind: 'spawn', message: spawnError.message }, output)
          : code === 0 && signal === null ? { status: 'ready' }
            : classifyFailure({ kind: 'exit', code, signal }, output))
    })
    return promise
  }
}
