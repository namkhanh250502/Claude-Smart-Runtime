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

## Phase 3 — Automatic rotation + Quota ✅ (mock, 2026-12-02)

Quyết định của người dùng (⚠️ ghi config TeamClaude): khoá không có lệnh CLI được ghi bằng `atomicConfigUpdate` của TeamClaude (process `csr` không đọc token); priority chỉ đặt bằng `csr accounts priority` (bỏ `accounts.priorities`).

| Hạng mục | Kết quả |
|---|---|
| Đồng bộ thiết lập | `accounts.yaml` (`switchThreshold`, `distributeSessions` off/on/adaptive/load, `persistSessionAffinity`, `holdSeconds`) + `runtime.onAllExhausted` → config TeamClaude. Chỉ ghi khi khác; snapshot giá trị cũ vào `~/.csr/backups/settings-*.json`. `threshold`/`distribute` qua CLI TeamClaude (proxy đang chạy reload ngay); `holdSeconds`/`persistSessionAffinity` qua `atomicConfigUpdate` (lock + ghi atomic của TeamClaude, allowlist 2 khoá) |
| Khi nào đồng bộ | Mỗi lần `ensureProxy` (trước khi start proxy ⇒ khoá startup-only có hiệu lực ngay); proxy đang chạy mà khoá startup-only đổi ⇒ cảnh báo `csr proxy restart` |
| Lệnh mới | `csr proxy sync [--dry-run]`, `csr proxy restart`, `csr quota [--json]`; `csr status [--json]` viết lại: proxy, account hiện tại, thiết lập rotation, thay đổi đang chờ, bảng account, 5 lần đổi account gần nhất |
| Switch events | Trong lúc `claude` chạy qua proxy, `csr` poll `/teamclaude/status` mỗi `runtime.statusPollMs` (5000 ms), ghi mỗi lần `currentAccount` đổi vào `~/.csr/events/switch-events.jsonl` (600; tên account, trạng thái/quota account bị rời; không token). Bỏ trùng khi 2 session cùng thấy một lần đổi (< 60 s). Fail-open: poll lỗi thì bỏ qua, timer không giữ process |
| Quota | Đọc `/teamclaude/quota` (5h, 7d, 7d Sonnet, reset); trường thiếu hiển thị `—`, không suy diễn |

### Lệnh và kết quả
```
$ pnpm check   → typecheck 0 lỗi · lint 0 lỗi · Test Files 9 passed (9) · Tests 67 passed (67)
$ csr status   → "proxy: not running … rotation: threshold 98% · distribute off · all spent: notify (429 at once) · affinity kept across restarts"
$ csr quota    → "proxy not running … `csr proxy start`" (exit 3)
$ csr proxy sync → "No TeamClaude config yet: settings are applied when the proxy first starts" (pool rỗng)
```

Integration (`test/integration/rotation.test.ts`, TeamClaude 1.1.32 thật, token giả, upstream giả lập):
| Test | TEST_PLAN | Kết quả |
|---|---|---|
| Sync 4 khoá vào config TeamClaude; dry-run không ghi; account/token giữ nguyên; idempotent; snapshot không chứa token | — | ✅ |
| Proxy đang chạy: threshold có hiệu lực ngay (`status.switchThreshold` = 0.75); khoá startup-only ⇒ `restartNeeded` + cảnh báo | — | ✅ |
| 3 account priority 0/1/2: 3 session đều ở account ưu tiên; `distribute on` + cùng priority: 6 session dùng ≥ 2 account | #2 | ✅ |
| Rate limit ngắn (retry-after 2s): client nhận 200, < 60 s | #3 | ✅ |
| 5xx overloaded: chuyển sang account khác, client nhận 200 | — | ✅ |
| Hết quota 5h ⇒ xoay; switch event +1 (`acct-a → acct-b`, `fromUtil5h: 1`); quota per account đúng | #4 | ✅ |
| Hết quota 7d: không quay lại account đó trước reset dù upstream đã trả ok | #5 | ✅ |
| Tất cả hết quota, `hold` 20 s, reset sau 3 s ⇒ client nhận 200 sau khi chờ | #6 (hold) | ✅ |
| (Phase 1) Tất cả hết quota, `notify` ⇒ 429 | #6 (notify) | ✅ |
| (Phase 1) 1 account bình thường | #1 | ✅ |

