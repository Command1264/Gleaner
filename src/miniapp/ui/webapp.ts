// telegram-web-app.js 提供的功能包一層：在 Telegram 外（或舊版 Telegram）打開時退回瀏覽器內建的做法。
export const webApp = window.Telegram?.WebApp;

/** 確認視窗：Telegram 6.2 以上用原生的 showConfirm，否則用瀏覽器的 confirm。回傳使用者有沒有按確定。 */
export function confirmBox(message: string): Promise<boolean> {
  if (webApp?.showConfirm && webApp.isVersionAtLeast?.("6.2")) {
    return new Promise((resolve) => webApp.showConfirm?.(message, (ok) => resolve(Boolean(ok))));
  }
  return Promise.resolve(window.confirm(message));
}
