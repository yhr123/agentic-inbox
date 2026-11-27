# OPERATIONS — 部署、設定與日常運維

## 一、部署前：DNS

| 類型 | 名稱 | 值 | 說明 |
|---|---|---|---|
| MX | `@` | `route1.mx.cloudflare.net`(10) / `route2`(20) / `route3`(30) | 啟用 Email Routing 時自動寫入 |
| TXT | `@` | `v=spf1 include:_spf.mx.cloudflare.net ~all` | 用 SES 發信時再加 `include:amazonses.com` |
| TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:dmarc@你的域名` | 先 `p=none` 觀察兩週，再轉 `quarantine` |
| CNAME | `mail` | 指向 Worker（或直接用 workers.dev） | 網頁入口 |

DKIM 由 Cloudflare／SES 精靈自動寫入，**不要手改**。

## 二、部署

### 一鍵部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/yhr123/agentic-inbox)

部署流程會自動建立 R2、Durable Objects、Workers AI，並詢問 `DOMAINS`。

### 命令列

```bash
npm ci
npx wrangler r2 bucket create agentic-inbox
npx wrangler deploy
```

### 部署後必做

1. **Cloudflare Access**：Worker → Settings → Domains & Routes → 一鍵 Access，
   把彈窗給的 `POLICY_AUD`、`TEAM_DOMAIN` 設成 secret：
   ```bash
   npx wrangler secret put POLICY_AUD
   npx wrangler secret put TEAM_DOMAIN
   ```
   沒設的話 production 會 fail-closed 回 500（這是刻意的）。
2. **Email Routing**：域名 → Email Routing → catch-all → 送到這個 Worker。
3. **建立信箱**：打開網站，建 `me@你的域名`。

## 三、環境變數

| 變數 | 類型 | 預設 | 說明 |
|---|---|---|---|
| `DOMAINS` | var | `example.com` | 允許收信的域名（逗號分隔） |
| `EMAIL_ADDRESSES` | var | `[]` | 限制可建立的信箱；空陣列＝不限制 |
| `EMAIL_PROVIDER` | var | `cloudflare` | `cloudflare` 或 `ses` |
| `EMAIL_FALLBACK_PROVIDER` | var | 空 | 主供應商失敗時的備援 |
| `SPAM_THRESHOLD` | var | `0.5` | 0–1，越高越寬鬆 |
| `SPAM_ACTION` | var | `folder` | 設 `inbox` 可完全關閉分流 |
| `RAW_ARCHIVE` | var | `true` | 是否保存原始 `.eml` |
| `PUBLIC_BASE_URL` | var | 空 | 大附件連結的網址前綴，**正式環境請設** |
| `MAX_ATTACHMENT_BYTES` | var | `20971520` | 超過就改存 R2 給連結 |
| `EXPORT_MAX_MESSAGES` | var | `5000` | 單次匯出上限 |
| `SES_REGION` | var | `us-east-1` | |
| `SES_CONFIGURATION_SET` | var | 空 | 用來接退信／投訴事件 |
| `SES_ENDPOINT` | var | 空 | 指向本機模擬器時使用 |
| `SES_ACCESS_KEY_ID` | **secret** | — | |
| `SES_SECRET_ACCESS_KEY` | **secret** | — | |
| `DOWNLOAD_SECRET` | **secret** | 開發用常數 | **正式環境務必更換** |

```bash
npx wrangler secret put SES_ACCESS_KEY_ID
npx wrangler secret put SES_SECRET_ACCESS_KEY
npx wrangler secret put DOWNLOAD_SECRET      # 例：openssl rand -hex 32
```

## 四、啟用 SES 發信

1. SES → Verified identities → 驗證你的域名（Easy DKIM）。
2. 新帳號在 sandbox：只能寄給已驗證地址、200 封/日、1 封/秒，需申請
   production access 才能對外寄信。
3. SES → SMTP settings → **Create SMTP credentials**（給 Postfix 用；
   Worker 走 API，需要的是 IAM 使用者的 access key）。
4. IAM 權限最小化：`ses:SendEmail`、`ses:SendRawEmail`。
5. 設 `EMAIL_PROVIDER=ses`，重新部署。
6. 建議設 `SES_CONFIGURATION_SET` 並接 SNS，否則退信你不知道。

**退信與投訴**：SES 的 bounce／complaint 會寄到 Return-Path（`amazonses.com`
子域），不會進你的信箱。務必用 configuration set + SNS 收事件。

## 五、備份

| 對象 | 方式 | 頻率 |
|---|---|---|
| 原始郵件 | `GET /api/v1/mailboxes/:id/export?folder=inbox` → mbox | 每月 |
| R2 全部 | `rclone sync r2:agentic-inbox ./backup` | 每月 |
| DO SQLite | SQLite Time Travel（30 天內時間點回復） | 事故時 |

匯出範例：

```bash
curl -H "CF-Access-Jwt-Assertion: $JWT" \
  "https://mail.example.com/api/v1/mailboxes/me@example.com/export" \
  -o backup-$(date +%F).mbox
```

## 六、日常運維

| 情況 | 處理 |
|---|---|
| 收不到信 | 檢查 MX、catch-all 規則、`Activity log`；再看 Worker 日誌有沒有 `EXCEEDED_CPU` |
| 誤判為垃圾 | Spam 資料夾 → **Not spam**（會自動加入白名單） |
| 垃圾信太多 | 調低 `SPAM_THRESHOLD`（例如 0.35），或把 `SPAM_ACTION` 保持 `folder` |
| 寄信被拒 | 檢查 `From` 是否為已驗證身分；SES sandbox 是否未退出 |
| 大附件寄不出 | 確認 `PUBLIC_BASE_URL` 已設；否則附件會留在內嵌路徑並撞 25 MiB |
| 帳號被鎖／想搬家 | 用 mbox 匯出 + R2 `raw/` 目錄，任何 IMAP 服務都能接收 |

## 七、成本（個人量級）

| 項目 | 費用 |
|---|---|
| Workers Paid | \$5/月（含 3,000 封發信） |
| Email Routing 收信 | 免費 |
| R2 | 10 GB 免費額度，無出口費用 |
| SES（若啟用） | \$0.10/千封（新帳號預設 Essentials \$0.16） |

## 八、安全提醒

- Access 是唯一信任邊界：**通過策略的人可存取所有信箱**。多人使用前先想清楚。
- `DOWNLOAD_SECRET` 外流等於所有外置附件可被下載，換 key 會讓舊連結立即失效。
- 不要把 SES 金鑰寫進 `wrangler.jsonc` 或 repo。