### Giới hạn (ghi rõ)
- **TEST #7 phía proxy không kiểm thử được offline**: TeamClaude 1.1.32 cố định endpoint refresh `https://platform.claude.com/v1/oauth/token` (không có biến cấu hình), nên test refresh sẽ gửi token giả ra Internet — trái quy tắc test. Đã kiểm thử phía CSR: account `error` ⇒ bảng hiển thị lý do và `csr accounts relogin <tên>` (unit). Kiểm chứng thực tế khi có account thật.
- `currentAccount` là của cả proxy, không theo từng session; switch events phản ánh account proxy đang ưu tiên. Ghi theo session ở Phase 4 (SQLite + hooks).
- Một lần đổi diễn ra và quay lại giữa hai lần poll (5 s) có thể không được ghi.

## Phase 4 — Session continuity ✅ (2026-12-02)

Quyết định của người dùng (TD-08): SQLite dùng `node:sqlite` có sẵn ⇒ yêu cầu Node ≥ 22.13 (`package.json` engines, `csr doctor`).

| Hạng mục | Kết quả |
|---|---|
| `csr.db` | `~/.csr/csr.db` (600), WAL, `busy_timeout` 5 s, migration theo `user_version` trong `BEGIN IMMEDIATE`; bảng `sessions`, `tool_ledger`, `switch_events` (switch events chuyển từ JSONL sang đây). Từ chối db của bản csr mới hơn |
| Registry | Mỗi `csr` sinh UUID, truyền `claude --session-id`; trạng thái running/exited/crashed, exit code/signal, pid, số lượt (Stop hook), account cuối (status proxy). `/clear` ⇒ SessionStart cập nhật `claude_session_id`. Session `running` mà process csr đã mất ⇒ `crashed` (reconcile mỗi lần chạy) |
| Resume | `csr resume [id|prefix|tên] [--last] [-m] [--direct] [-- args]` ⇒ `claude --resume <id>` trong đúng `cwd`, model cũ (hoặc override). Lỗi rõ khi: không có session, id mơ hồ, session đang chạy (process sống), thư mục không còn, Claude Code không có transcript |
| Hooks (TD-06) | `~/.csr/sessions/<id>/settings.json` truyền bằng `--settings`; 5 hook gọi `csr hook <event>` (path quote an toàn cho dấu cách và `'`). `csr hook` không nạp config, luôn exit 0, lỗi chỉ ghi log |
| Ledger | PostToolUse ghi `sha256(tool + input)` cho Bash/Write/Edit/MultiEdit/NotebookEdit/`mcp__*` (bỏ `description`/`timeout` của Bash); không lưu input. PreToolUse: cùng hash đã chạy trong `repeatWarnMinutes` (30) cùng session ⇒ `additionalContext` nhắc model, không chặn, không tự chạy lại |
| `csr sessions` | Bảng ID / trạng thái / lần cuối / số lượt / model / account / thư mục; `--all`, `--json` |
| Doctor | Node ≥ 22.13; `csr.db` mode 600 |

### Kiểm chứng TD-06 trên Claude Code 2.1.334 (không dùng account thật)
`claude -p` với `HOME`/`CLAUDE_CONFIG_DIR` tạm, `ANTHROPIC_API_KEY` giả, `ANTHROPIC_BASE_URL` → server giả lập 127.0.0.1. Đã xác nhận mock chỉ nhận `x-api-key` giả, không có header `Authorization` (Keychain không bị dùng).
- Hook trong `--settings` và hook trong `~/.claude/settings.json` (của "người dùng") **đều chạy**.
- `additionalContext` của PreToolUse xuất hiện trong request kế tiếp gửi lên API (model nhận được).
- `--session-id` được giữ; transcript ở `<config>/projects/<cwd, ký tự không phải chữ/số → '-'>/<id>.jsonl`.

