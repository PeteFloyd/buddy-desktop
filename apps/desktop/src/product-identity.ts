/**
 * The shell's own product identity. Packaging reads the same values from
 * `scripts/desktop-product-identity.mjs`; this module keeps the main process
 * from hard-coding a name that must stay identical to the installer's.
 */

/** Display name used by the tray, About panel and window titles. */
export const PRODUCT_NAME = '山桥AI平台'

/** URL scheme that re-opens a running window; never the legacy `dsh`. */
export const PRODUCT_SCHEME = 'shanqiao'
