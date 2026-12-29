/**
 * The loopback callback page the system browser lands on after a company SSO
 * round trip. It is self-contained (no script, image, or stylesheet is fetched)
 * because the page is served before any Shanqiao surface exists, and it is
 * static per outcome so nothing from the callback query — code, state, or
 * proof — can be reflected back into the address bar or the page.
 *
 * The page never claims the sign-in finished: the `200` is written before the
 * Host exchange runs. On the authorization-code path it clears the query string,
 * tries to close its own tab, and leaves a manual `shanqiao://open` link for the
 * browsers that refuse a script-initiated close.
 */

/** Which callback outcome the page explains. */
export type SsoCallbackPageOutcome = 'received' | 'cancelled'

/** Response headers shared by both pages: no caching, no referrer, no framing. */
export const SSO_CALLBACK_PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
} as const

const LOGO = `<svg class="logo" viewBox="0 0 64 44" role="img" aria-label="山桥AI平台" width="64" height="44">
<path d="M6 40 26 8l8 13 6-9 14 28H6Z" fill="none" stroke="currentColor" stroke-width="3" stroke-linejoin="round"/>
<path d="M18 40c4-6 24-6 28 0" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
</svg>`

const STYLE = `<style>
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
  font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
  color: #1f2329; background: #f6f7f9; }
main { width: 100%; max-width: 420px; padding: 32px 28px; text-align: center;
  border: .5px solid rgba(31, 35, 41, .14); border-radius: 14px; background: #fff; }
.logo { color: #9b1c1c; }
h1 { margin: 18px 0 6px; font-size: 18px; font-weight: 600; }
.brand { margin: 0; color: #6b7280; font-size: 12px; }
p { margin: 16px 0 0; color: #4b5563; }
a.button { display: inline-block; margin-top: 20px; padding: 9px 18px; border-radius: 8px;
  color: #fff; background: #9b1c1c; text-decoration: none; font-weight: 500; }
.hint { display: none; }
@media (prefers-color-scheme: dark) {
  body { color: #e6e8eb; background: #17181a; }
  main { background: #1e1f21; border-color: rgba(230, 232, 235, .16); }
  .brand, p { color: #9ca3af; }
}
</style>`

const FOOTER = `${LOGO}<p class="brand">山桥AI平台</p>`

/** The dismissal branch: nothing was exchanged, so the page only confirms it. */
function cancelledPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>已取消单点登录 · 山桥AI平台</title>${STYLE}</head>
<body><main>${FOOTER}
<h1>已取消单点登录</h1>
<p>已取消单点登录，您现在可以关闭此页面并返回山桥AI平台。</p>
<a class="button" href="shanqiao://open">打开山桥AI平台</a>
</main></body></html>`
}

/**
 * The authorization-code branch. The redirect target is rewritten to the bare
 * callback path, the tab tries to close itself, and if the browser keeps it open
 * the fallback copy and the manual link become visible. The custom protocol is
 * only ever followed by a human click, never by this script.
 */
function receivedPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>正在返回山桥AI平台</title>${STYLE}</head>
<body><main>${FOOTER}
<h1>授权已收到</h1>
<p>授权已收到，正在返回山桥AI平台完成登录…</p>
<p class="hint" id="fallback">若页面未自动关闭，请返回山桥AI平台查看登录结果，您可以安全关闭此页面。</p>
<a class="button" id="open" href="shanqiao://open">打开山桥AI平台</a>
</main>
<script>
(function () {
  try { history.replaceState(null, '', '/callback') } catch (error) {}
  var fallback = document.getElementById('fallback')
  function reveal() { if (fallback) fallback.style.display = 'block' }
  try {
    window.close()
    window.open('', '_self')
    window.close()
  } catch (error) {}
  setTimeout(reveal, 400)
})()
</script>
</body></html>`
}

/**
 * Render the callback page for one outcome.
 * @param outcome - whether the provider returned an authorization code.
 * @returns a complete UTF-8 HTML document with no callback values in it.
 */
export function ssoCallbackPage(outcome: SsoCallbackPageOutcome): string {
  return outcome === 'received' ? receivedPage() : cancelledPage()
}
