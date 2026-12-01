/**
 * Declarations for the one module that names the desktop product. Packaging,
 * the protocol, installer branding and the shell's copy all read these values,
 * so scripts and tests import them under strict TypeScript instead of treating
 * the JavaScript module as implicitly `any`.
 */

/** Display name shown by the installer, shortcuts, Start menu and "Installed apps". */
export const PRODUCT_NAME: '山桥AI平台'

/** File-name stem of the installer; ASCII keeps every toolchain and mirror happy. */
export const PRODUCT_ARTIFACT: 'shanqiao-ai-platform'

/** Reverse-DNS identity that owns this product's Windows registrations. */
export const PRODUCT_APP_ID: 'com.shanqiao.ai-platform'

/** URL scheme for "open the running window"; must differ from the legacy `dsh`. */
export const PRODUCT_SCHEME: 'shanqiao'

/** Shanqiao's own data root, kept beside (never inside) the legacy `~/.dsh`. */
export const PRODUCT_HOME_DIR: '.shanqiao'

/**
 * Packaged manifest name that owns the Electron profile and updater cache.
 */
export const PRODUCT_PACKAGE_NAME: 'shanqiao-ai-platform'

/**
 * Artifact base name, without extension, for one packaged build.
 * @param build - Build identity and mode suffix.
 * @returns the base every packaging, upload and retention entry must agree on.
 */
export function desktopArtifactBasename(build: {
  readonly version: string
  readonly os: string
  readonly arch: string
  readonly suffix?: string
}): string

/**
 * Upload and retention prefix of one release channel; the complete artifact
 * name always starts with it.
 * @returns the prefix the producer and the consumer both match.
 */
export function desktopArtifactPrefix(): string
