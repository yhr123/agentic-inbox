# SYNC-UPSTREAM — 如何把上游更新合進來

> 目標：每次同步 30–60 分鐘，衝突集中在 1–2 個檔案。
> 上一次同步基準：`48039bb`（2026-04-23）。本分叉只有 **一個** 自訂 commit 系列。

---

## 一、一次性設定（只做一次）

```bash
git remote add upstream https://github.com/cloudflare/agentic-inbox.git
git config rerere.enabled true        # 解過的衝突下次自動套用
git config merge.conflictstyle zdiff3 # 看得到 base 版本，判斷更快
```

`rerere` 是這裡最關鍵的設定：`wrangler.jsonc`、`shared/folders.ts` 這類「每次
都改同一行」的衝突，解過一次之後 git 會自動處理。

---

## 二、每次同步的標準流程

```bash
# 1. 抓取
git fetch upstream main

# 2. 先看「我改過的檔案」有沒有被動到（這是判斷工作量的最快方法）
git log --oneline main..upstream/main -- \
  workers/index.ts workers/email-sender.ts workers/durableObject/index.ts

# 3. 合併（用 merge，不要 rebase：commit 少、可回退、rerere 有效）
git merge upstream/main

# 4. 驗證
npm ci
npm run typecheck        # wrangler types + react-router typegen + tsc
npm test                 # 34 個單元測試
npm run build            # 需要 >1.5 GB 記憶體；在 CI 或本機跑
```

若第 2 步顯示「沒有動到」，通常第 3 步零衝突。

---

## 三、衝突地圖（先看這裡）

| 檔案 | 為什麼會衝突 | 處理原則 |
|---|---|---|
| `workers/index.ts` | 我們在 `receiveEmail` 內插入分流／歸檔區塊，並新增 3 條路由 | **保留雙方的邏輯**：上游的新欄位或新流程要接上，我們的 `classifyInbound`／`rawKey` 區塊要留在 `createEmail` 之前 |
| `workers/email-sender.ts` | 整個檔案被改寫成 provider 抽象 | 以上游為基礎重貼 `sendVia()`；若上游改了 `sendEmail` 簽名，同步調整 `sendVia` 內的呼叫 |
| `workers/durableObject/index.ts` | `EmailData` 與 `createEmail` 被擴充 | 新欄位以「附加」方式保留，不要覆蓋上游新增的欄位 |
| `shared/folders.ts` | `SYSTEM_FOLDER_IDS` 多一行 `SPAM` | 直接保留我們的順序（Spam 在 Inbox 之後） |
| `wrangler.jsonc` | `vars` 多了 4 個開關 | 保留兩邊的 vars |
| `README.md` | 部署按鈕指向 fork、加了說明段 | 保留 fork URL；上游新增的段落照收 |
| `workers/db/schema.ts`、`migrations.ts` | 欄位與遷移編號 | 若上游也新增遷移，**把我們的 `9_` 改名為下一個可用編號**，SQL 不變 |

### 判斷「上游改了什麼」的兩個指令

```bash
# 只看我關心的檔案
git diff main...upstream/main -- workers/index.ts

# 看上游這個期間所有 commit 標題
git log --oneline main..upstream/main
```

---

## 四、同步後必做的驗證清單

- [ ] `npm run typecheck` 無錯
- [ ] `npm test` 全綠（34 個）
- [ ] `npm run build` 成功
- [ ] `wrangler deploy --dry-run` 通過（確認 binding 與 DO migration 沒問題）
- [ ] 部署到 preview，實測：收一封信 → 出現在 Inbox、R2 有 `raw/*.eml`
- [ ] 寄一封信（含 1 個小附件）→ Sent 有紀錄、對方收到
- [ ] `GET /api/v1/mailboxes/:id/export?folder=inbox` 下載後能用
      `python -m mailbox` 或 Thunderbird 匯入
- [ ] 若上游改了 DO schema：確認 `d1_migrations` 內新舊遷移都被記錄

---

## 五、什麼時候該停止跟隨上游

量化門檻，避免一直拖延：

- 本分叉的 diff 超過 **400–500 行**；
- 或需要修改 **Durable Object 的 schema／migration 語意**（不只是加欄位）；
- 或上游 **超過 6 個月沒有更新**（此時「跟隨」已無意義）。

到達門檻就轉為自己維護，或只挑安全修補 cherry-pick。

---

## 六、給下一次 AI 助手的提示（可直接貼）

> 這個 repo 是 `cloudflare/agentic-inbox` 的薄殼分叉。先讀 `docs/PROJECT.md`
> 了解架構與不變式，再讀 `docs/CHANGES.md` 了解六個改動。
> 同步上游時：`git fetch upstream main` → 先 `git log main..upstream/main -- workers/index.ts`
> 判斷工作量 → `git merge upstream/main` → `npm run typecheck && npm test`。
> 衝突幾乎只出現在 `workers/index.ts` 的 `receiveEmail()`、`workers/email-sender.ts`
> 與 `shared/folders.ts`。**不要**把我們的 `sendVia()` 改回 `sendEmail()`，
> 也不要移除 `raw_key`／`spam_score` 欄位——匯出與分流都依賴它們。

---

## 七、可選的自動化

`.github/workflows/sync-upstream.yml` 每週一抓一次上游，成功就開 PR，
失敗就在 PR 上標紅。你只需要看 CI 結果，不需要主動盯上游。

若上游合併了我們的通用修補（存原始 `.eml`、Spam 資料夾、`Date` 保真），
就把對應 commit 從本分叉移除——diff 越小，未來越輕鬆。
