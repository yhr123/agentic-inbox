# TODO / STATUS — Agentic Inbox 客製化實作

## 目前狀態

- 分支 `main`，HEAD `eec87f1`，fork `yhr123/agentic-inbox`
- CI：install / typecheck / 41 tests / build **全綠**
- 遠端驗證：在 `de.to3.co` 的 `node:22-bookworm` 容器內完成（host 未安裝任何東西）

## 已完成
- [x] 六項缺口：原始郵件歸檔、垃圾郵件分流、mbox 匯出、provider 抽象、大附件、時間保真
- [x] UI：Spam 資料夾、Not spam、空狀態
- [x] 41 個測試（含 `receiveEmail()` 端到端harness：假 R2／DO／Agent）
- [x] `npm run build` 在容器內成功（7.3 MB 產物）
- [x] HTTP 煙霧測試：config／建信箱／匯出／錯簽章 403／not-spam 404／寄信 202／Spam 資料夾
- [x] 文檔：PROJECT、CHANGES、SYNC-UPSTREAM、TESTING、OPERATIONS
- [x] CI 與每週上游同步 workflow
- [x] 修正 CI 抓到的 `@ai-sdk/react` 缺失

## 遠端驗證抓到的兩個真問題（已修）
1. Miniflare 的 `send_email` 回傳 `undefined` → 原本會拋 `TypeError`，被誤判為寄信失敗
2. `vite dev` 預設走遠端綁定代理 → 沒有 wrangler 登入就起不來；已加 `LOCAL_BINDINGS=1`

## 仍未驗證（需要你的帳號）
- [ ] 真實 Email Routing 注入（部署後寄一封即可）
- [ ] 遷移 9 對「已有資料」的 DO 執行
- [ ] mbox 匯出檔在 Thunderbird / `python -m mailbox` 的實際匯入
- [ ] 真實 SES 發信（`SES_ENDPOINT` 已可指模擬器）

操作步驟見 `docs/TESTING.md` 第四節與 `docs/OPERATIONS.md`。
