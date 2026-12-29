/** Desktop account menu, settings and sign-out messages. */
export const zh = {
  credits: '积分', exempt: '不限额', nav: '账号', menu: '账号菜单', settings: '设置', switch: '切换账号', signOut: '退出登录', cancel: '取消',
  buddySignOutTitle: '退出当前账号？', signOutDescription: '退出后将返回登录页，你可以使用其他账号登录。',
  signOutUnknownDescription: '无法确认是否有任务在运行。退出可能会中断任务。',
  buddySignOutRunning: '退出会中断正在进行的任务。', buddySignOutConfirm: '仍要退出',
  failed: '退出失败，请重试。', sessionExpired: '登录已过期，请重新登录。',
}
export const en: Record<keyof typeof zh, string> = {
  credits: 'Credits', exempt: 'Unlimited', nav: 'Account', menu: 'Account menu', settings: 'Settings', switch: 'Switch account', signOut: 'Sign out', cancel: 'Cancel',
  buddySignOutTitle: 'Sign out of this account?', signOutDescription: 'You can sign in with another account on the sign-in screen.',
  signOutUnknownDescription: 'Could not check for running tasks. Signing out may interrupt them.',
  buddySignOutRunning: 'Signing out will interrupt running tasks.', buddySignOutConfirm: 'Sign out anyway',
  failed: 'Could not sign out. Try again.', sessionExpired: 'Your session expired. Sign in again.',
}
