# TECHNICAL DECISIONS — Claude Smart Runtime

Định dạng ADR rút gọn. Trạng thái: **Proposed** (chờ xác nhận) / **Accepted**.

## TD-01 · Dùng TeamClaude làm dependency, không fork, không viết proxy mới — Accepted (2026-12-02)
- **Bối cảnh**: TeamClaude đã giải quyết đầy đủ multi-account OAuth, refresh, xoay 5h/7d/per-model, phân loại 429/5xx, storm control, hold, có 356 file test (RESEARCH §2).
- **Quyết định**: cài TeamClaude như **dependency được pin version** (`@karpeleslab/teamclaude@1.1.32`, cài vào `~/.csr/vendor` qua npm, không global), giao tiếp qua CLI + HTTP control API qua một `TeamClaudeAdapter`.
- **Lý do**: tránh tái tạo ~50k dòng logic quota đã được test; MIT license; zero runtime deps.
- **Cô lập (đã triển khai)**: TeamClaude luôn chạy với `TEAMCLAUDE_CONFIG=~/.csr/teamclaude/teamclaude.json` và `TEAMCLAUDE_DISABLE_AUTOUPDATE=1` — không dùng chung config với bản teamclaude cài riêng, không tự nâng version.
- **Hệ quả**: phụ thuộc lịch phát hành của upstream (đổi tên TeamRouter) ⇒ adapter + contract tests; nâng version có chủ đích (`csr proxy upgrade`).
- **Thay thế đã loại**: claude-swap (swap credential toàn cục, đụng login gốc); claude-lb (fork cũ, không thay đổi code); tự viết proxy (chi phí/rủi ro cao).

## TD-02 · TypeScript + pnpm + Node ≥ 22.13 — Accepted (2026-12-02; Node nâng từ ≥ 20 ở Phase 4 vì TD-08)
- Repo rỗng nên không có ràng buộc; pnpm 11 có sẵn. ESM, `tsc --noEmit` strict, build bằng `tsup`.
- Thư viện (đã cài): `commander` 15, `zod` 4, `yaml`, `pino` 10 (+ redaction), dev: TypeScript **5.9** (không dùng 7.x vì typescript-eslint chưa hỗ trợ), `vitest` 5, `eslint` 10 + `typescript-eslint`, `tsup`, `tsx`, `prettier`. Spawn dùng `node:child_process` (bỏ `execa`). SQLite dùng `node:sqlite` có sẵn (TD-08), không thêm dependency.

## TD-03 · Model routing ở cấp session + subagent tiering; per-prompt chỉ advisory — Accepted (2026-12-02)
- **Bối cảnh**: đã xác minh hook không thể đổi model main conversation; rewrite `model` ở proxy sẽ lệch với view của Claude Code (context window, thinking, cache) — RESEARCH §5, §7.
- **Quyết định**: L1 chọn `--model` lúc launch; L2 inject subagent `csr-quick/worker/deep` có `model:`; L3 hint `UserPromptSubmit` opt-in.
- **LLM classifier** chạy bằng `claude -p --model haiku` qua proxy (OAuth, client chính chủ) thay vì gọi API bằng API key; chỉ khi rule confidence < ngưỡng; có cache + timeout + fail-open.
- ✅ Kiểm chứng trên Claude Code 2.1.334 (mock API): `--json-schema` trả kết quả ở `structured_output` (Claude Code dùng tool `StructuredOutput`), prompt đọc từ stdin; `--fallback-model` chuyển sang model dự phòng khi model chính trả 529 (sau 3 lần thử) hoặc 404; `--agents <json>` đưa subagent vào request; `additionalContext` của `UserPromptSubmit` tới được model.
- Chi tiết khi làm: subagent (L2) bật mặc định khi router bật (`routing.subagents`), L3 opt-in. Ngưỡng `confidenceThreshold` chỉ quyết định có hỏi LLM hay không; câu trả lời LLM được dùng khi nó tự tin ≥ 0.5. Không dùng `--bare` cho classifier vì `--bare` bỏ OAuth.