### Lỗi phát hiện nhờ test và đã sửa
- tsup bỏ tiền tố `node:` ⇒ `dist/cli.js` import gói `sqlite` không tồn tại, **toàn bộ CLI build hỏng** (unit test chạy source nên không thấy). Sửa: `removeNodeProtocol: false`; integration/e2e giờ build trước và chạy `dist/`.
- `csr hook` thoát 1 khi không tạo được thư mục log (logger tạo ngoài `try`). Sửa: fail-open hoàn toàn.
- `csr resume --direct` bị lệnh gốc "nuốt" `--direct` ⇒ resume cố khởi động proxy. Sửa: `enablePositionalOptions()`.

### Lệnh và kết quả
```
$ pnpm check   → typecheck 0 lỗi · lint 0 lỗi · Test Files 12 passed (12) · Tests 97 passed (97)  (~46 s, gồm e2e)
$ csr sessions → "No sessions yet. Start one with: csr"
$ csr resume   → "No csr session to resume yet." (exit 6)
$ csr doctor   → ✔ csr.db ~/.csr/csr.db mode 600
```

| Test | TEST_PLAN | Loại | Kết quả |
|---|---|---|---|
| Proxy restart: request đang bay bị cắt, client retry thành công; 4 session giữ đúng account sau restart (`persistSessionAffinity`) | #8 | Int (TeamClaude thật) | ✅ |
| `csr --direct -- -p …` ⇒ session `exited`, turns 1, có transcript; `csr resume --last` chạy từ thư mục khác ⇒ quay về đúng cwd, cùng session id, request chứa hội thoại cũ, turns 2 | #9, #10 | E2E (Claude Code thật) | ✅ |
| `csr resume zzzz` ⇒ "No session matches" (exit 6); session không có transcript ⇒ lỗi rõ | #10 | E2E + Unit | ✅ |
| 2 session × 15 lần (PostToolUse + Stop) = 60 process hook song song: không lỗi lock, ledger/turns tách đúng session | #11 | Int | ✅ |
| Quota 429 trước header ⇒ TeamClaude chuyển A→B, Claude Code không thấy lỗi; registry ghi `last_account = acct-b` | #12 (trước header) | E2E qua proxy | ✅ |
| Stream bị cắt sau header ⇒ Claude Code tự retry; API nhận đúng 2 request (proxy/CSR không gửi lại) | #12 (sau header) | E2E qua proxy | ✅ |
| Model chạy cùng lệnh Bash 2 lần ⇒ lần 2 model nhận cảnh báo; ledger 2 dòng, không chứa lệnh | #16 | E2E (Claude Code thật) | ✅ |
| Hook fail-open: JSON hỏng, event lạ, CSR_HOME không ghi được ⇒ exit 0, không output | — | Int | ✅ |

### Giới hạn (ghi rõ)
- #12: CSR không thấy lỗi stream sau header (nằm giữa TeamClaude và Claude Code); bằng chứng "không resend" là số request API nhận được. Ghi sự kiện lỗi stream để Phase 7 (usage/transcript).
- E2E dùng `claude -p` (không tương tác). Phiên tương tác thật với account thật nên được thử tay một lần khi có account trong pool.
- `currentAccount` của proxy là của cả proxy: `last_account` của session có thể sai khi nhiều session chạy song song trên nhiều account.

## Phase 5 — Model Router ✅ (2026-12-02)

TD-03 chuyển sang Accepted. Router **tắt mặc định** (`routing.enabled: false`): khi tắt, `csr` chạy như Phase 4.

