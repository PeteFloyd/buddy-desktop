import type { HeroBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { PropsLocale, HocShare, SlotMap } from '@deepseek-ai/dsh-client-ui-slots/client'
import logoUrl from './assets/sanfeng-party-logo.png'
import css from './Brand.module.css'

/** The brand dictionary namespace every occupant translates through. */
export type BrandLocale = PropsLocale<'brandShanqiao'>

/**
 * The 24px triple-peak mark in the sidebar's brand row.
 * @param props - host-requested edge length.
 * @returns the sidebar mark image.
 */
export function ShanqiaoSidebarMark({ size }: SidebarBrandMarkOwnerProps) {
  return <img className={css.sidebarMark} src={logoUrl} width={size} height={size} alt="" aria-hidden="true" />
}

/**
 * The platform name, replacing the local-build fallback and its version stamp.
 * @param props.t - brand dictionary translator.
 * @returns the sidebar brand name.
 */
export function ShanqiaoSidebarName({ t }: BrandLocale) {
  return <span className={css.sidebarName}>{t('platform')}</span>
}

/**
 * The 42px triple-peak mark leading the blank-home hero, with a soft float on
 * hover that honors reduced-motion preferences.
 * @param props - host-requested edge length and surrounding class.
 * @returns the hero mark image.
 */
export function ShanqiaoHeroMark({ size, t }: HeroBrandMarkOwnerProps & BrandLocale) {
  return (
    <img
      className={css.heroMark}
      src={logoUrl}
      width={size}
      height={size}
      alt={t('markAlt')}
    />
  )
}

/**
 * The platform slogan in place of the default hero headline.
 * @param props.t - brand dictionary translator.
 * @returns the hero headline text.
 */
export function ShanqiaoHeroHeadline({ t, children }: BrandLocale & HocShare<SlotMap['conversation.hero.headline']>) {
  const slogan = t('slogan').trim()
  if (!slogan) return children
  return <span className={css.heroHeadline}><span>{slogan}</span><span className={css.securityNotice}>{t('securityNotice')}</span></span>
}
