/** Wait for a visible product login/workspace surface through the installed app's CDP. */
import { writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const [port, output, expectedLanguage] = process.argv.slice(2)
if (!/^\d{4,5}$/.test(port ?? '') || !output) throw new Error('Expected CDP port and evidence path')
const deadline = Date.now() + 90_000
let observed = []

async function inspect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP evaluation timed out')), 2_000)
      const fail = error => { clearTimeout(timer); reject(error) }
      socket.addEventListener('error', () => fail(new Error('CDP socket failed')), { once: true })
      socket.addEventListener('open', () => socket.send(JSON.stringify({
        id: 1, method: 'Runtime.evaluate', params: {
          returnByValue: true,
          expression: `JSON.stringify({
            url: location.origin + location.pathname,
            title: document.title,
            language: document.documentElement.lang,
            surface: ['#sso-login-button', '#login-button', '[data-signed-out="false"]'].find(selector => {
              const element = document.querySelector(selector);
              return element && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
            }) ?? null
          })`,
        },
      })), { once: true })
      socket.addEventListener('message', event => {
        const message = JSON.parse(event.data)
        if (message.id !== 1) return
        clearTimeout(timer)
        if (message.error || message.result?.exceptionDetails) reject(new Error('CDP evaluation rejected'))
        else resolve(JSON.parse(message.result.result.value))
      })
      socket.addEventListener('close', () => fail(new Error('CDP socket closed')), { once: true })
    })
  } finally { socket.close() }
}

while (Date.now() < deadline) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) })
    if (!response.ok) throw new Error(`CDP HTTP ${response.status}`)
    const targets = await response.json()
    observed = []
    for (const target of targets) {
      if (target.type !== 'page' || !target.webSocketDebuggerUrl || /^(about:|chrome-error:)/.test(target.url)) continue
      const view = await inspect(target)
      observed.push(view)
      if (view.surface && (!expectedLanguage || view.language === expectedLanguage)) {
        await writeFile(output, JSON.stringify({ ready: true, surface: view.surface, expectedLanguage, pages: observed }, null, 2))
        process.exit(0)
      }
    }
  } catch {
    // CDP may not yet listen while the installed Electron process initializes.
  }
  await delay(250)
}
await writeFile(output, JSON.stringify({ ready: false, expectedLanguage, pages: observed }, null, 2))
throw new Error('Installed desktop never exposed a visible login or signed-in workspace')
