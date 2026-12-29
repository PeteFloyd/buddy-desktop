/** Environment variable that selects the Desktop update deployment. */
export const DESKTOP_AUTO_UPDATE_ENV: 'DSH_DESKTOP_AUTO_UPDATE_ENV'

/** Display name every person-facing surface and the download file name carry. */
export const DESKTOP_PRODUCT_NAME: '山桥AI平台'

/**
 * File-name base of one packaged artifact, extension excluded.
 * @param build - Build identity and mode suffix.
 * @returns Artifact base shared by every producer and consumer.
 */
export function desktopArtifactBasename(build: {
  readonly version: string
  readonly os: string
  readonly arch: string
  readonly suffix?: string
}): string

/**
 * Upload and retention prefix of one release channel.
 * @returns Prefix every complete artifact name starts with.
 */
export function desktopArtifactPrefix(): string

/**
 * Build the `Content-Disposition` value for one download: an ASCII fallback
 * plus the RFC 5987 `filename*` carrying the real UTF-8 name.
 * @param name - real download file name.
 * @returns the header value producers and verifiers share.
 */
export function desktopContentDisposition(name: string): string

/** Supported Desktop update deployment. */
export type DesktopAutoUpdateEnvironment = 'test' | 'production'

/** Directory name of one supported Desktop release target. */
export type DesktopAutoUpdateTarget = 'mac-arm64' | 'mac-x64' | 'win-x64' | 'win-arm64' | 'linux-x64'

/**
 * Name the fixed installer object shared by uploading and cache refresh.
 * @param target Supported Desktop target.
 * @returns Fixed download filename.
 */
export function desktopLatestInstallerFilename(target: DesktopAutoUpdateTarget): string

/**
 * Resolve the production website installer URL shared by approval, upload and purge.
 * @param target Supported Desktop target.
 * @returns Fixed production download URL.
 */
export function desktopWebsiteInstallerUrl(target: DesktopAutoUpdateTarget): string

/** Public updater URL and object prefixes for one release target. */
export interface DesktopAutoUpdateConfig {
  readonly environment: DesktopAutoUpdateEnvironment
  readonly channel: 'nightly' | 'stable' | 'develop'
  readonly target: DesktopAutoUpdateTarget
  readonly origin: string
  readonly publicUrl: string
  readonly keyPrefix: string
  readonly binaryKeyPrefix: string
}

/** Public updater URL and private COS destination for one upload target. */
export interface DesktopUploadConfig extends DesktopAutoUpdateConfig {
  readonly target: DesktopAutoUpdateTarget
  readonly bucket: string
  readonly secretIdEnvName: string
  readonly secretKeyEnvName: string
}

/**
 * Resolve the update deployment, defaulting local release work to test.
 * @param env - Packaging or upload environment.
 * @returns Validated deployment name.
 */
export function resolveDesktopAutoUpdateEnvironment(
  env: NodeJS.ProcessEnv,
): DesktopAutoUpdateEnvironment

/**
 * Resolve one supported platform and architecture to its update directory.
 * @param platform - Target Node.js platform.
 * @param arch - Target Node.js architecture.
 * @returns Update target directory.
 */
export function resolveDesktopAutoUpdateTarget(
  platform: NodeJS.Platform,
  arch: string,
): DesktopAutoUpdateTarget

/**
 * Return the local completion record filename for one packaged target.
 * @param target - Supported release target.
 * @returns Filename stored beside electron-builder artifacts.
 */
export function desktopBuildRecordFilename(target: DesktopAutoUpdateTarget): string

/**
 * Return the electron-builder channel metadata filename for an application version.
 * @param version - Desktop semantic version.
 * @param platform - Target platform.
 * @returns Channel metadata filename emitted for the target.
 */
export function desktopUpdateMetadataFilename(
  version: string,
  platform: NodeJS.Platform,
  channel?: 'nightly' | 'stable' | 'develop',
): string

/**
 * Resolve the public updater URL and object prefixes for one release target.
 * @param env - Packaging or upload environment.
 * @param platform - Target Node.js platform.
 * @param arch - Target Node.js architecture.
 * @returns Resolved updater configuration.
 * @throws When the test deployment lacks a valid HTTPS origin or a 32-character lowercase hexadecimal release ID.
 */
export function resolveDesktopAutoUpdateConfig(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  arch: string,
): DesktopAutoUpdateConfig

/**
 * Resolve the public updater URL and private COS destination for one upload target.
 * @param env - Upload environment.
 * @param platform - Target Node.js platform.
 * @param arch - Target Node.js architecture.
 * @returns Resolved upload configuration.
 * @throws When the selected deployment lacks a bucket or valid updater configuration.
 */
export function resolveDesktopUploadConfig(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  arch: string,
): DesktopUploadConfig

/**
 * Resolve the packaged update channel, defaulting omitted local settings to stable.
 * @param env Packaging settings.
 * @returns Validated channel.
 */
export function resolveDesktopUpdateChannel(env: NodeJS.ProcessEnv): 'nightly' | 'stable' | 'develop'

/**
 * Read a required nonempty deployment setting.
 * @param env Packaging or upload settings.
 * @param name Setting name included in missing-value diagnostics.
 * @returns Trimmed setting value.
 */
export function requiredEnvironmentValue(env: NodeJS.ProcessEnv, name: string): string
