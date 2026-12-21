/**
 * 卡片存好後立刻更新（#266）時沒做到的部分：export 沒更新到副本（搜尋、張數、Claude 連線）、vector 沒有向量、
 * terms 沒有聯想詞、obsidian 沒寫進 R2。
 */
export type CardSyncGap = "export" | "vector" | "terms" | "obsidian";

/** VaultDO 回報一張卡片更新好了；seq 是 InboxDO 要求時給的編號（之後又要求過的以最新的為準）。 */
export interface CardSyncReport { id: string; seq: number; missing: CardSyncGap[] }
