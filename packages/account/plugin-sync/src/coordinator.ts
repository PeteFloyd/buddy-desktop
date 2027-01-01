/** One account generation owns a complete report. Installations and receipts settle in profile order. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-client-modules'
import { accountId, credits, download, manifest, type Artifact, type Login, type Release } from './gateway.ts'
import { Restored, Transactions } from './transactions.ts'
import type { Capability, ClientReceipt, PluginSyncSnapshot } from './types.ts'

function empty(epoch: number, sequence: number): PluginSyncSnapshot {
  return { epoch, sequence, userId: '', generation: 0, operationId: '', phase: 'idle', cancelled: false, updated: 0, error: '', credits: null, capabilities: [],
    pendingUpdates: [], restartRequired: false, restartReason: '', canEnterApp: true, dismissed: false, receipts: [], awaitingClient: null,
    progress: { stage: '', packageName: '', received: 0, total: 0, ready: 0, required: 0 } }
}
function detail(error: unknown) { return error instanceof Error ? error.message.slice(0, 500) : String(error) }

export class Coordinator {
  private readonly transactions: Transactions
  private readonly listeners = new Set<() => void>()
  private account: Login | undefined
  private snapshot = empty(0, 0)
  private readonly windows = new Map<string, AbortSignal>()
  private receipt: ((value: ClientReceipt | null) => boolean) | undefined
  private operation: Promise<PluginSyncSnapshot> | undefined
  private command = ''
  private readonly waiting = new WeakSet<Agent>()
  private mutation: Promise<unknown> | undefined
  private tail: Promise<unknown> = Promise.resolve()
  private creditRead: Promise<PluginSyncSnapshot> | undefined
  private paused = false
  constructor(private readonly ctx: Context, private readonly receiptMs: number) {
    this.transactions = new Transactions(ctx)
    // Do not let a new step collect a partial tool roster while packages are being replaced.
    ctx.on('agent/before-tool-capture', async ({ agent, signal }) => {
      this.waiting.add(agent)
      try {
        while (this.mutation) await this.mutation
        signal.throwIfAborted()
        return undefined
      } finally { this.waiting.delete(agent) }
    }, { prepend: true })
  }
  read() { return this.snapshot }
  login() { return this.account }
  private publish(patch: Partial<PluginSyncSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch, sequence: this.snapshot.sequence + 1 }
    for (const wake of this.listeners) wake()
  }
  private change(login: Login, patch: Partial<PluginSyncSnapshot>) {
    if (login === this.account && !login.revoked.aborted) this.publish(patch)
  }
  switch(login?: Login) {
    this.account = login
    this.receipt?.(null)
    this.operation = undefined
    this.creditRead = undefined
    this.publish({ ...empty(this.snapshot.epoch + 1, this.snapshot.sequence), userId: login?.userId ?? '' })
  }
  async *watch(signal: AbortSignal, windowId?: string) {
    if (windowId) this.windows.set(windowId, signal)
    let next = Promise.withResolvers<void>()
    const wake = () => next.resolve()
    this.listeners.add(wake)
    signal.addEventListener('abort', wake)
    try {
      while (!signal.aborted) {
        next = Promise.withResolvers<void>()
        yield this.snapshot
        if (!signal.aborted) await next.promise
      }
    } finally {
      if (windowId && this.windows.get(windowId) === signal) {
        this.windows.delete(windowId)
        this.receipt?.(null)
      }
      this.listeners.delete(wake)
      signal.removeEventListener('abort', wake)
    }
  }
  cancel(operationId: string) {
    if (operationId === this.snapshot.operationId && this.snapshot.phase === 'updating') this.publish({ cancelled: true })
    return this.snapshot
  }
  dismiss() { this.publish({ dismissed: true }); return this.snapshot }
  refreshCredits() {
    const login = this.account
    if (!login || this.paused) return Promise.resolve(this.snapshot)
    if (this.creditRead) return this.creditRead
    const read = credits(login).then((value) => {
      this.change(login, { credits: value })
      return this.snapshot
    }).finally(() => { if (this.creditRead === read) this.creditRead = undefined })
    this.creditRead = read
    return read
  }
  acknowledge(receipt: ClientReceipt) {
    const request = this.snapshot.awaitingClient
    if (!request || receipt.epoch !== request.epoch || request.operationId !== receipt.operationId
      || request.packageName !== receipt.packageName
      || request.graphRevision !== receipt.graphRevision || request.entryRevision !== receipt.entryRevision
      || this.ctx.clientModules.graph().rev !== request.graphRevision) return false
    return this.receipt?.(receipt) ?? false
  }
  private async confirm(login: Login, item: Artifact) {
    if (!item.hasClientUi) return ''
    login.revoked.throwIfAborted()
    if (this.paused || login !== this.account) return 'client-timeout'
    const graph = this.ctx.clientModules.graph()
    const entry = graph.entries.find(entry => entry.id === item.packageName)
    if (!entry) throw new Error('窗口模块未进入加载列表')
    const wait = Promise.withResolvers<string>()
    const timer = setTimeout(() => wait.resolve('client-timeout'), this.receiptMs)
    const seen = new Set<string>()
    this.receipt = (value) => {
      if (!value && (this.paused || this.account !== login || login.revoked.aborted)) { wait.resolve('client-timeout'); return false }
      if (value) {
        if (!this.windows.has(value.windowId) || seen.has(value.windowId)) return false
        seen.add(value.windowId)
        this.change(login, { receipts: [...this.snapshot.receipts, value] })
        if (value.failure) wait.reject(new Error(`窗口加载失败：${value.failure}`))
      }
      if (seen.size && [...this.windows.keys()].every(id => seen.has(id))) wait.resolve('')
      return true
    }
    this.change(login, { awaitingClient: { windowId: '', epoch: login.epoch, operationId: this.snapshot.operationId, packageName: item.packageName,
      graphRevision: graph.rev, entryRevision: entry.rev, failure: '' }, progress: { ...this.snapshot.progress, stage: 'client', packageName: item.packageName } })
    try {
      return await wait.promise
    } finally {
      clearTimeout(timer)
      this.receipt = undefined
      this.change(login, { awaitingClient: null })
    }
  }
  private async mutate<T>(work: () => Promise<T>) {
    const task = work()
    this.mutation = task.then(() => undefined, () => undefined)
    try { return await task }
    finally { this.mutation = undefined }
  }
  private admit(login: Login) {
    login.revoked.throwIfAborted()
    if (login !== this.account || this.paused) throw new Error('插件更新已暂停')
    const agents = this.ctx.agents.list()
    if (agents.some(agent => !this.waiting.has(agent) && (agent.status === 'running' || agent.inbox.nextStep.length || agent.inbox.nextTurn.length))
      || [undefined, ...agents].some(agent => this.ctx.jobs.list(agent?.id).some(job => job.status === 'running' || job.status === 'stopping'))) {
      throw new Error('会话或后台任务正在运行，请在结束后重试')
    }
  }
  async pauseAndDrain() {
    this.paused = true
    this.receipt?.(null)
    await Promise.allSettled([this.tail, this.creditRead])
  }
  resume() { this.paused = false }
  run(command: 'check' | 'apply' | 'retry' = 'check') {
    const login = this.account
    if (!login || this.paused) return Promise.resolve(this.snapshot)
    if (this.operation && (command === 'check' || command === this.command)) return this.operation
    this.command = command
    const shown = this.snapshot
    const operation = this.tail.then(async () => {
      if (this.account !== login || this.paused) return this.snapshot
      try { await this.sync(login, command, shown) }
      catch (error) { this.change(login, { phase: 'error', error: detail(error) }) }
      return this.snapshot
    }).finally(() => { if (this.operation === operation) this.operation = undefined })
    this.tail = operation
    this.operation = operation
    return operation
  }
  private async sync(login: Login, command: 'check' | 'apply' | 'retry', shown: PluginSyncSnapshot) {
    const progress = empty(0, 0).progress
    this.change(login, { phase: 'checking', updated: 0, cancelled: false, operationId: randomUUID(), progress: { ...progress, stage: 'manifest' }, error: '', receipts: [] })
    const admit = () => this.admit(login)
    const account = accountId(login)
    await this.mutate(() => this.transactions.recover(account, admit))
    await this.mutate(() => this.transactions.cleanupLegacy(admit))
    const balance = (await this.refreshCredits()).credits
    if (!balance || login !== this.account) return
    const owner = `${login.origin}/${balance.principalKey}`
    const data = await manifest(login, balance.principalKey)
    login.revoked.throwIfAborted()
    let restartReason = await this.mutate(() => this.transactions.reclaimOtherOwner(owner, data.plugins, data.generation, admit))
    const capabilities: Capability[] = data.unavailable.map(({ packageName, required }) => ({ packageName, required,
      displayName: required ? '必装插件' : '可选插件', hasClientUi: false, version: '', status: 'unavailable', detail: '尚未发布' }))
    const pendingUpdates: PluginSyncSnapshot['pendingUpdates'] = []
    const missing: Release[] = []
    const upgrades: Release[] = []
    let updated = 0
    const errors: string[] = []
    const capFor = (name: string) => {
      const cap = capabilities.find(c => c.packageName === name)
      if (!cap) throw new Error('清单缺少安装状态')
      return cap
    }
    const report = () => {
      const required = capabilities.filter(c => c.required)
      progress.required = required.length
      progress.ready = required.filter(c => c.status === 'applied').length
      this.change(login, { capabilities: capabilities.map(c => ({ ...c })), pendingUpdates: [...pendingUpdates], updated,
        progress: { ...progress }, restartRequired: Boolean(restartReason), restartReason })
    }
    const stage = (cap: Capability, status: 'download' | 'verify' | 'install' | 'client') => {
      cap.status = status
      progress.stage = status
      progress.packageName = cap.packageName
      report()
    }
    const confirm = async (item: Artifact) => {
      if (item.hasClientUi) stage(capFor(item.packageName), 'client')
      const result = await this.confirm(login, item)
      if (missing.some(p => p.packageName === item.packageName)) {
        settled(capFor(item.packageName), result)
        report()
      }
      return result
    }
    const settled = (cap: Capability, reason: string) => {
      restartReason ||= reason
      cap.status = reason ? 'restart-required' : 'applied'
      cap.detail = reason
    }
    const failed = (cap: Capability, error: unknown) => {
      cap.status = 'failed'
      cap.detail = detail(error)
      if (/EBUSY|EPERM|file-lock/i.test(cap.detail)) restartReason ||= 'file-lock'
      if (error instanceof Restored) cap.restoredVersion = error.version
    }
    this.change(login, { generation: data.generation, dismissed: command === 'check' && shown.dismissed && data.generation === shown.generation })
    for (const p of data.plugins) {
      const { displayName, packageName, hasClientUi, version } = p
      const required = p.installMode === 'required'
      const cap: Capability = { packageName, displayName, hasClientUi, version, required, status: 'waiting', detail: '' }
      try {
        const { row, bundle, conflict } = await this.transactions.inspect(packageName, owner)
        if (!required && !row) continue
        capabilities.push(cap)
        if (conflict) { cap.status = 'conflict'; cap.detail = '已有其他来源的同名插件'; continue }
        if (!row || !bundle) {
          if (required) missing.push(p)
          else { cap.status = 'unavailable'; cap.detail = '可选插件未安装' }
          continue
        }
        if (!bundle.enabled) { cap.status = 'disabled'; cap.detail = '插件已停用'; continue }
        if (row.item.sha256 !== p.sha256) {
          pendingUpdates.push({ packageName, displayName, hasClientUi, from: row.item.version, version, releaseNote: p.releaseNote })
          const apply = command === 'apply' || (command === 'retry' && shown.capabilities.some(c => c.packageName === packageName && c.status === 'failed'))
          if (apply && shown.generation === data.generation
            && shown.pendingUpdates.some(u => u.packageName === packageName && u.version === version)) {
            upgrades.push(p)
            continue
          }
          cap.version = row.item.version
        }
        settled(cap, await this.transactions.settle(row, confirm))
      } catch (error) {
        if (!capabilities.includes(cap)) capabilities.push(cap)
        failed(cap, error)
      }
    }
    // An accepted replacement still has its installed version throughout download.
    const replacing = new Set(upgrades.map(item => item.packageName))
    const needsSetup = () => capabilities.some(c => c.required && !replacing.has(c.packageName) && c.status !== 'applied')
    const initial = needsSetup()
    const targets = [...missing, ...upgrades]
    progress.total = targets.reduce((sum, item) => sum + item.byteSize, 0)
    progress.stage = 'download'
    report()
    if (initial) this.change(login, { phase: 'initial-installing', canEnterApp: false })
    else if (upgrades.length) this.change(login, { phase: 'updating' })
    const queue = [...targets].sort((a,b) => b.byteSize - a.byteSize)
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const cap = capFor(item.packageName)
        if (this.snapshot.cancelled) break
        try {
          await download(this.transactions.path(item), item, login, (delta) => {
            progress.received += delta
            stage(cap, 'download')
          }, () => stage(cap, 'verify'))
          cap.status = 'waiting'
        } catch (error) { failed(cap, error) }
      }
    }))
    for (const name of data.revoked) {
      const { row, conflict } = await this.transactions.inspect(name, owner)
      if (!row || conflict) continue
      if (!initial) this.change(login, { phase: 'updating' })
      try {
        admit()
        const reason = await this.mutate(() => this.transactions.replace(account, owner, name, null, data.generation, admit, confirm))
        restartReason ||= reason
      } catch (error) { errors.push(detail(error)) }
    }
    if (missing.length && missing.every(item => capFor(item.packageName).status !== 'failed')) {
      for (const item of missing) stage(capFor(item.packageName), 'install')
      try {
        admit()
        const rows = await this.mutate(() => this.transactions.installMissing(account, owner, missing, data.generation, admit, confirm))
        for (const row of rows) settled(capFor(row.item.packageName), row.restart)
      } catch (error) {
        for (const item of missing) failed(capFor(item.packageName), error)
      }
    }
    const blocked = needsSetup()
    if (upgrades.length && !blocked) this.change(login, { phase: 'updating', canEnterApp: true })
    for (const p of upgrades) {
      if (blocked || this.snapshot.cancelled) break
      const cap = capFor(p.packageName)
      if (cap.status === 'failed') continue
      stage(cap, 'install')
      try {
        admit()
        const reason = await this.mutate(() => this.transactions.replace(account, owner, p.packageName, p, data.generation, admit, confirm))
        settled(cap, reason)
        if (!reason) updated++
        pendingUpdates.splice(pendingUpdates.findIndex(u => u.packageName === p.packageName), 1)
      } catch (error) { failed(cap, error) }
    }
    progress.stage = 'settled'
    progress.packageName = ''
    report()
    errors.push(...capabilities.filter(c => c.required && ['failed', 'conflict', 'unavailable', 'disabled', 'restart-required'].includes(c.status)).map(c => `${c.displayName}：${c.detail}`))
    await this.transactions.prune()
    const phase = pendingUpdates.length ? 'updates-available' : 'ready'
    this.change(login, { phase: errors.length ? 'error' : phase, error: errors.join('\n'), canEnterApp: !blocked })
  }
}
