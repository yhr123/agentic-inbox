# CHANGES — 相對上游改了什麼、為什麼

上游基準：`cloudflare/agentic-inbox@48039bb`（2026-04-23）。
本文件按「功能」而非「檔案」組織；檔案的完整清單見 `PROJECT.md` 第五節。

---

## 1. 原始郵件歸檔（RFC822 存底）

**問題**：上游只存解析後的 `body` 與 `raw_headers`。這等於丟掉完整的 MIME 結構
與 **DKIM 簽章**——日後無法用 `imapsync`／`maildir` 原樣搬到別家，也無法證明
「這封信當時確實長這樣」。

**做法**：`receiveEmail()` 在解析後、寫入 DO 前，把 `rawEmail` 原樣寫到
`raw/<mailboxId>/<messageId>.eml`，並把 key 存進 `emails.raw_key`。

**代價**：R2 多存一份。R2 沒有出口費用，這是整個架構裡最便宜的保險。

**開關**：`RAW_ARCHIVE=false` 可關閉（不建議）。

**未做**：解析失敗的郵件目前沒有存底。若要補，把 `put` 移到 `parse()` 之前，
並用 `try/catch` 包住解析。

---

## 2. 垃圾郵件分流

**問題**：上游 `Folders.SPAM` 存在，但 `createEmail` 永遠寫 `INBOX`，側邊欄也
不顯示 `spam`——資料夾形同裝飾。而 Cloudflare Email Routing 明確**不提供**
垃圾郵件匣或可調分數，反垃圾的責任落在 Worker 身上。

**做法**：新增 `workers/lib/spam.ts`，把訊號加權成 0–1 分：

| 訊號 | 權重 |
|---|---|
| `dmarc=fail` | +0.45 |
| `spf=fail` / `softfail` | +0.25 / +0.10 |
| `dkim=fail` | +0.20 |
| 完全沒有認證結果 | +0.15 |
| 寄件域偽冒自己的收件域且認證失敗 | +0.20 |
| 主旨命中垃圾詞（英／中） | +0.20 |
| 可疑 TLD（`.zip` `.top` `.xyz` …） | +0.10 |
| 純 HTML 且連結 ≥ 10 | +0.15 |
| 缺 `Date` 標頭 | +0.10 |
| Reply-To 與 From 不同註冊域 | +0.05 |
| `dmarc=pass` | −0.10 |

超過 `SPAM_THRESHOLD`（預設 0.5）就寫入 `spam`。**永不 `setReject`**——拒收會
產生退信（backscatter），而誤判的郵件就再也救不回來。

**白名單**：移出 Spam 時把寄件人寫進 `mailboxes/<id>.json` 的 `spamAllowlist`，
下次直接進收件匣。

**已知不足**：沒有貝氏學習、沒有圖片指紋、沒有外部信譽查詢。這是刻意的——
那些需要額外服務，而這個模組的目標是「擋掉明顯的」且「絕不誤殺」。

---

## 3. mbox 匯出（可攜性）

**做法**：`GET /api/v1/mailboxes/:id/export?folder=inbox`，串流輸出 **mboxrd**
（`From ` 行多一層 `>` 轉義），每批 25 封、總量上限 `EXPORT_MAX_MESSAGES`。

**為什麼是 mboxrd**：mboxo 在「內文引用另一封信」時會損壞，匯入後郵件被截斷。
mboxrd 是唯一能安全往返的變體。

**重建路徑**：沒有 `raw_key` 的舊郵件用 `buildMimeMessage()` 從資料庫欄位重建，
**不含原始簽章**——這正是歸檔要存在的原因。

---

## 4. 發信 provider 抽象

**問題**：上游 `sendEmail(c.env.EMAIL, …)` 直接綁 `send_email` binding。一旦
Cloudflare 公測政策變動、或帳號在免費方案（只能寄給已驗證地址），就沒有退路。

**做法**：新增 `sendVia(env, params)`：

1. 依 `EMAIL_PROVIDER` 選 `cloudflare` 或 `ses`；
2. SES 缺憑證時自動降級為 `cloudflare`；
3. 主供應商失敗時，依序嘗試 `EMAIL_FALLBACK_PROVIDER` 與 `cloudflare`；
4. 兩條路都支援附件、`In-Reply-To`／`References`（SES 走 `buildMimeMessage`）。

