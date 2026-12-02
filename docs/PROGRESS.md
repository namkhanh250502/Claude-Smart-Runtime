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

## Phase 2 — Quản lý nhiều OAuth accounts ✅ (phần tự động, 2026-12-02) · ⏳ kiểm chứng với account thật

| Hạng mục | Kết quả |
|---|---|
| Lệnh | `csr accounts [list] [--json]`, `add [--name] [--paste]`, `relogin <name>`, `disable|enable <name>`, `priority <name> <n>|--first|--last`, `remove <name> [-y]`, `import` (bị chặn) |
| Bọc TeamClaude | `login --oauth` / `login --token` (stdio inherit), `disable`, `enable`, `priority`, `remove`; TeamClaude tự ghi config dưới lock của nó và báo proxy đang chạy reload |
| Đọc danh sách | Đọc trực tiếp config TeamClaude theo **allowlist** trường (tên, loại, plan, priority, disabled, cordoned, org…); không bao giờ đọc ra token/apiKey/routing URL. Không dùng `teamclaude accounts` vì lệnh đó refresh token và gọi API profile. Khi proxy chạy, ghép thêm status/quota 5h/7d/sessions từ `/teamclaude/status` |
| Backup | Trước mỗi thay đổi: snapshot metadata (không token) `~/.csr/backups/accounts-<thời điểm>-<hành động>.json`, mode 600, giữ 20 bản mới nhất |
| Quyền file | Sau mỗi thay đổi: thư mục `~/.csr/teamclaude` → 700, `teamclaude.json` và `teamclaude.*.json` → 600 (báo lại nếu phải sửa) |
| Chặn import | `csr accounts import` từ chối (exit 5) trừ khi `accounts.allowImport: true` — dùng chung refresh token với Claude Code sẽ làm một bên bị đăng xuất |
| An toàn đầu vào | Tên account được kiểm tra trước khi gọi TeamClaude (không snapshot, không gọi CLI khi sai tên); `add`/`relogin` yêu cầu TTY; `remove` hỏi xác nhận (hoặc `-y`) |

### Lệnh và kết quả
```
$ pnpm check   → typecheck 0 lỗi · lint 0 lỗi · Test Files 7 passed (7) · Tests 45 passed (45)
$ csr accounts                      → "No accounts in the pool. Add one with: csr accounts add" (exit 0)
$ csr accounts list --json          → [] (exit 0)
$ csr accounts import               → từ chối, giải thích rủi ro (exit 5)
$ csr accounts disable x            → No account named "x" (exit 5)
$ csr accounts priority x 2 --first → "Give exactly one of…" (exit 2)
$ csr accounts add  (stdin không phải TTY) → "needs an interactive terminal" (exit 2)
```
Các lệnh trên không tạo file nào trong `~/.csr` (đã kiểm tra `~/.csr/teamclaude`, `~/.csr/backups` không tồn tại).

Integration mới (TeamClaude 1.1.32 thật, token giả, upstream giả lập):
| Test | Kết quả |
|---|---|
| disable → config + proxy đang chạy đều thấy `disabled`; enable (tên khác hoa/thường) | ✅ |
| priority theo số và `--last` | ✅ |
| remove: snapshot có tên account, không có token; config vẫn 600; output không chứa token | ✅ |
| Tên không tồn tại: lỗi trước khi gọi TeamClaude, không tạo backup | ✅ |

### Chưa làm (cần người dùng)
- **DoD còn lại**: người dùng chạy `csr accounts add` cho ≥2 account thật, kiểm tra `csr accounts` và `csr` qua proxy, rồi xác nhận `claude` thường (login gốc) vẫn chạy.
- Ưu tiên âm (`priority <name> -1`) chưa nhận được qua CLI (commander hiểu `-1` là option); dùng `--first`.

### Security review Phase 2 (2026-12-02)
| Phát hiện | Mức | Sửa |
|---|---|---|
| Config `.csr/` của repo đặt được `runtime.teamclaude.configPath` ⇒ `csr accounts add` ghi token OAuth vào đường dẫn repo chọn (và chmod 700 thư mục đó) | Trung bình (mới ở Phase 2) | `runtime.teamclaude.*` bị bỏ qua khi đến từ config project (cảnh báo); `configPath` phải tuyệt đối hoặc `~/` |
| Config `.csr/` của repo đặt được `runtime.claudeBin` ⇒ gõ `csr` trong repo là chạy chương trình của repo | Cao (có từ Phase 1) | `runtime.claudeBin` bị bỏ qua khi đến từ config project |
| Config `.csr/` của repo bật được `accounts.allowImport` | Thấp | Bị bỏ qua khi đến từ config project |

Kiểm chứng: 3 unit test mới trong `test/unit/config.test.ts`; chạy lại repo giả lập → `config path` trỏ về `~/.csr/teamclaude/teamclaude.json`, `claudeBin` = `claude` (default), `allowImport` = false, kèm 3 cảnh báo. `pnpm check` → 48/48 test xanh.
