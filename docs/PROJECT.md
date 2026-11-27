# PROJECT — 這個倉庫是什麼

> 給下一個接手的人（或下一次的 AI 助手）看的說明。先讀這一頁，再讀
> [`CHANGES.md`](./CHANGES.md) 與 [`SYNC-UPSTREAM.md`](./SYNC-UPSTREAM.md)。

## 一、定位

這是 [`cloudflare/agentic-inbox`](https://github.com/cloudflare/agentic-inbox)
的**薄殼分叉**。上游提供一個跑在 Cloudflare Workers 上的網頁郵件：Email
Routing 收信、Durable Object（SQLite）存放、R2 存附件、Cloudflare Access
做認證、內建 AI 代理與 MCP 端點。

本分叉**沒有重寫它**，只補了六個在真實使用下會痛的地方：

| # | 缺口 | 本分叉的做法 |
|---|---|---|
| 1 | 原始郵件沒有保存，失去 DKIM 簽章與可遷移性 | 每封入站信原樣存 R2 `raw/<mailbox>/<id>.eml` |
| 2 | 垃圾郵件沒有分流，`spam` 資料夾形同裝飾 | 依 `Authentication-Results` 加權評分，超閾值進 Spam |
| 3 | 沒有備份出口 | `GET /api/v1/mailboxes/:id/export` 串流 mboxrd |
| 4 | 發信綁死 Cloudflare，不能切 SES | `sendVia()` provider 抽象 + SigV4 直呼 SES v2 |
| 5 | 大附件會撞上 25 MiB 上限 | 超過門檻改存 R2，信中放 7 天簽名連結 |
| 6 | 郵件時間用收信時間，排序會錯 | 改用郵件 `Date` 標頭，另存 `received_at` |

另有一個小修：把 `Spam` 加進側邊欄與工具描述，並在工具列加「Not spam」
（移回收件匣時自動把寄件人加入白名單）。

## 二、請求流

```
寄件人 ──MX──▶ Cloudflare Email Routing ──▶ Worker `email()`（workers/app.ts → workers/index.ts:receiveEmail）
                                              │
                                              ├─ postal-mime 解析
                                              ├─ classifyInbound()          → inbox | spam
                                              ├─ R2 put raw/<mailbox>/<id>.eml
                                              ├─ DO createEmail(folder, meta, attachments)
                                              └─ R2 put attachments/<id>/<attId>/<name>

瀏覽器 ──Access JWT──▶ Hono API ──▶ MailboxDO（SQLite）
                          │
                          └─ POST 寄信 ──▶ sendVia()
                                            ├─ externalizeAttachments()（> 20 MiB → R2 + 簽名連結）
                                            ├─ provider=cloudflare → env.EMAIL.send()
                                            └─ provider=ses        → SigV4 → /v2/email/outbound-emails
```

## 三、資料模型

`MailboxDO` 內兩張主表（`workers/db/schema.ts`）：

- `emails`：上游欄位 + **`raw_key`、`received_at`、`spam_score`、`auth_result`、`spam_reasons`**
- `attachments`：指向 R2 `attachments/<emailId>/<attId>/<filename>`

R2 佈局：

| 前綴 | 內容 | 由誰寫入 |
|---|---|---|
| `mailboxes/<address>.json` | 信箱設定（含 `spamAllowlist`） | 上游 + `lib/settings.ts` |
| `attachments/<emailId>/...` | 附件 | 上游 |
| `raw/<mailbox>/<id>.eml` | **原始 RFC822** | `receiveEmail` |
| `outbound/<messageId>/...` | 因過大而被外置的寄件附件 | `lib/outbound.ts` |

`raw/` 與 `outbound/` 是本分叉新增的；前綴刻意不與上游重疊，避免同步時互踩。

## 四、新增檔案（上游沒有的，衝突機率為零）

```
workers/lib/config.ts      環境變數 → 型別化設定（含預設值）
workers/lib/spam.ts        入站評分（純函式，可單測）
workers/lib/mime.ts        RFC5322 組裝（SES raw 與匯出重建用）
workers/lib/mbox.ts        mboxrd 序列化
workers/lib/ses.ts         SES v2 SendEmail + SigV4（端點可覆寫）
workers/lib/outbound.ts    大附件外置 + HMAC 簽名下載
workers/lib/settings.ts    信箱設定讀寫 + 寄件人白名單
workers/routes/local.ts    /export 與 /public/outbound 路由
tests/unit/*.test.ts       41 個測試（含 receiveEmail 整合測試）
vitest.config.ts           獨立於 vite.config.ts（避免 Cloudflare 外掛）
docs/*                     本目錄
```

## 五、改到的上游檔案（同步時要看的只有這些）

| 檔案 | 改動性質 | 是否為 `[SEAM]` |
|---|---|---|
| `workers/index.ts` | 收信分流／歸檔／時間保真、3 條新路由、move 白名單 | **是（主要熱點）** |
| `workers/email-sender.ts` | 加入 `sendVia()` 與 SES 分支，`sendEmail()` 保留 | 是 |
| `workers/durableObject/index.ts` | `EmailData` 新欄位、`createEmail` 寫入、`listEmailsForExport` | 是 |
| `workers/db/schema.ts` | 5 個新欄位 | 否 |
| `workers/durableObject/migrations.ts` | 遷移 9（新增欄位與索引） | 否 |
| `workers/routes/reply-forward.ts` | `sendEmail` → `sendVia`（2 處） | 否 |
| `shared/folders.ts` | Spam 進入 `SYSTEM_FOLDER_IDS` 與工具描述 | 否 |
| `app/...`（3 個檔） | 側邊欄、空狀態、Not spam 按鈕 | 否 |
| `wrangler.jsonc` / `package.json` / `README.md` | 變數、依賴、部署按鈕 | 否 |
| `vite.config.ts` | `LOCAL_BINDINGS=1` 時關閉遠端綁定代理 | 低 |

`[SEAM]` 的意思是：**衝突幾乎一定出現在這裡**，同步時先看這幾個 commit。

## 六、不變式（改動時請維持）

1. **`raw` 只能被消費一次。** `receiveEmail` 先用 `streamToArrayBuffer` 取得
   `rawEmail`，之後所有用途都用這個 buffer，禁止再讀 `event.raw`。
2. **歸檔先於解析失敗。** 目前歸檔在解析成功後執行；若你需要「連解析失敗的信
   也留副本」，把 `BUCKET.put` 移到 `new PostalMime().parse()` 之前。
3. **寄件人白名單只由使用者動作寫入**（移出 Spam），不由評分模組自動寫。
4. **SES 憑證只從 secret 讀**，`wrangler.jsonc` 裡永不出現金鑰。
5. **`sendVia()` 是唯一出口。** 新增寄信路徑時不要再直接呼叫 `env.EMAIL.send()`，
   否則大附件與 provider 切換會失效。

## 七、已知限制

- 沒有 IMAP／POP3（上游架構決定）。
- 全文搜尋仍是 SQL `LIKE`，未用 FTS5；信箱很大時會變慢。
- 匯出時，**沒有 `raw_key` 的舊郵件會被重建**，重建版不含原始 DKIM 簽章。
- `spam_score` 是 REAL 欄位，存 0–1 的分數（小數兩位）。
- Cloudflare Email Sending 仍為公測；`EMAIL_PROVIDER=ses` 是主要的避險路徑。
