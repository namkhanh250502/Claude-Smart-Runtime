# CLAUDE.md — Claude Smart Runtime (`csr`)

Trả lời người dùng bằng tiếng Việt. Tài liệu trong `docs/` viết tiếng Việt; code, comment, message lỗi và output CLI viết tiếng Anh.

## Hệ thống là gì

`csr` là CLI chạy **Claude Code** qua một pool nhiều tài khoản Claude của chính người dùng. Khi một tài khoản hết quota, request tự chuyển sang tài khoản khác mà session không bị gián đoạn.

```
csr ──spawn──► claude ──ANTHROPIC_BASE_URL──► TeamClaude (127.0.0.1:3456) ──token account được chọn──► api.anthropic.com
```

- **TeamClaude** (`@karpeleslab/teamclaude`, pin **1.1.32**, MIT) là proxy + account pool. CSR **không fork, không viết proxy mới** (TD-01). Nó được cài vào `~/.csr/vendor` bằng `csr proxy install`, chạy với `TEAMCLAUDE_CONFIG=~/.csr/teamclaude/teamclaude.json` và `TEAMCLAUDE_DISABLE_AUTOUPDATE=1`.
- **CSR** là lớp điều phối mỏng: launcher, quản lý account (bọc CLI TeamClaude), config, doctor. Các phase sau thêm quota, session registry, model router, context optimizer, usage tracker.
- Mặc định **base-URL mode** (chỉ đặt `ANTHROPIC_BASE_URL`), không MITM (TD-05).

Đọc thêm khi cần: `docs/USAGE.md`, `docs/INSTALL_MACOS.md`, `docs/ARCHITECTURE.md` (module, nguyên tắc), `docs/TECHNICAL_DECISIONS.md` (TD-01…TD-11), `docs/IMPLEMENTATION_PLAN.md` (phase + DoD), `docs/PROGRESS.md` (bằng chứng từng phase), `docs/CONFIGURATION.md`, `docs/TEST_PLAN.md`, `docs/RESEARCH.md`.

## Trạng thái

