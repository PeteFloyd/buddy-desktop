/**
 * Bring the main window to the front without a taskbar flash or a modal
 * prompt. Windows needs the short always-on-top window to beat the focus
 * stealing rules when the browser still owns the foreground; other platforms
 * only need the ordinary restore/show/focus sequence.
 */

/** The subset of a BrowserWindow this helper drives. */
export interface RaisableWindow {
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  setAlwaysOnTop(flag: boolean, level?: string): void
  moveTop(): void
}

/**
 * Raise one window to the foreground.
 * @param window - the main application window.
 * @param platform - `process.platform` of the running desktop.
 */
export function raiseWindowToForeground(window: RaisableWindow, platform: NodeJS.Platform): void {
  if (window.isMinimized()) window.restore()
  window.show()
  if (platform !== 'win32') {
    window.focus()
    return
  }
  // Windows keeps the browser's foreground grant for a moment; a pop-up-menu
  // level window may take it, and dropping the level again avoids leaving the
  // window pinned above other applications.
  window.setAlwaysOnTop(true, 'pop-up-menu')
  window.moveTop()
  window.focus()
  window.setAlwaysOnTop(false)
}
