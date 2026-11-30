/**
 * The one place the desktop product names itself. Packaging, the protocol,
 * installer branding and the shell's own copy all read these values, so a
 * rename is a single edit rather than a string sweep.
 *
 * The identifier is deliberately NOT `com.deepseek.dsh` (nor any name the
 * Phase 1 installer used): Windows keys protocol, uninstall and install records
 * by it, and Shanqiao must coexist with an already-installed DeepSeek Harness.
 */

/** Display name shown by the installer, shortcuts, Start menu and "Installed apps". */
export const PRODUCT_NAME = '山桥AI平台'

/** File-name stem of the installer; ASCII keeps every toolchain and mirror happy. */
export const PRODUCT_ARTIFACT = 'shanqiao-ai-platform'

/** Reverse-DNS identity that owns this product's Windows registrations. */
export const PRODUCT_APP_ID = 'com.shanqiao.ai-platform'

/** URL scheme for "open the running window"; must differ from the legacy `dsh`. */
export const PRODUCT_SCHEME = 'shanqiao'

/** Shanqiao's own data root, kept beside (never inside) the legacy `~/.dsh`. */
export const PRODUCT_HOME_DIR = '.shanqiao'
