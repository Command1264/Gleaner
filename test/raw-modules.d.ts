// Vite 的 ?raw 匯入：轉譯時把檔案內容當成字串帶進測試（測試在 workerd 執行，不能用 node:fs）。
declare module "*?raw" {
  const content: string;
  export default content;
}