## TD-04 · Lưu trữ OAuth secrets — **Cần người dùng quyết định**
- **Bối cảnh**: yêu cầu "dùng Keychain"; TeamClaude chỉ hỗ trợ lưu token trong `~/.config/teamclaude.json` (0600, ghi atomic).
- **Phương án A (đề xuất cho MVP)**: chấp nhận file 0600 của TeamClaude + kiểm soát: `csr doctor` kiểm tra quyền file/thư mục, cảnh báo nếu nằm trong thư mục được sync (iCloud/Dropbox) hoặc trong git repo; `.gitignore` mẫu; FileVault khuyến nghị; CSR không bao giờ đọc nội dung token.
- **Phương án B (phase sau)**: đóng góp upstream / adapter "credential provider" của TeamClaude đọc từ Keychain (TeamClaude đã có `importFrom` file — có thể dùng named pipe/tmpfs; cần nghiên cứu thêm, chưa xác minh).
- **Phương án C**: tự viết proxy với Keychain — loại vì TD-01.

## TD-05 · Mặc định base-URL mode thay vì MITM — Accepted (2026-12-02)
- MITM đặt `HTTPS_PROXY` cho process `claude` và mọi process con (git, gh, npm trong Bash tool) — đã có cảnh báo trong docs TeamClaude. Base-URL (`ANTHROPIC_BASE_URL`) được Claude Code document cho gateway và giữ OAuth subscription.
- Đánh đổi: các endpoint hardcode `api.anthropic.com` (vd. Claude Design MCP) không đi qua pool. MITM là opt-in `runtime.clientMode: mitm`.

## TD-06 · Inject cấu hình theo từng lần chạy (`--settings`, `--agents`) — Accepted (2026-12-02, hooks)
- Không merge vào `~/.claude/settings.json` (bài học từ model-router: install ghi đè `model/env`, uninstall không khôi phục).
- File `~/.csr/sessions/<id>/settings.json` chứa `hooks` + `statusLine` trỏ tới `csr hook …`/`csr statusline`. Settings người dùng vẫn được Claude Code merge bình thường (MCP, skills, hooks của họ giữ nguyên).
- ✅ Kiểm chứng trên Claude Code 2.1.334 (HOME tạm, API key giả, upstream giả lập): hook trong `--settings` **cộng thêm** vào hook của người dùng (`~/.claude/settings.json`) — cả hai đều chạy; `additionalContext` của PreToolUse tới được model ở request kế tiếp; `--session-id` được giữ nguyên.
- ❓ Còn lại cho Phase 7: `statusLine` là giá trị đơn, `--settings` có thể ghi đè statusLine của người dùng — chỉ inject khi người dùng chưa có.

## TD-07 · Không retry, không rewrite request, không sửa transcript — Accepted (theo yêu cầu)
- Retry đã có ở TeamClaude (buffered, trước khi trả header) và Claude Code (`CLAUDE_CODE_MAX_RETRIES`). Retry thêm ở CSR = nguy cơ nhân đôi side effect.

## TD-08 · SQLite cho registry & usage — Accepted (2026-12-02): `node:sqlite` có sẵn
- Cần query theo session/model/ngày, nhiều process ghi (hook song song) ⇒ SQLite WAL + `busy_timeout`. JSON file sẽ race giữa hook song song (2 session song song — TEST #11).
- Người dùng chọn `node:sqlite` (không dependency native, không build script) thay vì `better-sqlite3`; đổi lại yêu cầu Node ≥ 22.13. File `~/.csr/csr.db` (600), WAL, `busy_timeout` 5 s, migration theo `PRAGMA user_version` trong `BEGIN IMMEDIATE`. tsup phải giữ tiền tố `node:` (`removeNodeProtocol: false`), nếu không bản build import nhầm gói `sqlite`.

## TD-09 · Tính năng TeamClaude bị tắt/không hỗ trợ — Accepted
- `sx` (residential IP để né 429 theo IP): **không dùng** — mang tính né giới hạn.
- `allowExtraUsage`, `autoRedeemResets`, warmup/keep-warm: tắt; chỉ bật khi người dùng tự bật (tốn tiền/quota).
- Codex, backend bên thứ ba, callback.net sync: ngoài phạm vi.
- `teamclaude import`: chặn mặc định (R2).

## TD-10 · Phạm vi sử dụng — Accepted
- Chỉ tài khoản Claude của chính người dùng, chỉ Claude Code CLI chính chủ, một người dùng, một máy. Không chia sẻ pool, không expose proxy ra mạng (bind 127.0.0.1). Ghi rõ trong README. Người dùng tự đọc Claude Code legal terms.

## TD-11 · Subcommand thay vì flag `--status`… — Proposed
- Flags của `csr` phải tách bạch với flags truyền vào `claude`; subcommand + alias tương thích (`csr --status` → `csr status`).