**相容性**：`sendEmail(binding, params)` 保留原簽名，只是不再是唯一出口。
**本地開發**：Miniflare 的 `send_email` 實作把郵件寫到暫存檔後回傳 `undefined`，
所以 `sendEmail()` 對 `undefined` 容錯（視為成功、messageId 為空字串），否則本地
每次寄信都會被記錄成失敗。

**SES 呼叫**：`POST /v2/email/outbound-emails`，body 為
`{ FromEmailAddress, Destination:{To/Cc/BccAddresses}, Content:{Raw:{Data:<base64 MIME>}}, ConfigurationSetName? }`，
用 `aws4fetch` 做 SigV4。`SES_ENDPOINT` 可指向本機模擬器。

---

## 5. 大附件外置

**問題**：Email Service 單封上限 25 MiB（含附件），而 binding 以 base64 傳附件，
記憶體膨脹約 33%。接近上限時不是被平台拒收，就是 Worker 先 OOM。

**做法**：送出前計算附件總量，超過 `MAX_ATTACHMENT_BYTES`（預設 20 MiB）就：

1. 逐個寫入 R2 `outbound/<messageId>/<uuid>/<name>`；
2. 產生 `exp` + `sig` 的 HMAC 連結（7 天）；
3. 把連結清單以文字與 HTML 追加到信件末尾，附件欄位清空。

下載路由 `GET /api/v1/public/outbound/:key` 用常數時間比較驗簽，過期回 403。

**注意**：外置只發生在「有 origin 或 `PUBLIC_BASE_URL`」時。沒設定時會保持原本
行為（直接內嵌），因此**正式部署請設定 `PUBLIC_BASE_URL`**。

---

## 6. 時間保真

**問題**：上游 `date: new Date().toISOString()`，用收信時間當郵件時間。對延遲
投遞、備份回復、大量匯入的郵件，時間軸會錯亂，對話串排序也跟著錯。

**做法**：`date` 改用郵件的 `Date` 標頭（解析失敗才退回收信時間），並新增
`received_at` 保存真實到達時間。索引 `(folder_id, received_at DESC)` 供匯出排序。

---

## 6.5 本地綁定模式（`vite.config.ts`）

`@cloudflare/vite-plugin` 預設會開一個 **remote bindings proxy**，需要 `wrangler
login`。在沒有憑證的機器上（CI、臨時伺服器）`npm run dev` 會直接失敗。
新增 `LOCAL_BINDINGS=1` 開關，把 `remoteBindings` 設為 `false`，改用 Miniflare
本地模擬。代價是 Workers AI 綁定在本地不可用（部署後不受影響）。

## 7. UI 小改

- `shared/folders.ts`：`SPAM` 進入 `SYSTEM_FOLDER_IDS`，工具描述補上 `spam`。
- `Sidebar.tsx`：Spam 連結與圖示。
- `email-list.tsx`：Spam 空狀態文案。
- `EmailPanelToolbar.tsx`：Spam 檢視時顯示 **Not spam**（呼叫 `onMove(inbox)`，
  後端 `move` 路由偵測「spam → inbox」即寫白名單）。

---

## 8. 資料庫遷移

`9_add_archival_and_spam_metadata` 新增五欄與一個索引。**沒有**包在 `BEGIN`
裡——Cloudflare 的 DO runtime 禁止 SQL 層交易，遷移器已用
`storage.transactionSync()` 處理。

舊資料的 `received_at` 為 `NULL`，匯出時以 `COALESCE(received_at, date)` 排序，
所以不需要回填。

---

## 回滾方式

每個功能都是獨立的：

| 想關掉 | 做法 |
|---|---|
| 垃圾郵件分流 | `SPAM_ACTION=inbox` |
| 原始郵件歸檔 | `RAW_ARCHIVE=false` |
| 大附件外置 | 不設 `PUBLIC_BASE_URL` 且不帶 `origin` |
| SES | `EMAIL_PROVIDER=cloudflare` |
| 匯出端點 | 移除 `index.ts` 裡那一行 `app.get(.../export, handleExport)` |

資料表欄位是向後相容的（全部可為 `NULL`），不需要回滾遷移。
