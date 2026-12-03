// alarm 中途出錯時，結尾的收尾工作照常進行（issue #43、#53 拆分後的 egm 審查）。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { TelegramClient } from "../src/inbox/host.ts";

describe("alarm 中途出錯", () => {
  it("沒跑到 alert() 也會忘掉已解決的問題：之後再出問題時照常通知", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    const alertEvents = await runInDurableObject(stub, async (instance) => {
      // 有 Telegram 與擁有者時才會通知；假的 client 只記下通知，不連網。
      const notices: string[] = [];
      instance.telegram = { token: "fake", notify: async (_chat: number, text: string) => { notices.push(text); return 1; } } as unknown as TelegramClient; // 測試只用到 token 與 notify
      instance.owner = 42;
      // 之前通知過 3 個需要人工檢查的網址；現在都已解決（沒有 review／blocked 的事件）。
      instance.setMeta("alert_events", 3);
      // 這次 alarm 寫入事件時丟出程式錯誤，跑不到 alert()。
      instance.writer.work = async () => { throw new TypeError("boom"); };
      await instance.alarm();
      return instance.meta("alert_events");
    });
    expect(alertEvents).toBe(0);
  });
});
