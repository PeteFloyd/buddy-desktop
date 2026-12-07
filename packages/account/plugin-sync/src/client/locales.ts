/** The credit capsule's sidebar copy. */

/** Simplified Chinese dictionary and key source of truth. */
export const zh = {
  capsuleLabel: '积分余额',
  capsuleExempt: '管理账号 · 不扣积分',
  capsuleBalance: '积分 {remaining} / {limit}',
  capsuleUnavailable: '积分暂不可用',
  capsuleExhausted: '今日积分已用完',
  capsuleLow: '余额偏低',
  capsuleFree: '免扣积分',
  capsuleUnavailableState: '暂不可用',
  refresh: '刷新积分',
} as const

/** Dictionary key type. */
export type PluginSyncKey = keyof typeof zh

/** English. */
export const en: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Credit balance',
  capsuleExempt: 'Admin account · not charged',
  capsuleBalance: 'Credits {remaining} / {limit}',
  capsuleUnavailable: 'Credits unavailable',
  capsuleExhausted: 'Daily credits used up',
  capsuleLow: 'Balance low',
  capsuleFree: 'No credit charge',
  capsuleUnavailableState: 'Unavailable',
  refresh: 'Refresh credits',
}

/** Japanese. */
export const ja: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'クレジット残高',
  capsuleExempt: '管理者アカウント・課金なし',
  capsuleBalance: 'クレジット {remaining} / {limit}',
  capsuleUnavailable: 'クレジットを取得できません',
  capsuleExhausted: '本日のクレジットを使い切りました',
  capsuleLow: '残高が少なくなっています',
  capsuleFree: '課金なし',
  capsuleUnavailableState: '取得不可',
  refresh: 'クレジットを更新',
}

/** Spanish. */
export const es: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Saldo de créditos',
  capsuleExempt: 'Cuenta de administrador · sin cargo',
  capsuleBalance: 'Créditos {remaining} / {limit}',
  capsuleUnavailable: 'Créditos no disponibles',
  capsuleExhausted: 'Créditos diarios agotados',
  capsuleLow: 'Saldo bajo',
  capsuleFree: 'Sin cargo',
  capsuleUnavailableState: 'No disponible',
  refresh: 'Actualizar créditos',
}

/** French. */
export const fr: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Solde de crédits',
  capsuleExempt: 'Compte administrateur · sans frais',
  capsuleBalance: 'Crédits {remaining} / {limit}',
  capsuleUnavailable: 'Crédits indisponibles',
  capsuleExhausted: 'Crédits quotidiens épuisés',
  capsuleLow: 'Solde faible',
  capsuleFree: 'Sans frais',
  capsuleUnavailableState: 'Indisponible',
  refresh: 'Actualiser les crédits',
}

/** German. */
export const de: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Guthaben',
  capsuleExempt: 'Administratorkonto · kostenlos',
  capsuleBalance: 'Guthaben {remaining} / {limit}',
  capsuleUnavailable: 'Guthaben nicht verfügbar',
  capsuleExhausted: 'Tagesguthaben aufgebraucht',
  capsuleLow: 'Guthaben niedrig',
  capsuleFree: 'Kostenlos',
  capsuleUnavailableState: 'Nicht verfügbar',
  refresh: 'Guthaben aktualisieren',
}

/** Russian. */
export const ru: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Баланс кредитов',
  capsuleExempt: 'Учётная запись администратора · без списаний',
  capsuleBalance: 'Кредиты {remaining} / {limit}',
  capsuleUnavailable: 'Кредиты недоступны',
  capsuleExhausted: 'Дневные кредиты израсходованы',
  capsuleLow: 'Низкий баланс',
  capsuleFree: 'Без списаний',
  capsuleUnavailableState: 'Недоступно',
  refresh: 'Обновить кредиты',
}

/** Portuguese. */
export const pt: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Saldo de créditos',
  capsuleExempt: 'Conta de administrador · sem cobrança',
  capsuleBalance: 'Créditos {remaining} / {limit}',
  capsuleUnavailable: 'Créditos indisponíveis',
  capsuleExhausted: 'Créditos diários esgotados',
  capsuleLow: 'Saldo baixo',
  capsuleFree: 'Sem cobrança',
  capsuleUnavailableState: 'Indisponível',
  refresh: 'Atualizar créditos',
}
