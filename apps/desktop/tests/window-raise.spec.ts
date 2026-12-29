/**
 * Entering the workspace after SSO must raise the window silently on Windows and
 * merely focus it elsewhere. The exact call order matters: dropping the
 * always-on-top level last is what keeps the window from staying pinned.
 */
import { describe, expect, it, vi } from 'vitest'
import { raiseWindowToForeground, type RaisableWindow } from '../src/window-raise.ts'

function fakeWindow(minimized = false) {
  const calls: string[] = []
  const window = {
    isMinimized: vi.fn(() => minimized),
    restore: vi.fn(() => { calls.push('restore') }),
    show: vi.fn(() => { calls.push('show') }),
    focus: vi.fn(() => { calls.push('focus') }),
    setAlwaysOnTop: vi.fn((flag: boolean, level?: string) => { calls.push(`top:${String(flag)}:${level ?? ''}`) }),
    moveTop: vi.fn(() => { calls.push('moveTop') }),
  } satisfies RaisableWindow
  return { window, calls }
}

describe('raiseWindowToForeground', () => {
  it('restores, raises and focuses on Windows in one pop-up-menu pass', () => {
    const { window, calls } = fakeWindow(true)
    raiseWindowToForeground(window, 'win32')
    expect(calls).toEqual(['restore', 'show', 'top:true:pop-up-menu', 'moveTop', 'focus', 'top:false:'])
    expect(window.setAlwaysOnTop).toHaveBeenCalledTimes(2)
  })

  it('skips restore when the window is not minimized', () => {
    const { window, calls } = fakeWindow(false)
    raiseWindowToForeground(window, 'win32')
    expect(window.restore).not.toHaveBeenCalled()
    expect(calls).toEqual(['show', 'top:true:pop-up-menu', 'moveTop', 'focus', 'top:false:'])
  })

  it.each(['darwin', 'linux'] as const)('only restores, shows and focuses on %s', (platform) => {
    const { window, calls } = fakeWindow(true)
    raiseWindowToForeground(window, platform)
    expect(calls).toEqual(['restore', 'show', 'focus'])
    expect(window.setAlwaysOnTop).not.toHaveBeenCalled()
    expect(window.moveTop).not.toHaveBeenCalled()
  })
})
