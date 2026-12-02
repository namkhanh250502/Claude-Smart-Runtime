# IMPLEMENTATION PLAN — Claude Smart Runtime

Mỗi phase kết thúc bằng **Definition of Done (DoD)** chung:
`pnpm typecheck` ✔ · `pnpm lint` ✔ · `pnpm test` (unit) ✔ · integration tests liên quan ✔ · không regression · docs cập nhật · ghi bằng chứng (log lệnh + kết quả) vào `docs/PROGRESS.md`.
Không đánh dấu hoàn thành nếu thiếu bằng chứng.

Các bước có ⚠️ **cần xác nhận của người dùng trước khi làm** (đụng OAuth credentials hoặc thay đổi kiến trúc).

## Phase 0 — Khung dự án (≈0.5 ngày)
- `git init`, `.gitignore` (loại `*.db`, `.env`, `~/.config/teamclaude*`, `*.pem`), pnpm, tsconfig strict, eslint, prettier, vitest, tsup, cấu trúc `src/{cli,config,accounts,quota,session,router,context,usage,logging,adapters}`.
- Logger pino + redaction + test redaction.
- **DoD**: `csr --version`, `csr doctor` (chỉ đọc: node, claude version, teamclaude có/không, quyền file).

## Phase 1 — Tích hợp TeamClaude (≈2 ngày)
- `TeamClaudeAdapter`: cài pinned version vào `~/.csr/vendor` (⚠️ xác nhận trước khi cài), `start/stop/health` (headless, port cấu hình), đọc `/teamclaude/status`, `/teamclaude/quota`, sinh env base-URL.
- Launcher tối thiểu: `csr -- <args>` spawn `claude` với env proxy, stdio inherit, chuyển tiếp signal, exit code.
- Integration test: TeamClaude thật + **mock upstream** (HTTP server giả Anthropic, trả header `anthropic-ratelimit-unified-*`), config dir tạm, **không dùng token thật**.
- **DoD**: integration test xanh (✅ 2026-12-02). Chạy Claude Code thật qua proxy với account thật **dời sang Phase 2** vì cần account trong pool. Kiểm chứng TD-06 dời sang Phase 4.

## Phase 2 — Quản lý nhiều OAuth accounts (≈1.5 ngày) ⚠️
- `csr accounts list|add|disable|enable|priority|relogin` bọc TeamClaude; `add` = `teamclaude login` tương tác; chặn `import`.
- Backup trước thao tác: snapshot metadata (không chứa token) + kiểm tra quyền 0600.
- **DoD**: thêm ≥2 account thật (người dùng tự login trên trình duyệt), `csr accounts` hiển thị đúng trạng thái; login gốc của Claude Code vẫn hoạt động (`claude` thường chạy được). Phần tự động ✅ 2026-12-02; kiểm chứng với account thật ⏳ chờ người dùng đăng nhập.

## Phase 3 — Automatic rotation + Quota (≈1.5 ngày)
- Cấu hình `switchThreshold`, `holdSeconds`, `distributeSessions`, `persistSessionAffinity` qua `accounts.yaml` → adapter ghi config TeamClaude (⚠️ ghi vào file config TeamClaude: backup trước, dùng lệnh CLI của TeamClaude thay vì sửa file khi có thể).
- `csr quota`, `csr status`; ghi `switch_events` bằng polling status (Phase 3: JSONL; từ Phase 4 trong bảng `switch_events` của `csr.db`).
- Integration: mock upstream trả 429 quota / rate-limit / 5xx / hết quota tất cả.
- **DoD**: TEST #1–#7 (mock) xanh. ✅ 2026-12-02 (TEST #7: phía proxy không mock được vì endpoint refresh token cố định — xem PROGRESS).

## Phase 4 — Session continuity (≈2 ngày)
- SQLite registry, `--session-id` UUID, `csr resume`, xử lý crash/exit, `--settings` per-session.
- Hooks: `SessionStart`, `Stop`, `SessionEnd`, `PostToolUse` ledger, `PreToolUse` cảnh báo lặp.
- **DoD**: TEST #8–#12, #16 xanh (#12/#16 có cả kiểm chứng thủ công với Claude Code thật). ✅ 2026-12-02: #8, #11 integration; #9, #10, #12, #16 e2e với Claude Code thật (HOME tạm, API key giả, upstream giả lập — không dùng account thật).

## Phase 5 — Model Router (≈2 ngày)
- Rule engine + golden set; LLM classifier qua `claude -p` (opt-in); policy override; `--fallback-model`; `--agents` tiering; `csr route`.
- **DoD**: accuracy golden set ≥ 85% (rule-only), không có lời gọi LLM khi confidence ≥ ngưỡng (test đếm lời gọi), TEST #13.

## Phase 6 — Context Optimizer (≈2 ngày)
- PreCompact template + anchors, SessionStart(compact) re-inject, statusline gợi ý compact, `csr doctor context` (CLAUDE.md, MCP, skills), tùy chọn advisory Read lớn.
- **DoD**: TEST #14, #15; đo token trước/sau compact trên 3 session thật, ghi kết quả.

## Phase 7 — Usage Tracking (≈1.5 ngày)
- Thu thập statusline/hook/transcript/TeamClaude → SQLite; `csr usage`, statusline 1 dòng.
- **DoD**: số liệu khớp với `/usage` của Claude Code và TeamClaude status trong sai số được ghi nhận; trường thiếu hiển thị `—`.

## Phase 8 — Unified CLI, docs, rollback (≈1.5 ngày)
- Alias tương thích (`csr --status` …), `csr uninstall [--purge]`, `docs/INSTALL_MACOS.md`, `docs/USAGE.md`, hướng dẫn IntelliJ Terminal (alias shell, không đụng IDE config).
- **DoD**: TEST #17, kịch bản uninstall → `claude` gốc chạy được, `~/.claude/settings.json` byte-identical với bản trước khi cài (checksum).

## Phụ thuộc & thứ tự
0 → 1 → 2 → 3 → 4 → (5 ∥ 6 ∥ 7) → 8. Phase 5/6/7 độc lập, có thể làm song song.

## Rủi ro triển khai
- Upstream TeamClaude đổi API ⇒ contract tests chạy trên version pin; nâng cấp có review.
- Không thể tạo 429 quota thật một cách an toàn ⇒ dựa vào mock upstream; kiểm chứng thực tế chỉ quan sát tự nhiên (log TeamClaude).
