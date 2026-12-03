/**
 * The callback page is the browser's only lasting evidence of a Shanqiao sign-in.
 * It must explain the outcome without ever echoing the callback query, must clear
 * that query, and must never claim a finished sign-in or auto-launch the app.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { SSO_CALLBACK_PAGE_HEADERS, ssoCallbackPage } from '../src/sso-callback-page.ts'

const source = readFileSync(join(import.meta.dirname, '../src/sso-callback-page.ts'), 'utf8')

describe('SSO callback page', () => {
  it('serves both outcomes as uncached UTF-8 HTML with no referrer or framing', () => {
    expect(SSO_CALLBACK_PAGE_HEADERS['content-type']).toBe('text/html; charset=utf-8')
    expect(SSO_CALLBACK_PAGE_HEADERS['cache-control']).toBe('no-store')
    expect(SSO_CALLBACK_PAGE_HEADERS['referrer-policy']).toBe('no-referrer')
    expect(SSO_CALLBACK_PAGE_HEADERS['x-content-type-options']).toBe('nosniff')
    for (const outcome of ['received', 'cancelled'] as const) {
      const page = ssoCallbackPage(outcome)
      expect(page.startsWith('<!doctype html>')).toBe(true)
      expect(page).toContain('<meta charset="utf-8">')
      expect(page).toContain('山桥AI平台')
    }
  })

  it('tells a cancelled attempt it may close the page, without claiming a sign-in', () => {
    const page = ssoCallbackPage('cancelled')
    expect(page).toContain('已取消单点登录，您现在可以关闭此页面并返回山桥AI平台')
    expect(page).not.toContain('已登录')
    expect(page).not.toContain('window.close')
    expect(page).toContain('href="shanqiao://open"')
  })

  it('says the authorization arrived and the app is still finishing, never that sign-in succeeded', () => {
    const page = ssoCallbackPage('received')
    expect(page).toContain('授权已收到，正在返回山桥AI平台完成登录')
    expect(page).not.toContain('已登录成功')
    expect(page).toContain('若页面未自动关闭，请返回山桥AI平台查看登录结果')
  })

  it('clears the callback query and tries to close its own tab', () => {
    const page = ssoCallbackPage('received')
    expect(page).toContain("history.replaceState(null, '', '/callback')")
    expect(page).toContain('window.close()')
    expect(page).toContain("window.open('', '_self')")
  })

  it('never redirects to the custom scheme on its own', () => {
    for (const outcome of ['received', 'cancelled'] as const) {
      const page = ssoCallbackPage(outcome)
      expect(page.match(/shanqiao:\/\/open/g)).toHaveLength(1)
      expect(page).not.toMatch(/location\s*\.\s*(?:href\s*=|replace\(|assign\()/)
    }
    expect(source).not.toMatch(/location\s*\.\s*(?:href\s*=|replace\(|assign\()/)
  })

  it('reflects no callback value into the page', () => {
    for (const outcome of ['received', 'cancelled'] as const) {
      const page = ssoCallbackPage(outcome)
      expect(page).not.toMatch(/code=|\$\{|<%=|state=|proof/)
    }
  })

  it('is self-contained: no fetched script, style, image, or font', () => {
    for (const outcome of ['received', 'cancelled'] as const) {
      const page = ssoCallbackPage(outcome)
      expect(page).not.toMatch(/<script[^>]*\bsrc=/)
      expect(page).not.toMatch(/<link[^>]*\brel="stylesheet"/)
      expect(page).not.toMatch(/<img\b/)
      expect(page).not.toMatch(/https?:\/\//)
      expect(existsSync(join(import.meta.dirname, '../src/sso-callback-page.ts'))).toBe(true)
    }
  })
})
