// 網址的換行位置：設定分頁的「Worker 網址」太長時，原本從單字中間斷開（workers.de／v）。
// 網域名稱在每個「.」後面切開，畫面在切開的地方放 <wbr>，只在「.」後面換行。

const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/iu;

/** 網域名稱切成「…」「….」的片段（每段以「.」結尾，最後一段除外）；不是網域名稱或純數字時原樣回傳一段。 */
export function hostSegments(value: string): string[] {
  if (!HOST.test(value) || /^[\d.]+$/u.test(value)) return [value];
  return value.split(/(?<=\.)/u);
}
