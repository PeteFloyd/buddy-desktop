/** One account generation owns a complete report. Installations and receipts settle in profile order. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-client-modules'
import { accountId, credits, download, manifest, type Artifact, type Login, type Release } from './gateway.ts'
import { Transactions } from './transactions.ts'
import type { Capability, ClientReceipt, PluginSyncSnapshot } from './types.ts'

function empty(epoch: number, sequence: number): PluginSyncSnapshot {
  return { epoch, sequence, generation: 0, operationId: '', phase: 'idle', error: '', credits: null, capabilities: [],
    pendingUpdates: [], restartRequired: false, restartReason: '', canEnterApp: true, dismissed: false, receipts: [], awaitingClient: null,
    progress: { stage: '', packageName: '', received: 0, total: 0, ready: 0, required: 0 } }
}
function detail(error: unknown) { return error instanceof Error ? error.message.slice(0, 500) : String(error) }

export class Coordinator {
  private readonly transactions: Transactions
  private readonly listeners = new Set<() => void>()
  private account: Login | undefined
  private snapshot = empty(0, 0)
  private receipt: ((value: ClientReceipt | null) => void) | undefined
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
    this.receipt?.(null)
    this.account = login
    this.operation = undefined
    this.creditRead = undefined
    this.publish(empty(this.snapshot.epoch + 1, this.snapshot.sequence))
  }
  async *watch(signal: AbortSignal) {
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
    } finally { this.listeners.delete(wake); signal.removeEventListener('abort', wake) }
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
    this.receipt?.(receipt)
    return true
  }
  private async confirm(login: Login, item: Artifact) {
    if (!item.hasClientUi) return ''
    login.revoked.throwIfAborted()
    if (this.paused || login !== this.account) return 'client-timeout'
    const graph = this.ctx.clientModules.graph()
    const entry = graph.entries.find(entry => entry.id === item.packageName)
    if (!entry) throw new Error('窗口模块未进入加载列表')
    const wait = Promise.withResolvers<ClientReceipt | null>()
    const timer = setTimeout(() => wait.resolve(null), this.receiptMs)
    this.receipt = wait.resolve
    this.change(login, { awaitingClient: { epoch: login.epoch, operationId: this.snapshot.operationId, packageName: item.packageName,
      graphRevision: graph.rev, entryRevision: entry.rev, failure: '' }, progress: { ...this.snapshot.progress, stage: 'client', packageName: item.packageName } })
    try {
      const receipt = await wait.promise
      if (!receipt) return 'client-timeout'
      this.change(login, { receipts: [...this.snapshot.receipts, receipt] })
      if (receipt.failure) throw new Error(`窗口加载失败：${receipt.failure}`)
      return ''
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
      catch (error) { this.change(login, { phase: 'error', error: detail(error), canEnterApp: true }) }
      return this.snapshot
    }).finally(() => { if (this.operation === operation) this.operation = undefined })
    this.tail = operation
    this.operation = operation
    return operation
  }
  private async sync(login: Login, command: 'check' | 'apply' | 'retry', shown: PluginSyncSnapshot) {
    const progress = empty(0, 0).progress
    this.change(login, { phase: 'checking', operationId: randomUUID(), progress: { ...progress, stage: 'manifest' }, error: '', receipts: [] })
    const admit = () => this.admit(login)
    const account = accountId(login)
    await this.mutate(() => this.transactions.recover(account, admit))
    const balance = (await this.refreshCredits()).credits
    if (!balance || login !== this.account) return
    const owner = `${login.origin}/${balance.principalKey}`
    const data = await manifest(login, balance.principalKey)
    login.revoked.throwIfAborted()
    const required = data.plugins.filter(p => p.installMode === 'required')
    const capabilities: Capability[] = data.unavailable.map(packageName => ({ packageName, version: '', status: 'unavailable', detail: '尚未发布' }))
    const pendingUpdates: PluginSyncSnapshot['pendingUpdates'] = []
    const targets: Release[] = []
    const confirm = (item: Artifact) => this.confirm(login, item)
    let initial = false
    let restartReason = ''
    const errors: string[] = []
    for (const p of required) {
      const cap: Capability = { packageName: p.packageName, version: p.version, status: 'unavailable', detail: '等待安装' }
      capabilities.push(cap)
      try {
        const { row, bundle, conflict } = await this.transactions.inspect(p.packageName, owner)
        if (conflict) { cap.status = 'conflict'; cap.detail = '已有其他来源的同名插件'; continue }
        if (!row || !bundle) { initial = true; targets.push(p); continue }
        if (!bundle.enabled) { cap.status = 'disabled'; cap.detail = '插件已停用'; continue }
        if (row.item.sha256 !== p.sha256) {
          pendingUpdates.push({ packageName: p.packageName, from: row.item.version, version: p.version, releaseNote: p.releaseNote })
          const apply = command === 'apply' || (command === 'retry' && shown.capabilities.some(c => c.packageName === p.packageName && c.status === 'failed'))
          if (apply && shown.generation === data.generation
            && shown.pendingUpdates.some(u => u.packageName === p.packageName && u.version === p.version)) {
            targets.push(p)
            continue
          }
          cap.version = row.item.version
        }
        const reason = await this.transactions.settle(row, confirm)
        restartReason ||= reason
        cap.status = reason ? 'restart-required' : 'applied'
        cap.detail = reason
      } catch (error) { cap.status = 'failed'; cap.detail = detail(error) }
    }
    progress.required = capabilities.length
    const report = () => {
      progress.ready = capabilities.filter(c => c.status === 'applied').length
      this.change(login, { capabilities: capabilities.map(c => ({ ...c })), pendingUpdates: [...pendingUpdates],
        progress: { ...progress }, restartRequired: Boolean(restartReason), restartReason })
    }
    this.change(login, { generation: data.generation, dismissed: shown.dismissed && data.generation === shown.generation })
    if (initial) this.change(login, { phase: 'initial-installing', canEnterApp: false })
    else if (targets.length) this.change(login, { phase: 'updating' })
    progress.total = targets.reduce((sum, item) => sum + item.byteSize, 0)
    progress.stage = 'download'
    report()
    const queue = [...targets].sort((a,b) => b.byteSize - a.byteSize)
    const capFor = (name: string) => {
      const cap = capabilities.find(c => c.packageName === name)
      if (!cap) throw new Error(`清单缺少 ${name} 的安装状态`)
      return cap
    }
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const cap = capFor(item.packageName)
        try {
          await download(this.transactions.path(item), item, login, (delta) => {
            progress.received += delta
            progress.packageName = cap.packageName
            this.change(login, { progress: { ...progress } })
          })
        } catch (error) { cap.status = 'failed'; cap.detail = detail(error) }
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
    for (const p of targets) {
      const cap = capFor(p.packageName)
      if (cap.status === 'failed') continue
      progress.stage = 'install'
      progress.packageName = p.packageName
      report()
      try {
        admit()
        const reason = await this.mutate(() => this.transactions.replace(account, owner, p.packageName, p, data.generation, admit, confirm))
        restartReason ||= reason
        cap.status = reason ? 'restart-required' : 'applied'
        cap.detail = reason
        const index = pendingUpdates.findIndex(u => u.packageName === p.packageName)
        if (index >= 0) pendingUpdates.splice(index, 1)
      } catch (error) { cap.status = 'failed'; cap.detail = detail(error) }
    }
    progress.stage = 'settled'
    progress.packageName = ''
    report()
    errors.push(...capabilities.filter(c => c.status === 'failed' || c.status === 'conflict').map(c => `${c.packageName}：${c.detail}`))
    await this.transactions.prune()
    const phase = pendingUpdates.length ? 'updates-available' : 'ready'
    this.change(login, { phase: errors.length ? 'error' : phase, error: errors.join('\n'), canEnterApp: true })
  }
}