- Phase 0 (khung dự án) ✅ · Phase 1 (tích hợp TeamClaude, launcher) ✅
- Phase 2 (quản lý account: `csr accounts …`) ✅ phần tự động; ⏳ còn kiểm chứng với ≥2 account thật (người dùng tự đăng nhập trên trình duyệt).
- Phase 3 (rotation settings, `csr quota`/`status`, switch events) ✅ với mock.
- Phase 4 (session registry SQLite, `csr resume`/`sessions`, hooks, tool ledger) ✅ — e2e với Claude Code thật qua upstream giả lập.
- Phase 5 (model router: rule VI/EN + LLM classifier opt-in qua `claude -p`, `--fallback-model`, subagent `csr-*`, hint `UserPromptSubmit`, `csr route`) ✅.
- Phase 6 (context optimizer: PreCompact template + anchors, re-inject sau auto-compact, `autoCompactPct`, statusline opt-in, advisory Read lớn, `csr doctor context`) ✅ với Claude Code thật + mock API; ⏳ đo token trên session thật.
- Phase 7 (usage: transcript → `usage_events` qua hook Stop/SessionEnd, snapshot statusline, lịch sử theo account của TeamClaude opt-in, `csr usage`) ✅ với Claude Code thật + mock API + TeamClaude thật.
- Phase 8 (alias cờ, `csr uninstall [--purge]`, TEST #17 MCP/skills sau khi đổi account, `docs/INSTALL_MACOS.md`, `docs/USAGE.md`) ✅.
- Còn ⏳: kiểm chứng với account thật (Phase 2), đo token compact trên session thật (Phase 6).
- Luôn kiểm tra `docs/PROGRESS.md` để biết trạng thái mới nhất trước khi bắt đầu phase mới.

## Cấu trúc code

```
src/
  cli/bin.ts, cli/program.ts   # Commander: csr [prompt], doctor, config, proxy, accounts, switch, status
  cli/completion.ts            # Tab zsh: `csr completion zsh` + `csr __complete` đi theo cây Commander
  context.ts                   # nối các module cho một lần gọi CLI (AppContext)
  config/schema.ts             # zod strict, 5 section: runtime/accounts/models/routing/context
  config/manager.ts            # gộp default < global (~/.csr/config) < project (.csr/) < env CSR_* < CLI
  adapters/teamclaude.ts       # install/start/stop/health/status/quota/clientEnv, readAccounts, runCli
  accounts/manager.ts          # AccountManager: ensureProxy, list/add/relogin/disable/enable/priority/remove/import/switch
  accounts/metadata.ts         # allowlist metadata (không token), snapshot backup, siết quyền file
  accounts/format.ts           # bảng `csr accounts`, mô tả thay đổi
  accounts/settings.ts         # rotation settings: accounts.yaml ↔ TeamClaude (diff, startup-only keys)
  quota/quota.ts               # parse /teamclaude/quota, bảng `csr quota`
  quota/switch-events.ts       # poll /teamclaude/status khi session chạy → bảng switch_events
  store/db.ts                  # ~/.csr/csr.db: node:sqlite, WAL, busy_timeout, migration theo user_version
  session/registry.ts          # bảng sessions: create/find/last/markExited/reconcile (crash)
  session/ledger.ts            # tool_ledger: chỉ lưu sha256(tool+input), không lưu input
  session/runner.ts            # chạy claude: --session-id/--resume, --settings, CSR_SESSION_ID, đánh dấu exit
  session/settings.ts          # sinh ~/.csr/sessions/<id>/settings.json (hooks), shellQuote
  session/transcript.ts        # tìm JSONL của Claude Code (chỉ đọc)
  hooks/handler.ts             # xử lý `csr hook <event>`; fail-open
  router/rules.ts              # classifier rule có trọng số (pattern viết không dấu, so với prompt đã fold)
  router/llm.ts                # LLM classifier: `claude -p --json-schema`, runner inject được, cache route_cache
  router/router.ts             # policy: override > taskOverrides > default project > classifier > default
  router/{agents,hints,launch}.ts # subagent csr-quick/worker/deep, hint UserPromptSubmit, nối vào lần chạy
  optimizer/template.ts        # PreCompact template (Hermes), cap 10k ký tự
  optimizer/anchors.ts         # trích anchors từ transcript (yêu cầu, file, lỗi, usage), đã redact
  optimizer/hooks.ts           # pre/post-compact, re-inject khi SessionStart(compact) chỉ sau auto, đo token sau, advisory Read
  optimizer/logs.ts            # bảng compact_events (token trước/sau) và read_log (sha256 đường dẫn)
  optimizer/{statusline,doctor-context}.ts # `csr statusline`, `csr doctor context` (chỉ đọc)
  usage/tracker.ts             # đọc usage từ transcript (offset, khử trùng theo message id, subagents), snapshot statusline
  usage/report.ts              # tổng hợp theo model/ngày/session + account (TeamClaude /teamclaude/usage), `csr usage`
  uninstall/uninstall.ts       # chỉ xoá mục CSR biết tên trong CSR_HOME; từ chối HOME, /, ~/.claude
  launcher/launcher.ts         # spawn claude, stdio inherit, env proxy, exit code
  doctor/doctor.ts             # kiểm tra môi trường (chỉ đọc)
  logging/{logger,redact}.ts   # pino → ~/.csr/logs, redaction token
  paths.ts, errors.ts, version.ts
test/fixtures/router-*.json    # golden set (112) + held-out (64, viết độc lập với rule): accuracy ≥ 85%
test/unit/                     # không cần TeamClaude
test/integration/              # TeamClaude thật + mock upstream (test/helpers), token giả, chỉ 127.0.0.1
test/helpers/mock-mcp-server.mjs # MCP server stdio tối giản cho e2e (TEST #17)
```

## Lệnh

```bash
pnpm install && pnpm build    # build → dist/cli.js (csr chưa có trong PATH: dùng node dist/cli.js)
pnpm typecheck | pnpm lint | pnpm test (unit) | pnpm test:integration | pnpm test:e2e | pnpm test:all
pnpm check                    # typecheck + lint + toàn bộ test — phải xanh trước khi báo xong
pnpm exec prettier --write <files>
```

Integration/e2e tự build `dist/` trước (hook gọi `node dist/cli.js hook …`). E2E chạy `claude` thật với HOME/CLAUDE_CONFIG_DIR tạm, API key giả và upstream giả lập (`test/helpers/mock-claude-api.ts`); mock ghi lại mọi credential lạ và test fail nếu có. Thiếu `claude` thì e2e bị skip. Integration test cần TeamClaude đã vendor (`~/.csr/vendor` hoặc `CSR_TEST_VENDOR_DIR`); thiếu thì bị skip, không phải pass.

## Bất biến (không được phá)

1. **Không bao giờ đọc, in, log hay lưu token.** Metadata account lấy qua allowlist (`toAccountInfos`). Output của TeamClaude phải qua `redactString`. Test phải kiểm tra không lộ `sk-ant`.
2. **Không đụng** `~/.claude`, `~/.claude.json`, Keychain của Claude Code, `~/.config/teamclaude.json`. Mọi file của CSR nằm trong `~/.csr` (đổi được bằng `CSR_HOME`). Hook/settings sau này inject theo từng lần chạy (`--settings`), không sửa file global.
3. **Config project (`.csr/` trong repo) không được đặt** `runtime.claudeBin`, `runtime.teamclaude.*`, `accounts.allowImport` (`PROJECT_FORBIDDEN_KEYS`). Thêm khoá nhạy cảm mới thì thêm vào danh sách đó. `configPath` phải tuyệt đối hoặc `~/`.
4. **Thay đổi pool account và thiết lập TeamClaude đi qua CLI TeamClaude**, hoặc `atomicConfigUpdate` của TeamClaude (`adapter.updateStartupSettings`, chỉ khoá trong allowlist) khi không có lệnh CLI. Không tự sửa `teamclaude.json`. Trước thay đổi: snapshot metadata vào `~/.csr/backups`; sau thay đổi: thư mục 700, file 600.
5. **Không retry, không rewrite request, không sửa transcript** ở tầng CSR (TD-07). Hook/statusline của CSR phải fail-open: `csr hook` luôn exit 0, không nạp config, lỗi chỉ ghi log. Ledger chỉ lưu hash, không lưu input tool.
6. `teamclaude import` bị chặn (dùng chung refresh token với Claude Code). Không dùng `sx`, extra usage, auto-redeem, warmup, callback.net (TD-09). Proxy chỉ bind 127.0.0.1 (TD-10).
7. Các bước có ⚠️ trong `IMPLEMENTATION_PLAN.md` (đụng OAuth credentials, ghi config TeamClaude, đổi kiến trúc) phải hỏi người dùng trước.

## Definition of Done mỗi phase

`pnpm check` xanh · integration test liên quan xanh (không bị skip) · không regression · cập nhật docs · ghi bằng chứng (lệnh + kết quả thật) vào `docs/PROGRESS.md`. Không đánh dấu ✅ khi thiếu bằng chứng; phần cần người dùng làm thì ghi ⏳ và nói rõ.

## Git

- **Commit message chỉ có một dòng title.** Không có body, không có dòng trống phía sau, không có trailer (kể cả `Co-Authored-By`). Ví dụ: `git commit -m "Add csr accounts commands wrapping TeamClaude"`.
- Title tiếng Anh, thể mệnh lệnh, ≤ 72 ký tự.
- Chỉ commit/push khi người dùng yêu cầu. Không commit `.idea/`, `.env`, `teamclaude*.json`, `*.pem`, `*.key`, `.csr/`.
- Remote: `origin` → `github.com/namkhanh250502/Claude-Smart-Runtime`, nhánh `main`.