| Hạng mục | Kết quả |
|---|---|
| L1 — chọn model lúc khởi động | `csr "<prompt>"` ⇒ classifier ⇒ `--model`. Thứ tự: `-m`/`--model` (cả sau `--`) > `routing.taskOverrides` > `models.default` đặt ở project/env/CLI > classifier đủ tin cậy > `models.default` global > mặc định Claude Code. Tầng `quick/worker/deep` và alias đi qua `models.aliases`. In một dòng `csr: routed to opus: architecture, confidence 1.00 by rules → deep`; log chỉ ghi loại tác vụ/độ tin cậy, không ghi prompt |
| Rule classifier | `src/router/rules.ts`: pattern có trọng số cho 7 loại tác vụ (EN + VI), viết không dấu và so với prompt đã bỏ dấu (`là gì` = `la gi`); tín hiệu stack trace, đường dẫn file, độ dài; từ khoá khó (race condition, deadlock, memory leak…) tăng độ phức tạp ⇒ debug khó lên tầng deep. `confidence = 0.6·margin(top1, top2) + 0.4·min(1, top1/6)`. `routing.rules` của người dùng (regex) cộng điểm mạnh và mang model riêng; regex hỏng bị bỏ qua |
| LLM classifier (opt-in) | Chỉ khi rule < `confidenceThreshold`: `claude -p --model haiku --output-format json --json-schema … --tools "" --strict-mcp-config --disable-slash-commands --no-session-persistence --settings '{"disableAllHooks":true}'`, prompt qua stdin, qua proxy (env từ `ensureProxy`). Timeout (mặc định 8 s, trả về ngay cả khi process con còn giữ pipe), exit ≠ 0, output hỏng ⇒ bỏ qua, dùng default. Cache 7 ngày trong `csr.db` (migration 2, bảng `route_cache`, khoá sha256(model, prompt), không lưu prompt) |
| `--fallback-model` | `models.fallbacks` (đã resolve alias, bỏ model chính, bỏ trùng) |
| L2 — subagent | `--agents` với `csr-quick` (haiku), `csr-worker` (sonnet), `csr-deep` (opus) khi router bật (`routing.subagents: true`); không truyền nếu người dùng tự có `--agents` |
| L3 — hint mỗi prompt (opt-in) | `routing.perPromptHints` ⇒ hook `UserPromptSubmit` (`csr hook user-prompt-submit --model … --threshold … --tiers …`): rule-only, chỉ khi prompt rõ ràng hợp tầng khác model của session ⇒ `additionalContext` gợi ý subagent / `/model`. Fail-open như các hook khác |
| `csr route` | `csr route "<prompt>" [-m] [--json] [--no-llm] [--direct]` — xem trước quyết định (cả khi router đang tắt, có ghi chú) |

### Kiểm chứng trên Claude Code 2.1.334 (mock API, không dùng account thật)
- `--json-schema`: Claude Code thêm tool `StructuredOutput`; kết quả nằm ở `structured_output` của output JSON; prompt từ stdin được nhận.
- `--fallback-model sonnet` với `--model opus`: mock trả 529 cho opus ⇒ Claude Code thử opus 3 lần rồi chuyển sonnet (exit 0, ~3 s); trả 404 ⇒ chuyển sonnet ngay.
- Không dùng `--bare` cho classifier: `--bare` bỏ OAuth/Keychain, chỉ nhận `ANTHROPIC_API_KEY`.

### Đo accuracy (rule-only)
| Tập | Số prompt | Kết quả |
|---|---|---|
| Golden (`test/fixtures/router-golden.json`, viết cùng lúc với rule) | 112 (EN + VI, có/không dấu) | 112/112 = 100% loại tác vụ; 8 prompt dưới ngưỡng 0.7 (sẽ hỏi LLM nếu bật) |
| Held-out (`test/fixtures/router-heldout.json`, một agent khác viết **không xem rule**) | 64 (8/loại, 4 EN + 4 VI) | **55/64 = 85.9% trước khi chỉnh rule**; sau khi mở rộng pattern chung (endpoint có path, field trong nháy, `convert … to`, `chuyển … sang`, secrets bị lộ, phân quyền, eli5): 63/64 = 98.4%. Còn sai: "Run the test suite and tell me which tests fail" ⇒ debug (mong đợi other) |

