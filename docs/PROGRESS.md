# PROGRESS — bằng chứng theo phase

## Phase 0 — Khung dự án ✅ (2026-12-02)

| Hạng mục | Kết quả |
|---|---|
| Repo | `git init`, pnpm 11, TypeScript 5.9 strict (`noUncheckedIndexedAccess`), ESM, tsup, vitest 5 (project `unit`/`integration`), eslint 10 + typescript-eslint, prettier |
| Logger | pino → `~/.csr/logs/csr-YYYYMMDD.log`, không bao giờ ghi stdout; redaction theo key (`accessToken`, `refreshToken`, `authorization`, …) và theo regex (`sk-ant-*`, `tc-*`, `Bearer …`) |
| Config | 5 section (`runtime/accounts/models/routing/context`), zod strict, `schemaVersion: 1`, thứ tự default < global (`~/.csr/config`) < project (`.csr/` gần nhất) < env `CSR_*` < CLI, `csr config explain <key>` cho biết nguồn |
| CLI | `csr --version`, `csr doctor [--json]`, `csr config print|explain|validate|path`, alias `csr --status` → `csr status` |

`csr doctor` trên máy thật:
```
✔ node               v24.21.0
✔ claude             2.1.334 (Claude Code) at ~/.local/bin/claude
✔ teamclaude         1.1.32 (pinned)
· teamclaude config  ~/.csr/teamclaude/teamclaude.json not created yet (created by `csr accounts add`)
· proxy              not running on port 3456
✔ csr home           ~/.csr mode 700
✔ credential env     no API key overrides
· client mode        base-url
```

## Phase 1 — Tích hợp TeamClaude ✅ (phần tự động) · ⏳ kiểm chứng tay với account thật dời sang Phase 2

| Hạng mục | Kết quả |
|---|---|
| Cài đặt | `@karpeleslab/teamclaude@1.1.32` trong `~/.csr/vendor` (`npm install --ignore-scripts --save-exact`), `csr proxy install` |
| Cô lập | TeamClaude chạy với `TEAMCLAUDE_CONFIG=~/.csr/teamclaude/teamclaude.json` và `TEAMCLAUDE_DISABLE_AUTOUPDATE=1`; xóa `TEAMROUTER_CONFIG` kế thừa. Không đụng `~/.config/teamclaude.json`, `~/.claude*`, Keychain |
| Adapter | `start` (detached `server --headless`, pid file, chờ `/teamclaude/status`), `stop` (chỉ kill PID có command line là server TeamClaude đã vendor), `health`, `status`, `quota`, `clientEnv` (base-url / mitm) |
| Launcher | `csr [prompt] [-m model] [--direct] [-- <args claude>]`: spawn `claude` stdio inherit, bỏ `HTTPS_PROXY`/`NODE_EXTRA_CA_CERTS` cũ trong base-url mode, cảnh báo `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`/`CLAUDE_CODE_OAUTH_TOKEN`, trả exit code của claude |

### Phát hiện khi thử nghiệm (đã kiểm chứng)
- `teamclaude server` **từ chối khởi động khi pool rỗng** → CSR báo `No accounts configured…` + gợi ý (exit 3).
- `teamclaude env --no-mitm` in `http://localhost:<port>`; CSR tự dựng `http://127.0.0.1:<port>` để tránh phân giải `::1`.
- State file được TeamClaude ghi cạnh config (`<tên>.state.json`, 0600) → nằm trong `~/.csr/teamclaude/`.

### Lệnh và kết quả
```
$ pnpm typecheck   → tsc --noEmit (0 lỗi)
$ pnpm lint        → eslint . (0 lỗi)
$ pnpm test:all    → Test Files 5 passed (5) · Tests 30 passed (30)
$ pnpm build       → dist/cli.js 39 KB
$ ./dist/cli.js -- --version          → exit 3, "No accounts configured …" (đúng kỳ vọng)
$ ./dist/cli.js --direct -- --version → 2.1.334 (Claude Code), exit 0
```

Integration (TeamClaude 1.1.32 thật + upstream giả lập trên 127.0.0.1, token giả):
| Test | TEST_PLAN | Kết quả |
|---|---|---|
| Pool rỗng → ProxyUnavailableError | — | ✅ |
| Start, health, idempotent, token pool thay token client | #1 | ✅ |
| 429 hết quota 5h → chuyển account, client nhận 200 | #4 | ✅ |
| 429 hết quota 7d → chuyển account | #5 | ✅ |
| Tất cả hết quota → client nhận 429 (policy `notify`) | #6 | ✅ |
| Launcher: env proxy, `CSR_ACTIVE`, bỏ `HTTPS_PROXY` cũ, exit code 7 truyền ra | — | ✅ |
| Stop đúng tiến trình, log không chứa token | — | ✅ |

### Chưa làm / dời lại (ghi rõ)
- **Chạy Claude Code thật qua proxy với account thật**: cần ít nhất một account trong pool ⇒ Phase 2 (`csr accounts add`, bạn tự đăng nhập trên trình duyệt).
- **TD-06** (thứ tự merge `--settings`): chưa cần ở Phase 1 vì launcher chưa inject settings; kiểm chứng ở Phase 4 khi thêm hooks.
- MITM mode mới có code `clientEnv('mitm')`, **chưa có integration test** (mặc định là base-url).
