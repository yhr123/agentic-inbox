# TODO — Agentic Inbox 客製化實作

## 狀態：完成並已推送

- 分支：`main`，HEAD `12694ac`，fork `yhr123/agentic-inbox`
- CI：<https://github.com/yhr123/agentic-inbox/actions/runs/46010991322> — **success**
  （install / typecheck / test / build 全部通過）

## 已完成
- [x] 辨識 fork、clone、確認與上游同為 `48039bb`
- [x] 六項缺口：原始郵件歸檔、垃圾郵件分流、mbox 匯出、provider 抽象、大附件、時間保真
- [x] UI：Spam 資料夾、Not spam 動作、空狀態
- [x] `npm run typecheck` 全綠（本機）
- [x] 34 個單元測試全綠（本機 + CI）
- [x] `npm run build` 綠燈（CI，因為本機沙箱只有 1 GiB）
- [x] 文檔：`docs/PROJECT.md`、`CHANGES.md`、`SYNC-UPSTREAM.md`、`TESTING.md`、`OPERATIONS.md`
- [x] 部署按鈕指向 fork、README 說明、`wrangler.jsonc` 功能開關
- [x] CI 與每週上游同步 workflow
- [x] 修正 `@ai-sdk/react` 未宣告導致的建置失敗（legacy-peer-deps 副作用）

## 尚未驗證（需要真實環境）
- [ ] `receiveEmail` 端到端（Email Routing 注入）
- [ ] Durable Object 遷移 9 在既有資料上的行為
- [ ] mbox 匯出檔實際匯入 Thunderbird / `python -m mailbox`
- [ ] 對真實 SES 的發信（目前只驗證請求形狀與 SigV4 標頭）
- [ ] `wrangler dev` 本地執行（沙箱記憶體不足）

以上步驟的具體操作寫在 `docs/TESTING.md` 第四節。
