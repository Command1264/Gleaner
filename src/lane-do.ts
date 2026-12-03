// 通道（#86 第二段，ADR 0006）：只提供「一次獨立的執行」。InboxDO 交來一個來源後馬上返回；
// 通道在自己的 alarm 裡回呼 InboxDO.runJob，分類與整理仍在 InboxDO 執行（同一份資料表）。
// 通道只存一筆「現在要做的工作」，失敗不重試：InboxDO 的租約到期後會收回重派。
import { DurableObject } from "cloudflare:workers";
import { log } from "./log.ts";

/** 回呼 InboxDO 用到的 RPC。 */
export interface LaneInbox {
  runJob(key: string, lane: number): Promise<void>;
}

type Job = { key: string; lane: number; inbox: string };

export class LaneDO extends DurableObject<Env> {
  /** 測試可以換掉：依 InboxDO 的 ID 取得要回呼的 InboxDO。 */
  inboxOf: (id: string) => LaneInbox;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.inboxOf = (id) => env.INBOX.get(env.INBOX.idFromString(id));
  }

  /** InboxDO 呼叫：記下工作、馬上排 alarm 後返回（不等工作做完）。 */
  async start(job: Job): Promise<void> {
    await this.ctx.storage.put("job", job);
    await this.ctx.storage.setAlarm(Date.now());
  }

  override async alarm(): Promise<void> {
    const job = await this.ctx.storage.get<Job>("job");
    if (!job) return;
    await this.ctx.storage.delete("job");
    try {
      await this.inboxOf(job.inbox).runJob(job.key, job.lane);
    } catch (error) {
      // 不重試：InboxDO 的租約到期後收回重派，分類與整理各自有退避與重試次數。
      log("WARN", "lane_job_failed", { attempt: job.lane, state: String((error as { name?: unknown } | null)?.name ?? "error") });
    }
  }
}
