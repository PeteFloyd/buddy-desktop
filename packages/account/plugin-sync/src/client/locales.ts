/** The credit capsule's sidebar copy. */

/** Simplified Chinese dictionary and key source of truth. */
export const zh = {
  capsuleLabel: '积分余额',
  capsuleExempt: '管理账号 · 不扣积分',
  capsuleBalance: '积分 {remaining} / {limit}',
  capsuleUnavailable: '积分暂不可用',
  capsuleExhausted: '今日积分已用完',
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
  refresh: 'Refresh credits',
}

/** Japanese. */
export const ja: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'クレジット残高',
  capsuleExempt: '管理者アカウント・課金なし',
  capsuleBalance: 'クレジット {remaining} / {limit}',
  capsuleUnavailable: 'クレジットを取得できません',
  capsuleExhausted: '本日のクレジットを使い切りました',
  refresh: 'クレジットを更新',
}

/** Spanish. */
export const es: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Saldo de créditos',
  capsuleExempt: 'Cuenta de administrador · sin cargo',
  capsuleBalance: 'Créditos {remaining} / {limit}',
  capsuleUnavailable: 'Créditos no disponibles',
  capsuleExhausted: 'Créditos diarios agotados',
  refresh: 'Actualizar créditos',
}

/** French. */
export const fr: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Solde de crédits',
  capsuleExempt: 'Compte administrateur · sans frais',
  capsuleBalance: 'Crédits {remaining} / {limit}',
  capsuleUnavailable: 'Crédits indisponibles',
  capsuleExhausted: 'Crédits quotidiens épuisés',
  refresh: 'Actualiser les crédits',
}

/** German. */
export const de: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Guthaben',
  capsuleExempt: 'Administratorkonto · kostenlos',
  capsuleBalance: 'Guthaben {remaining} / {limit}',
  capsuleUnavailable: 'Guthaben nicht verfügbar',
  capsuleExhausted: 'Tagesguthaben aufgebraucht',
  refresh: 'Guthaben aktualisieren',
}

/** Russian. */
export const ru: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Баланс кредитов',
  capsuleExempt: 'Учётная запись администратора · без списаний',
  capsuleBalance: 'Кредиты {remaining} / {limit}',
  capsuleUnavailable: 'Кредиты недоступны',
  capsuleExhausted: 'Дневные кредиты израсходованы',
  refresh: 'Обновить кредиты',
}

/** Portuguese. */
export const pt: { readonly [K in PluginSyncKey]: string } = {
  capsuleLabel: 'Saldo de créditos',
  capsuleExempt: 'Conta de administrador · sem cobrança',
  capsuleBalance: 'Créditos {remaining} / {limit}',
  capsuleUnavailable: 'Créditos indisponíveis',
  capsuleExhausted: 'Créditos diários esgotados',
  refresh: 'Atualizar créditos',
}
