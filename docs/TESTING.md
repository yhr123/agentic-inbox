# TESTING — 測了什麼、沒測什麼、怎麼自己驗

## 一、快速開始

```bash
npm ci
npm test            # 41 個測試，約 1.4 秒
npm run typecheck   # wrangler types + react-router typegen + tsc
npm run build       # 需要 >1.5 GB 記憶體
```

> 本專案的單元測試刻意**不經過** `vite.config.ts`（那裡載入了 Cloudflare Vite
> 外掛，會與 Vitest 的 SSR 設定衝突）。`vitest.config.ts` 是獨立設定。

## 二、覆蓋範圍

| 模組 | 測什麼 | 數量 |
|---|---|---|
| `lib/spam.ts` | 認證結果解析、加權、閾值、白名單、`SPAM_ACTION=inbox` | 12 |
| `lib/mime.ts` + `lib/mbox.ts` | 標頭、RFC 2047 編碼、multipart 結構、CRLF、不洩漏 Bcc、base64 往返、mboxrd 轉義 | 11 |
| `lib/ses.ts` + `lib/outbound.ts` | v2 請求格式、SigV4 標頭、端點覆寫、錯誤傳遞、簽名驗證與過期、附件外置門檻、binding 回傳 undefined | 13 |
| `receiveEmail()`（`tests/unit/receive-email.test.ts`） | 以假 R2／DO／Agent 驅動完整收信路徑：歸檔位元組、`Date` 保真、spam 分流、白名單、信箱不存在、`RAW_ARCHIVE=false` | 5 |

### 幾個測試背後的「文件依據」

| 斷言 | 依據 |
|---|---|
| `POST /v2/email/outbound-emails`，body 為 `{FromEmailAddress, Destination, Content.Raw.Data}` | AWS SES v2 API 參考 |
| `Authorization` 含 `AWS4-HMAC-SHA256`、`/us-east-1/ses/aws4_request` | AWS SigV4 規格 |
| 附件以 base64 傳、訊息上限 25 MiB、收件人上限 50 | Cloudflare Email Service *Limits* |
| 主旨用 `=?UTF-8?B?…?=`、CRLF 結尾 | RFC 2047 / RFC 5322 |
| mbox 以 `From ` 開頭、內文 `>From` 轉義 | mboxrd 慣例 |

## 三、沒測到的部分（以及為什麼）

| 未覆蓋 | 原因 | 建議驗證方式 |
|---|---|---|
| `receiveEmail()` 端到端 | 需要 Cloudflare Email Routing 注入，Miniflare 不模擬 `email()` 觸發 | 部署後寄一封測試信（見下方手冊） |
| DO 遷移與 SQL | 需要 `workerd` 執行環境 | `wrangler dev` 啟動後看 `d1_migrations` |
| 匯出串流的實際檔案 | 同上 | 下載 mbox 後用 `python -m mailbox` 或 Thunderbird 匯入 |
| 前端互動 | 需要瀏覽器 | `npm run dev` 手動點 |

**已知環境限制**：本專案的開發沙箱只有 1 GiB 記憶體，`npm run build` 會被
OOM killer 終止，因此建置驗證請在 CI（GitHub Actions，7 GB）或本機執行。

## 四、手動驗證手冊（部署後 10 分鐘）

1. **收信 + 歸檔**
   ```bash
   npx wrangler r2 object list agentic-inbox --prefix raw/
   ```
   應看到 `raw/<你的信箱>/<uuid>.eml`。下載其中一封，用
   `openssl smime -verify` 或直接在 Gmail 開原信比對 `DKIM-Signature` 是否一致。

2. **垃圾郵件分流**
   用一個沒有 SPF/DKIM 的來源寄信（例如本地 `swaks` 直連 MX 但偽造網域），
   或暫時把 `SPAM_THRESHOLD` 設為 `0`——所有未認證郵件都應進 Spam。

3. **Not spam**
   在 Spam 開啟該信 → 按 **Not spam** → 回到 Inbox；再寄一封同寄件人的信，
   應直接進 Inbox（白名單生效）。可用
   `npx wrangler r2 object get agentic-inbox/mailboxes/<地址>.json` 檢查
   `spamAllowlist`。