Con số 85.9% là ước lượng trung thực hơn cho prompt thật; con số sau khi chỉnh đã nhìn thấy tập held-out.

### Lỗi phát hiện nhờ test và đã sửa
- Runner LLM chờ `close` sau `SIGKILL` ⇒ treo nếu process con của `claude` còn giữ stdout. Sửa: trả về ngay khi hết giờ và đóng pipe.
- Câu trả lời LLM bị so với chính `confidenceThreshold` (vd. 0.95 < 0.99) nên bị bỏ. Sửa: ngưỡng chỉ quyết định có hỏi LLM; câu trả lời được dùng khi LLM tự tin ≥ 0.5.

### Lệnh và kết quả
```
$ pnpm check   → typecheck 0 lỗi · lint 0 lỗi · Test Files 13 passed (13) · Tests 123 passed (123)  (~50 s, gồm e2e, không test nào skip)
$ CSR_ROUTING_ENABLED=1 csr route "Có race condition khi 2 request cùng cập nhật tồn kho"
model:      opus
decided by: rules — debug, confidence 0.77 by rules → deep
task:       debug (complexity 8/10, confidence 0.77, rules)
$ CSR_ROUTING_ENABLED=1 csr route "Run the test suite"
model:      Claude Code's default
decided by: default — Claude Code's default (other, confidence 0.75 by rules: no model preference)
```

| Test | TEST_PLAN | Loại | Kết quả |
|---|---|---|---|
| Golden ≥ 100 prompt, accuracy ≥ 85% rule-only (cả loại tác vụ và tầng); held-out ≥ 85% | DoD | Unit | ✅ |
| Đếm lời gọi LLM qua toàn bộ golden set: chỉ gọi đúng các prompt có confidence < ngưỡng (8/112), không gọi khi ≥ ngưỡng | DoD | Unit (runner giả đếm lời gọi) | ✅ |
| Router `--model opus` (kiến trúc), mock trả 529 cho opus ⇒ Claude Code chuyển sang `sonnet` từ `models.fallbacks`; request có `csr-quick`/`csr-deep`; registry ghi model `opus` | #13 | E2E (Claude Code thật) | ✅ |
| Rule dưới ngưỡng ⇒ `claude -p` classifier thật (haiku, tool `StructuredOutput`) ⇒ session chạy opus; lần 2 cùng prompt lấy từ cache (không gọi lại); `route_cache` không chứa prompt | — | E2E | ✅ |
| `perPromptHints` + `-m haiku` + prompt kiến trúc ⇒ model nhận gợi ý `csr-deep` | — | E2E | ✅ |
| Thứ tự policy; alias/tầng; fallback bỏ model chính; fail-open (timeout, exit 1, output hỏng, taskType lạ); LLM tự thấy không chắc ⇒ bỏ qua; cache hết hạn; runner kill khi hết giờ | — | Unit | ✅ |

### Giới hạn (ghi rõ)
- Router chỉ chọn model lúc khởi động `csr "<prompt>"`. `csr` không có prompt (gõ prompt trong giao diện) dùng `models.default`; nếu muốn chọn model theo prompt khi đó thì L3 hint chỉ gợi ý.
- Hint L3 so với model lúc khởi động: nếu người dùng đổi `/model` giữa session, hint không biết. Hint chỉ dùng rule có sẵn (hook không nạp config nên không có `routing.rules` của người dùng).
- Chưa đo trên prompt thật của người dùng; rule nên được tinh chỉnh dần (`csr route --json` cho điểm từng loại).

