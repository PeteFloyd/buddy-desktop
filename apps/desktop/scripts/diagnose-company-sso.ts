/** Local-only company sign-in diagnostic; does not create a Shanqiao account or start a Host. */
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'
import { createCompanySsoClient, type CompanySsoApproval } from '../src/company-sso-client.ts'
import { CompanySsoLog, companySsoCause } from '../src/company-sso-log.ts'

/**
 * Run the diagnostic with an owned loopback listener; importing the module does not run it.
 * @param args - CLI options excluding the executable and script path.
 * @param bindCallback - Main-owned loopback binder; defaults to the registered port 3000.
 * @returns Process exit code without credential-bearing diagnostics.
 */
export async function diagnoseCompanySso(
  args = process.argv.slice(2),
  bindCallback: (server: Server) => Promise<void> = server => new Promise<void>((resolveReady, reject) => {
    server.once('error', reject)
    server.listen(3000, '127.0.0.1', () => { server.removeListener('error', reject); resolveReady() })
  }),
): Promise<number> {
  let options: ReturnType<typeof parseArgs>
  try { options = parseArgs({ args, options: { config: { type: 'string' }, logs: { type: 'string' }, help: { type: 'boolean' } } }) }
  catch (_invalidArgs) { console.error('参数无效。使用 --help 查看，不接受命令行明文密钥。'); return 2 }
  if (options.values.help) {
    console.log('node apps/desktop/scripts/diagnose-company-sso.ts [--config <私有env文件>] [--logs <日志目录>]')
    console.log('SSO_CLIENT_SECRET 仅从私有文件或本进程环境读取；默认回调 127.0.0.1:3000/callback。')
    return 0
  }
  const directory = typeof options.values.logs === 'string' ? resolve(options.values.logs)
    : process.platform === 'win32' ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), '山桥AI平台', 'logs')
      : join(homedir(), '.shanqiao', 'logs')
  const log = new CompanySsoLog(directory)
  const bindingTrace = randomBytes(18).toString('base64url')
  console.log(`SSO日志：${log.path}`)
  let config: NodeJS.ProcessEnv = process.env
  if (typeof options.values.config === 'string') {
    try { config = parseEnv(await readFile(resolve(options.values.config), 'utf8')) }
    catch (_configUnavailable) {
      log.write({ traceId: bindingTrace, stage: 'start', status: 'started' })
      log.write({ traceId: bindingTrace, stage: 'attempt', status: 'failed', errorCode: 'not_configured' })
      await log.close()
      console.error('无法读取私有认证配置。'); return 2
    }
  }
  const client = createCompanySsoClient({ clientSecret: config.SSO_CLIENT_SECRET ?? '', clientId: config.SSO_CLIENT_ID ?? 'sqxtbgxt' }, { record: (event) => { log.write(event) } })
  const controller = new AbortController()
  const stop = () => { client.cancel(); controller.abort() }
  process.once('SIGINT', stop); process.once('SIGTERM', stop)
  const outcome = Promise.withResolvers<boolean>()
  let activeId: string | undefined
  let completing = false
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'GET' || url.pathname !== '/callback') { res.writeHead(404).end('not found'); return }
    if (activeId === undefined || completing) { res.writeHead(409).end('not ready'); return }
    completing = true
    void client.complete(activeId, url.searchParams.toString(), controller.signal).then((result) => {
      res.writeHead(result.ok ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end(result.ok ? '公司认证完成；本诊断未创建山桥账号。' : '认证未完成，请查看本机sso.log。')
      if (result.ok) {
        const approval: CompanySsoApproval = result
        console.log(JSON.stringify({ companyAuthentication: true, accountSession: 'not_attempted', loginnamePresent: approval.identity.loginname !== '', accessTokenPresent: approval.credential.accessToken !== '', ...approval.credentialShape }))
      } else console.log(JSON.stringify({ companyAuthentication: false, errorCode: result.reason, accountSession: 'not_attempted' }))
      if (!result.ok && result.reason === 'callback_invalid') { completing = false; return }
      outcome.resolve(result.ok)
    }, () => { res.writeHead(500).end('authentication failed'); outcome.resolve(false) })
  })
  const timedOut = setTimeout(() => { stop(); outcome.resolve(false) }, 600000)
  controller.signal.addEventListener('abort', () => outcome.resolve(false), { once: true })
  try {
    try { await bindCallback(server) }
    catch (error) {
      const causeCode = companySsoCause(error)
      log.write({ traceId: bindingTrace, stage: 'start', status: 'started' })
      log.write({ traceId: bindingTrace, stage: 'attempt', status: 'failed', errorCode: 'SSO_CALLBACK_UNAVAILABLE', ...(causeCode === undefined ? {} : { causeCode }) })
      console.error('本机回调端口3000不可用。'); return 2
    }
    const started = await client.start(controller.signal)
    if (!started.ok) { console.log(JSON.stringify({ companyAuthentication: false, errorCode: started.reason, accountSession: 'not_attempted' })); return 1 }
    activeId = started.attempt.attemptId
    log.write({ traceId: activeId, stage: 'browser_open', status: 'not_attempted' })
    console.log('请在本机浏览器打开此次授权链接（链接只用于当前认证，不写入日志）：')
    console.log(started.attempt.authorizeUrl)
    return await outcome.promise ? 0 : 1
  } finally {
    clearTimeout(timedOut); client.cancel()
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop)
    await new Promise<void>((resolveClosed) => { server.close(() => resolveClosed()); server.closeAllConnections() })
    const saved = await log.flush(); await log.close()
    if (!saved) console.error('SSO日志未能写入；请检查目录权限和磁盘。')
  }
}
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void diagnoseCompanySso().then((code) => { process.exitCode = code }, () => { console.error('本机认证诊断未完成。'); process.exitCode = 1 })
}