4. **匯出**
   ```bash
   curl -H "CF-Access-Jwt-Assertion: $JWT" \
     "https://mail.example.com/api/v1/mailboxes/me@example.com/export?folder=inbox" \
     -o inbox.mbox
   python3 -m mailbox -m inbox.mbox    # 或 Thunderbird「匯入 mbox」
   ```
   應能列出所有郵件，且內文引用其他信的段落沒有被截斷（mboxrd 生效）。

5. **大附件**
   寄一封帶 21 MB 附件的信（`MAX_ATTACHMENT_BYTES` 預設 20 MiB）。預期：
   - 信件成功送出，內文末尾出現下載連結；
   - 點連結可下載（7 天內）；
   - 把連結的 `sig` 改一個字元 → 403。

6. **SES 路徑**
   ```bash
   npx wrangler secret put SES_ACCESS_KEY_ID
   npx wrangler secret put SES_SECRET_ACCESS_KEY
   # 把 EMAIL_PROVIDER 改成 ses 後重新部署
   ```
   寄一封信，在 SES 主控台的 *Sending statistics* 應看到對應的嘗試。

## 五、實測紀錄（2026-11-27）

在 `de.to3.co` 上以 `node:22-bookworm` 容器（未在 host 安裝任何東西）完成：

| 項目 | 結果 |
|---|---|
| `npm ci` | 成功 |
| `npm run build` | **成功**，產物 7.3 MB（`build/client` + `build/server`） |
| `LOCAL_BINDINGS=1 npm run dev` | 5173 啟動，`/api/v1/config` 200 |
| `GET /api/v1/config` | 200，含 `features.spamFilter/rawArchive/provider` |
| `POST /api/v1/mailboxes` | 201 |
| `GET /api/v1/mailboxes/:id/export` | 200，`content-type: application/mbox`，空信箱 0 bytes |
| 錯簽章的 `/api/v1/public/outbound/...` | 403 |
| `/emails/:id/not-spam` 對不存在郵件 | 404 |
| `POST /api/v1/mailboxes/:id/emails` | 202，Miniflare 本地 binding 寫出郵件、無錯誤日誌 |
| 資料夾列表 | 含 `spam` |

兩個由此暴露並已修正的問題：

1. **本地 `send_email` binding 不回傳值**，原本 `result.messageId` 會拋 `TypeError`，
   被當成「寄信失敗」。已改為容忍 `undefined`（正式環境仍會回 messageId）。
2. **`vite dev` 預設開遠端綁定代理**，沒有 wrangler 登入就啟動失敗。已加
   `LOCAL_BINDINGS=1` 開關（`vite.config.ts`），強制 Miniflare 本地模擬。

## 六、用模擬器測 SES（不需要真的 AWS 帳號）

程式已把端點參數化（`SES_ENDPOINT`），所以任何「會回 200 + JSON」的服務都能測。

**選項 A：`aws-emulator`**

```bash
docker run -p 4566:4566 -e SERVICES=ses <aws-emulator image>
# 然後在 .dev.vars 設：
SES_ENDPOINT=http://127.0.0.1:4566
SES_REGION=us-east-1
SES_ACCESS_KEY_ID=test
SES_SECRET_ACCESS_KEY=test
```

**選項 B：`floci.io`** — 同樣是 HTTP 端點，把 `SES_ENDPOINT` 指向它即可。

**注意**：這些模擬器對 SigV4 **未必驗簽**，所以它們只能證明「請求形狀正確」，
不能證明「簽章正確」。簽章正確性由 `tests/unit/ses-outbound.test.ts` 用固定
時鐘與已知金鑰驗證（檢查 `Credential=`、`/ses/aws4_request`、`SignedHeaders=`），
兩者互補。

**選項 C：不用 Docker** — 直接用測試裡的 `fakeFetch` 模式在 Node 起一個
20 行的 `http.createServer`，斷言 method／path／header／body。適合 CI。

## 六、CI

`.github/workflows/ci.yml` 在 push 與 PR 時執行 `npm ci && npm run typecheck
&& npm test && npm run build`。CI 的主要價值就是補上沙箱做不到的 `build`。