## Phase 6 — Context Optimizer ✅ (Claude Code thật + mock API, 2026-12-02) · ⏳ đo token trên session thật

Ưu tiên compact native của Claude Code; CSR chỉ thêm hướng dẫn và dữ kiện qua hook, không sửa transcript, không tự tóm tắt.

| Hạng mục | Kết quả |
|---|---|
| PreCompact template | `csr hook pre-compact` in template 10 mục (theo Hermes) + anchors, tổng ≤ 10 000 ký tự; Claude Code thêm vào prompt tóm tắt. `context.preCompactTemplate` = `default` hoặc file của người dùng (đọc lỗi ⇒ default) |
| Anchors | `src/optimizer/anchors.ts` đọc phần cuối transcript (≤ 4 MB, đọc phòng thủ, dòng hỏng bỏ qua): 6 yêu cầu gần nhất của người dùng (bỏ `isMeta`, lệnh `/…`, tóm tắt compact), file đã sửa (Write/Edit/MultiEdit/NotebookEdit), file đã đọc, 5 lỗi tool gần nhất; mọi chuỗi qua `redactString`. Cắt theo `anchorsMaxChars`, bỏ file đã đọc trước. Lưu `~/.csr/sessions/<id>/anchors.md` (600) |
| Re-inject | `SessionStart` `source=compact` ⇒ `additionalContext` = anchors, **chỉ sau auto-compact** (xem phát hiện bên dưới) |
| Đo token trước/sau | Bảng `compact_events` (migration 3): `tokens_before` = context (input + cache read + cache write) của reply cuối trước compact; `tokens_after` = reply đầu tiên sau compact, điền ở hook `Stop`; `summary_chars` từ `PostCompact.compact_summary`. Xem bằng `csr doctor context` |
| `autoCompactPct` | Truyền `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` cho lần chạy |
| Statusline (opt-in) | `context.statusLine: true` ⇒ `--settings` có `statusLine: csr statusline --suggest-pct N`: `csr · Opus · ctx 73% · /compact suggested · 5h 41%`. Fail-open (luôn in một dòng, exit 0). Tắt mặc định vì thay status line của người dùng |
| Advisory Read lớn (opt-in) | `largeReadAdvisoryKB > 0` ⇒ hook PreToolUse/PostToolUse `Read`: đọc lại **toàn bộ** cùng file ≥ ngưỡng, mtime không đổi, chưa compact từ lần đọc trước ⇒ nhắc dùng nội dung đã có hoặc `offset/limit`. Không chặn. `read_log` chỉ lưu sha256 đường dẫn |
| `csr doctor context` | Chỉ đọc: kích thước CLAUDE.md (global, từ `/` tới cwd: `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`), tên MCP server trong `.mcp.json` của project (không in cấu hình — có thể chứa secret), số skills/agents, 10 lần compact gần nhất. Không đọc `~/.claude.json` nên MCP user-scope/plugin không được đếm (có ghi trong output). Không ước lượng token từ byte |

### Kiểm chứng trên Claude Code 2.1.334 (mock API, HOME tạm, không dùng account thật)
- PreCompact stdout được đưa vào request tóm tắt (request chứa "Task snapshot" và yêu cầu nguyên văn "never touch the billing module").
- **Phát hiện:** sau `/compact` thủ công, Claude Code giữ output của hook PreCompact (template + anchors) trong context dưới dạng `<local-command-stdout>`. Nếu SessionStart(compact) inject thêm thì anchors bị lặp ⇒ CSR chỉ re-inject sau auto-compact. Test e2e kiểm tra anchors xuất hiện **đúng một lần** trong request sau compact ở cả hai trường hợp.
- `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=1`: debug log của Claude Code ghi `autocompact: … level=compact` rồi `PreCompact:auto` → `SessionStart:compact` → `PostCompact:auto`. Đối chứng không đặt `autoCompactPct`: `level=ok`, không compact. Auto-compact chạy giữa hai request của một turn (sau tool call).

