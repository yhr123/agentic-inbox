# TODO — Agentic Inbox 客製化實作

## 已完成
- [x] 辨識 fork（yhr123/agentic-inbox）並 clone，確認與上游同為 `48039bb`
- [x] 六項缺口實作（歸檔、分流、匯出、provider 抽象、大附件、時間保真）+ UI
- [x] `npm run typecheck` 全綠（wrangler types + react-router typegen + tsc）
- [x] 34 個單元測試全綠
- [x] `docs/PROJECT.md`、`CHANGES.md`、`SYNC-UPSTREAM.md`、`TESTING.md`
- [x] 部署按鈕改指 fork、`wrangler.jsonc` 功能開關、README 說明

## Phase 4：CI 與推送（進行中）
- [ ] 撰寫 `docs/OPERATIONS.md`（DNS、Access、SES、備份、疑難排解）
- [ ] 新增 `.github/workflows/ci.yml`（install → typecheck → test → build）
- [ ] 新增 `.github/workflows/sync-upstream.yml`（每週開同步 PR）
- [ ] 分組 commit（feat / test / docs / chore）
- [ ] push 到 `origin main`

## Phase 5：CI 驗證
- [ ] 以 GitHub API 讀取 run 狀態與日誌
- [ ] 修正建置或型別錯誤並重推
- [ ] 確認 CI 綠燈，截取結論
- [ ] 交付摘要（含限制：沙箱 1 GiB 無法本地 build、E2E 未跑）

## 已知限制（交付時要說明）
- [ ] 沙箱 1 GiB 記憶體無法執行 `npm run build` 與 `wrangler dev`
- [ ] `receiveEmail` 端到端、DO 遷移、匯出檔案匯入未經真實環境驗證
- [ ] SES 僅以假 fetch 驗證請求形狀與簽章，未打真實 AWS
