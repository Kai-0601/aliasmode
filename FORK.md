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

合併後執行 `bunx tsc --noEmit` 與受影響的 `bun test ./<檔案>`。本機整套 `bun test` 會卡住，需逐檔執行。

`.github/workflows/sync-upstream.yml` 每天把 fork 的 `main` 快轉到上游（fork 預設分支須為 `custom`，排程才會執行）。它不合併到 `custom`。執行失敗時用上面的指令手動同步；公開倉庫 60 天沒有活動，GitHub 會停用排程，需到 Actions 頁重新啟用。

## 衝突與重複功能：以上游為準

- 同一段程式衝突：採用上游版本，再把仍需要的自訂功能接回去。
- 上游做了同類功能（即使沒有衝突訊息）：移除自訂版本，改用上游的。每次合併前先看上游的更新內容。

## 減少衝突

自訂功能盡量放在新檔案，上游檔案只加最少的接線。每個自訂功能在下方登記。

## 自訂功能清單

（尚無）