### Lệnh và kết quả
```
$ pnpm check   → typecheck 0 lỗi · lint 0 lỗi · Test Files 14 passed (14) · Tests 146 passed (146)  (gồm integration + e2e, không test nào skip)
[e2e] manual compaction: 26716 → 3522 tokens (mock usage), anchors 254 chars, summary 32 chars
[e2e] auto compaction: 26711 → 3083 tokens (mock usage), anchors 233 chars, summary 32 chars
$ csr doctor context        (trong repo này)
✔ CLAUDE.md        CLAUDE.md 8.5 KB
✔ CLAUDE.md total  8.5 KB in 1 file(s), sent with every request; @imports inside them are not counted
· mcp (project)    no .mcp.json
· mcp (user)       not counted: they live in ~/.claude.json, which csr does not read (see `/context` in Claude Code)
· skills           4 (user + project; only their descriptions load up front; plugins not counted)
$ echo '{"model":{"display_name":"Opus"},"context_window":{"used_percentage":73.2},"rate_limits":{"five_hour":{"used_percentage":41}}}' | csr statusline --suggest-pct 70
csr · Opus · ctx 73% · /compact suggested · 5h 41%
```
Số token ở e2e là của mock (độ dài `messages`/4), chỉ chứng minh cơ chế đo, không phải số đo thật.

| Test | TEST_PLAN | Loại | Kết quả |
|---|---|---|---|
| `/compact` thủ công: request tóm tắt có template + anchors; request sau compact có anchors đúng một lần, không re-inject; `compact_events` có trigger `manual`, anchors/summary/token trước > sau; `csr doctor context` liệt kê lần compact | #14, #15 | E2E (Claude Code thật) | ✅ |
| Auto-compact với `autoCompactPct: 1`: PreCompact:auto chạy, request sau compact có anchors re-inject đúng một lần; token trước > sau | #14, #15 | E2E | ✅ |
| Trích anchors (bỏ meta/lệnh, file sửa/đọc, lỗi, usage), không lộ `sk-ant`; cắt theo giới hạn; đọc phần cuối file; template ≤ 10 000 ký tự; template file/lỗi ⇒ default | — | Unit | ✅ |
| Hook pre/post-compact/session-start/stop; manual không re-inject; transcript thiếu ⇒ chỉ in template; id không an toàn làm tên thư mục bị từ chối | — | Unit | ✅ |
| Advisory Read: lần đầu im lặng, đọc lại cùng file nhắc, `offset/limit` không nhắc, file đổi không nhắc, sau compact không nhắc, file nhỏ bỏ qua; `read_log` không chứa đường dẫn | — | Unit | ✅ |
| Settings: PreCompact/PostCompact kèm tham số, hook `Read` chỉ khi bật advisory, statusLine chỉ khi bật; `compactHooks: false` ⇒ không đăng ký | — | Unit | ✅ |
| `doctor context`: kích thước + cảnh báo CLAUDE.md, tên MCP không lộ giá trị env, đếm skills/agents, % giảm token | — | Unit | ✅ |

### Giới hạn (ghi rõ)
- ⏳ DoD "đo token trước/sau compact trên 3 session thật" cần dùng account thật: sau khi bạn compact vài session bằng `csr`, chạy `csr doctor context` để xem số đo (lấy từ `usage` trong transcript, không ước lượng).
- Việc Claude Code giữ output PreCompact sau `/compact` thủ công là hành vi quan sát được trên 2.1.334, không phải hợp đồng; nếu phiên bản sau đổi, anchors sẽ không còn sau compact thủ công (chỉ còn trong bản tóm tắt).
- Anchors dựa trên định dạng transcript nội bộ của Claude Code; đổi định dạng ⇒ anchors rỗng, compact vẫn chạy bình thường (fail-open).
- Hook không nạp config: template, giới hạn anchors và ngưỡng Read đi theo tham số lệnh hook trong `settings.json` của lần chạy.
