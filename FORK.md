# 本 fork 的維護規則

- 上游：`aliasmode/aliasmode`（remote `upstream`）；本 fork：`Kai-0601/aliasmode`（remote `origin`）。
- `main`：只跟隨上游，不放任何自訂修改。
- `custom`：自己的版本，所有自訂功能都提交在這裡。

## 跟上主程式

在工作樹乾淨時依序執行（PowerShell）：

```powershell
git fetch upstream --tags
git push origin upstream/main:main
git switch custom
git merge upstream/main
bun install --frozen-lockfile
```

合併後執行 `bunx tsc --noEmit` 與受影響的 `bun test ./<檔案>`。本機整套 `bun test` 會卡住，需逐檔執行。若環境設有 `NO_PROXY=127.0.0.1`，先移除再測，否則 `proxy-check.test.ts` 會失敗。

`.github/workflows/sync-upstream.yml` 每天把 fork 的 `main` 快轉到上游（fork 預設分支須為 `custom`，排程才會執行）。它不合併到 `custom`。執行失敗時用上面的指令手動同步；公開倉庫 60 天沒有活動，GitHub 會停用排程，需到 Actions 頁重新啟用。

## 衝突與重複功能：以上游為準

- 同一段程式衝突：採用上游版本，再把仍需要的自訂功能接回去。
- 上游做了同類功能（即使沒有衝突訊息）：移除自訂版本，改用上游的。每次合併前先看上游的更新內容。

## 減少衝突

自訂功能盡量放在新檔案，上游檔案只加最少的接線。每個自訂功能在下方登記。

## 自訂功能清單

| 功能 | 自訂檔案 | 上游檔案的接線 |
|---|---|---|
| 日、韓、法、德、西語 | `web/locales/{ja-JP,ko-KR,fr-FR,de-DE,es-ES}.json`、`web/locales-custom.test.ts` | `web/locales/registry.ts`（`bun run i18n:locales` 產生） |
| 多組 AI 連線與切換 | 無 | `agent-runner.ts`、`ui.ts`、`web/agent.tsx`、`web/agent.css`、`web/api.ts` |
| 助理版面可拖曳寬度 | `web/resize-handle.tsx` | `web/agent.tsx`、`web/agent.css` |
| 設定檔批量設定 | `web/bulk-edit.tsx` | `web/app.tsx`、`web/styles.css` |
| 我的代理來源、把代理分配給設定檔 | `proxy-sources.ts`、`web/proxy-sources.tsx` | `ui.ts`、`store.ts`、`proxy-marks.ts`、`proxy-tools.ts`、`proxy-tools-types.ts`、`web/proxies.tsx`、`web/proxies.css`、`web/app.tsx` |

- 新介面文字另寫進 `zh-TW`、`zh-CN`、`ru-RU` 語言檔；合併衝突時保留上游的鍵，再補回自訂的鍵。
- 合併上游後，上游新增的文字在上面五種語言會先顯示英文。執行 `bun test ./web/locales-custom.test.ts` 會列出缺少的鍵。
- AI 連線的設定檔格式與上游不同。換回官方版本時，需要重新設定自己的 AI。
