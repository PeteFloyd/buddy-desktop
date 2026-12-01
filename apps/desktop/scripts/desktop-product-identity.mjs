/**
 * The one place the desktop product names itself. Packaging, the protocol,
 * installer branding and the shell's own copy all read these values, so a
 * rename is a single edit rather than a string sweep.
 *
 * The identifier is deliberately NOT `com.deepseek.dsh` (nor any name the
 * Phase 1 installer used): Windows keys protocol, uninstall and install records
 * by it, and Shanqiao must coexist with an already-installed DeepSeek Harness.
 */

import { DESKTOP_PRODUCT_NAME } from '@deepseek-ai/dsh-desktop-publisher/desktop-auto-update-environment.mjs'

/** Display name shown by the installer, shortcuts, Start menu and "Installed apps". */
export const PRODUCT_NAME = DESKTOP_PRODUCT_NAME

/**
 * File-name stem of every packaged artifact. The download name must show the
 * product name (ticket #7), so build, upload, retention and the install entry
 * all read this one value instead of spelling a stem of their own.
 */
export const PRODUCT_ARTIFACT = 'shanqiao-ai-platform'

/** Reverse-DNS identity that owns this product's Windows registrations. */
export const PRODUCT_APP_ID = 'com.shanqiao.ai-platform'

/** URL scheme for "open the running window"; must differ from the legacy `dsh`. */
export const PRODUCT_SCHEME = 'shanqiao'

/** Shanqiao's own data root, kept beside (never inside) the legacy `~/.dsh`. */
export const PRODUCT_HOME_DIR = '.shanqiao'

/**
 * Packaged manifest name. Electron builds the default userData directory from
 * it, so this value — not the legacy `@deepseek-ai/dsh-desktop` — owns
 * Shanqiao's profile, and electron-builder derives the updater cache from it.
 * ASCII keeps toolchains and mirrors happy; the display name is separate.
 */
export const PRODUCT_PACKAGE_NAME = 'shanqiao-ai-platform'

/**
 * Artifact base name, without extension, for one packaged build.
 * @param {{ version: string, os: string, arch: string, suffix?: string }} build - Build identity and mode suffix.
 * @returns the base every packaging, upload and retention entry must agree on.
 */
export function desktopArtifactBasename({ version, os, arch, suffix = '' }) {
  return `${PRODUCT_NAME}-${version}-${os}-${arch}${suffix}`
}

/**
 * Upload and retention prefix of one release channel; the complete artifact
 * name always starts with it.
 * @returns the prefix the producer and the consumer both match.
 */
export function desktopArtifactPrefix() {
  return `${PRODUCT_NAME}-`
}
