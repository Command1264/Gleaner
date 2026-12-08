// telegram-web-app.js 提供的 window.Telegram.WebApp（只列用到的部分；core.telegram.org/bots/webapps，2026-12-08 查證）。
interface TelegramWebApp {
  initData: string;
  colorScheme: "light" | "dark";
  ready(): void;
  expand(): void;
  onEvent(event: "themeChanged", handler: () => void): void;
}

interface Window {
  Telegram?: { WebApp?: TelegramWebApp };
}
