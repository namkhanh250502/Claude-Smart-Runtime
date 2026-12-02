# RESEARCH — Claude Smart Runtime (CSR)

> Ngày nghiên cứu: 2026-12-02. Mọi kết luận dưới đây được kiểm tra trên **source code / tài liệu thực tế** của repo đã clone (shallow, commit ghi bên dưới) hoặc trên Claude Code CLI cài trên máy.
> Ký hiệu: ✅ **VERIFIED** (đã đọc source/doc/chạy thử) · ⚠️ **PARTIAL** (doc nói, chưa tự kiểm chứng end-to-end) · ❓ **UNVERIFIED** (giả định/đề xuất).

## 0. Môi trường hiện tại ✅

| Hạng mục | Giá trị |
|---|---|
| OS | macOS (Darwin 22.6.0) |
| Node / npm / pnpm | v24.21.0 / 11.19.0 / 11.0.8 |
| Claude Code | 2.1.334, binary `~/.local/bin/claude` |
| Claude Code login | macOS Keychain, service `Claude Code-credentials` (chỉ kiểm tra tồn tại, **không đọc** nội dung) |
| `~/.claude/settings.json` | có `model`, `theme`, `autoMode`, `extraKnownMarketplaces`; **chưa có** `hooks` / `statusLine` |
| sqlite3 | 3.39.5 |
| Repo CSR | thư mục rỗng, chưa `git init` |

→ Không có code sẵn; package manager chọn **pnpm** (xem TECHNICAL_DECISIONS TD-02).

## 1. Repo đã nghiên cứu

| Repo | Commit | Ngôn ngữ | License | Vai trò |
|---|---|---|---|---|
| KarpelesLab/teamclaude | `26db64f` (2026-11-28), v1.1.32 | Node.js ESM (JS + JSDoc, `tsc` typecheck), **0 runtime deps** | MIT | Nền tảng chính |
| liubozh/claude-lb | `515f420` (2026-07-23) | Node.js | MIT (copyright KarpelesLab) | Fork cũ của TeamClaude |
| realiti4/claude-swap | `9fecc99` (2026-12-01) | Python | MIT | Tham khảo đổi account kiểu swap credential |
| NousResearch/hermes-agent | `25221444` (2026-12-01) | Python | MIT | Tham khảo context engineering |
| nobodyohm-web/claude-code-model-router | `351d044` (2026-07-10) | Shell + hooks | MIT | Tham khảo model routing |

## 2. TeamClaude — phân tích chi tiết

### 2.1 Kiến trúc tổng quát ✅
TeamClaude là **HTTP(S) proxy cục bộ** đặt giữa Claude Code và `api.anthropic.com` (`README.md` §How it works; `src/server.js` ~6.8k dòng, `src/account-manager.js` ~8.5k dòng, 356 file test với `node --test`).

```
claude (CLI gốc) ──HTTPS_PROXY / ANTHROPIC_BASE_URL──► teamclaude server :3456 ──token của account được chọn──► api.anthropic.com
```

- Proxy chọn account, **thay token** (`authorization: Bearer …`), **rewrite `account_uuid`** trong `metadata.user_id` cho khớp token (`docs/proxy-modes.md`, `src/account-uuid-rewrite.js`).
- Hai chế độ client: **MITM** (mặc định từ 1.1.0, `HTTPS_PROXY` + `NODE_EXTRA_CA_CERTS` với CA tự sinh, chỉ process `claude` được launch tin CA, **không** đụng system trust store) và **base-URL** (`--no-mitm`, chỉ `ANTHROPIC_BASE_URL`).
- Các endpoint gắn với danh tính client (refresh token `/v1/oauth/token`, Remote Control, trusted devices, policy, MCP registry…) được **pass-through bằng credential của chính Claude Code** (`docs/proxy-modes.md`).

### 2.2 Cài đặt & vận hành ✅
```bash
npm install -g @karpeleslab/teamclaude   # Node ≥ 20
teamclaude login        # OAuth browser, mỗi account 1 lần
teamclaude server       # proxy + TUI (--headless cho log thường)
teamclaude run -- <args claude>   # chạy claude qua proxy (MITM)
teamclaude env [--no-mitm]        # in export lines để tự launch
teamclaude service install        # LaunchAgent trên macOS
```
Lệnh khác (đã đối chiếu `docs/usage.md` §Command reference): `accounts`, `status [--json]`, `switch [name] [--session]`, `disable/enable`, `cordon`, `priority`, `threshold`, `distribute`, `probe`, `route add/rm/list`, `statusline`, `stop-hook`, `alias --install`, `remove`.
Control API HTTP: `GET /teamclaude/status`, `GET /teamclaude/quota`, `GET /teamclaude/session-advice`, `POST /teamclaude/session-pin` (`docs/routing.md`, `docs/quota.md`).

### 2.3 Quản lý OAuth credentials ✅ — **RỦI RO QUAN TRỌNG**
- Token pool lưu **plaintext JSON** trong `~/.config/teamclaude.json` (ghi atomic, mode `0600`, lock file — `src/config.js:128-154, 328-354`). **Không dùng Keychain** cho pool.
- Keychain chỉ được **đọc** khi `teamclaude import` (service `Claude Code-credentials`, `src/oauth.js:20-101`).
- ⚠️ **`import` / `importFrom` chia sẻ chung token family với Claude Code**: refresh token rotate, bên nào refresh trước thì bên kia bị vô hiệu → Claude Code đòi login lại hoặc account vào `error` (`docs/accounts.md` §Import from Claude Code). ⇒ CSR **phải dùng `teamclaude login`** (OAuth riêng cho từng account), **không dùng `import`** cho login hiện tại của Claude Code.
- Claude Code **vẫn cần login riêng** của nó (client kiểm tra login local trước khi gửi request) (`docs/usage.md` §Run).
- Refresh: token sắp hết hạn trong 5 phút được proxy tự refresh và ghi lại config (`docs/routing.md` §Request lifecycle #3). Long-lived token (`login --long-lived`, scope `user:inference`, 1 năm) là tùy chọn.

### 2.4 Cơ chế chuyển account ✅
Nguồn: `docs/routing.md`, `src/account-routing.js`, `src/account-manager.js`.
1. **Dính account** (sticky): ở account hiện tại tới `switchThreshold` (mặc định **0.98**) của cửa sổ 5h hoặc 7d.
2. Chọn account mới: `priority` thấp nhất → trong cùng priority, account có **weekly reset sớm nhất** (tiêu account sắp reset trước).
3. Quota theo **model family** (bucket riêng Fable `7d_oi`, Sonnet): account hết Fable vẫn phục vụ Opus/Sonnet.
4. Quota học **thụ động** từ header `anthropic-ratelimit-unified-*` (lưu `teamclaude.state.json`); tùy chọn `probe` gọi `/api/oauth/usage` (không tốn quota).
5. `distributeSessions` (tắt mặc định): pin mỗi *conversation* vào 1 account để giữ prompt cache; `persistSessionAffinity` giữ pin qua restart.
6. **Storm control**: ramp concurrency trên account vừa chuyển sang (tránh thundering herd).

### 2.5 Phân loại lỗi ✅ (`docs/routing.md` §The two kinds of 429, §One failover hop, §Billing, §OAuth denials)
| Tình huống | Hành vi TeamClaude |
|---|---|
| 429 **quota** (`unified-*-status: rejected`) | Chuyển account ngay, **resend** request (body đã buffer) — client không thấy lỗi |
| 429 **rate-limit** (per-minute) | Không xoay; pause account, chờ inline `retry-after` ≤ 60s; **1 hop** sang account rảnh nếu có |
| 429 `x-should-retry: false` (không phải quota) | Trả nguyên cho client |
| 429 không header (request-scoped) | 1 hop + 1 retry sau 2s |
| **5xx / 529** | 1 failover hop |
| Lỗi mạng (reset/timeout) | Đóng kết nối để **client tự retry** |
| 400/402 billing | Loại account 5 phút |
| 403 `oauth_not_allowed_for_organization` | Cooldown 5m→15m→1h |
| Token hết hạn không refresh được | Account → `error`, cần `login` lại |
| **Tất cả hết quota** | 429 kèm thời điểm reset sớm nhất, hoặc `holdSeconds` giữ kết nối chờ |

### 2.6 Streaming bị gián đoạn ✅ (`src/server.js:3131-3148`, `STREAM_FAILURE_CODES` `:4112`, `test/stream-failure-failover.test.js`)
- **Trước khi gửi header** cho client: proxy "peek" đầu stream; lỗi provider (`overloaded_error`, `rate_limit_exceeded`…) ⇒ failover trong suốt.
- **Sau khi header/bytes đã tới client**: không bao giờ chuyển request; proxy `res.destroy()` (không `end()` để tránh client coi bản cụt là hoàn chỉnh). Claude Code nhận lỗi kết nối và **tự retry toàn bộ request** (gửi lại full transcript).
- ⚠️ **Không được giả định "stream cụt ⇒ không có tool nào đã chạy"**. Tài liệu lỗi của Claude Code ghi khi response bị cắt, Claude Code "continues the turn from any tool calls Claude finished" ⇒ tool_use block đã hoàn chỉnh **có thể** đã được thực thi trước khi stream đứt. Claude Code tự quản lý việc tiếp tục (không chạy lại tool đã có kết quả trong transcript), nhưng điều này **chưa được kiểm chứng end-to-end** ⇒ CSR thêm *side-effect ledger* (PostToolUse hook) để phát hiện lặp (TEST_PLAN #12, #16).

### 2.7 Session có được giữ khi đổi account? ✅ (có điều kiện)
- **Có** cho conversation history: Claude Code gửi lại full transcript mỗi turn; proxy chỉ đổi token ⇒ session ID, lịch sử, cwd, MCP, skills, hooks **không đổi** vì cùng một process `claude` (`docs/routing.md` §Prompt caching across rotation).
- **Mất prompt cache** khi sang account khác organization (Max cá nhân = mỗi account 1 org) ⇒ turn đầu sau khi chuyển là cache miss (tốn quota hơn).
- **Thinking blocks** (Sonnet 5.5+) gắn với organization: sang org khác thì API bỏ thinking cũ, model trả lời tiếp từ lịch sử hiển thị (`docs/routing.md` §Thinking blocks across accounts).
- **Message threads**: continue chỉ hợp lệ trên account giữ thread; account khác trả `404 thread_not_found` và client gửi lại toàn bộ.
- `compactBeforeSwitch` (tắt mặc định): proxy giả lỗi `prompt is too long` để ép Claude Code tự compact trên account còn cache — **dựa vào hành vi không được document** của Claude Code (`src/compact-before-switch.js:307`, issue #709).

### 2.8 Trường hợp KHÔNG tự resume được ✅
- Process `claude` chết / terminal đóng ⇒ cần `claude --resume <id>` (thuộc Claude Code, không phải TeamClaude).
- Proxy restart giữa chừng ⇒ request đang bay bị cắt, client retry; pin `switch --session` là runtime-only (mất khi restart).
- Tất cả account hết quota mà không bật `holdSeconds`.
- Account bị `error` (refresh token chết) ⇒ cần login lại thủ công.
- Pin cứng (`TC_ACCT`) không failover.

### 2.9 Đổi model ✅
- TeamClaude **không chọn model** theo độ phức tạp; model do client (`claude --model`, `/model`) quyết định. Proxy chỉ **route account theo model** (`routes`, bucket theo family, `blockedModels`, advisor eligibility).
- Không rewrite model trong body ⇒ CSR không nên rewrite model ở tầng proxy (lệch với model Claude Code tưởng đang dùng, thinking/caching, context window).

### 2.10 Tích hợp CLI runtime bên ngoài ✅
- Khả thi qua: `teamclaude env` (export lines, stdout sạch để `eval`), `teamclaude status --json`, control API HTTP (`/teamclaude/status`, `/quota`), `statusline`/`stop-hook` commands, `ANTHROPIC_CUSTOM_HEADERS` cho usage dimensions (`x-teamclaude-project`).
- Proxy key: client loopback được miễn key; remote cần `proxy.apiKey`.
- Phiên bản phát triển rất nhanh (nhiều PR mở mỗi ngày, đang đổi tên → **TeamRouter**, issue #72) ⇒ CSR phải **pin version** và có lớp adapter.

### 2.11 Tính năng KHÔNG nên dùng
- **sx.org residential proxy** (đổi IP egress khi bị 429 theo IP) — là né giới hạn rate-limit theo IP ⇒ **loại bỏ** khỏi CSR (vi phạm tinh thần ToS).
- `autoRedeemResets`, `allowExtraUsage` (tốn tiền thật) — giữ tắt, chỉ bật khi người dùng chủ động.
- Codex/third-party backends — ngoài phạm vi.

### 2.12 Tuân thủ điều khoản ⚠️
`docs/compliance.md`: dành cho **một người, tài khoản của chính mình, dùng client chính chủ (Claude Code)**; không chia sẻ account, không bridge cho client khác. Anthropic chưa xác nhận rõ việc tự động xoay nhiều subscription. CSR áp dụng cùng phạm vi và ghi rõ trong README + yêu cầu người dùng tự đọc [Claude Code legal terms](https://code.claude.com/docs/en/legal-and-compliance). (Không phải tư vấn pháp lý.)

## 3. claude-swap (Python, `cswap`) ✅

**Cơ chế**: không phải proxy — **swap credential** vào nơi Claude Code đọc login (Keychain `Claude Code-credentials` + `oauthAccount` trong `~/.claude.json`). Backup từng slot vào Keychain service `claude-swap` và `~/.claude-swap-backup/` (`src/claude_swap/credentials.py:137-148`, `docs/architecture.md`).

Bài học đáng giá:
- **Switch có transaction + rollback** (`switcher.py:8350-8505`, `_rollback_swap` `:1708-1796`), lấy **lock credential của Claude Code** để không đè lúc đang refresh.
- Mỗi `CLAUDE_CONFIG_DIR` có Keychain service riêng `Claude Code-credentials-<sha256[:8]>` (`session.py:327-338`) ⇒ có thể cô lập login theo config dir.
- Quota: `GET /api/oauth/usage` (header `anthropic-beta: oauth-2025-04-20`); fallback "header probe" gửi 1-token request Haiku (tốn quota nhỏ) (`oauth.py:20-38, 615-620, 832-850`).
- Auto-switch theo ngưỡng (90%), chiến lược `best / weekly-first / consume-first / priority-consume-first`, có cooldown + hysteresis.

Hạn chế: macOS cache Keychain ~30s nên switch có độ trễ (❓ tự mô tả của claude-swap, chưa kiểm chứng trong Claude Code); swap là **toàn cục** (mọi session cùng đổi); refresh token rotate có thể làm hỏng slot; không retry request đang lỗi 429 (session thấy lỗi rồi mới đổi).

⇒ CSR **không** dùng mô hình swap làm cơ chế chính (rủi ro trực tiếp tới login gốc của Claude Code), nhưng **học** transaction/rollback + backup cho thao tác cấu hình.

## 4. claude-lb ✅
Fork **đổi tên** TeamClaude v1.1.8 (~07/2026), **không thay đổi source** (chỉ README/package.json/workflow sync upstream). Kém xa upstream v1.1.32 (24 vs 94 file src). ⇒ Không dùng; chỉ xác nhận thiết kế lõi (threshold 0.98, 429 quota vs rate-limit, `holdSeconds`) đã ổn định từ lâu.

## 5. claude-code-model-router ✅

- **Khẳng định quan trọng** (`README.md:134`): Claude Code **không có cách đổi model của main conversation từ hook**. Router chỉ: (1) hook `UserPromptSubmit` chèn `additionalContext` gợi ý; (2) **ủy thác cho subagent** có `model:` trong frontmatter (`agents/*.md`).
- Classifier rule-based: regex có trọng số theo tier (search/mechanical/standard/hard/complex), +điểm cho prompt dài, quyết định khi top score dẫn trước ≥ `confidence_margin` (`bin/classify.sh:122-227`, `config/rules.json`).
- LLM fallback: gọi Haiku `max_tokens:6` qua `curl` **chỉ với `ANTHROPIC_API_KEY`** — không hoạt động với OAuth-only; fail-open (exit 0).
- Install **ghi đè** `model`/`effortLevel`/`env` trong `~/.claude/settings.json`, thêm block vào `~/.claude/CLAUDE.md`; uninstall **sót** 2 agent và **không khôi phục** model/env (`install.sh:81-103`, `uninstall.sh:31-72`).

⇒ CSR học: classifier rule-based có confidence margin, fail-open, subagent tiering. **Tránh**: sửa settings global; thay vào đó inject per-launch qua `claude --settings` / `--agents` (xem ARCHITECTURE).

## 6. Hermes Agent — context engineering ✅

| Kỹ thuật | Hermes (file) | Áp dụng cho CSR? |
|---|---|---|
| Trigger nén theo `(context − max_output) × threshold%` (mặc định 0.50; ≥0.75 với window < 512K), đếm token từ usage thật | `agent/context_compressor.py:2644-2676, 2774` | ✅ Dùng làm **chính sách đề xuất `/compact`** dựa trên `context_window.used_percentage` của statusLine |
| Bảo vệ head/tail, tóm tắt phần giữa bằng model phụ | `context_compressor.py:4973-5087` | ❌ Cần sở hữu history; CSR dùng native `/compact` / auto-compact |
| **Template tóm tắt**: Task snapshot, Goal, Constraints (nguyên văn), Completed Actions `[tool:]`, Active State, Blocked, Key Decisions, Errors & Fixes, Relevant Files, Critical Context, Unverified Hypotheses | `:3703-3760` | ✅ Đưa vào **PreCompact hook** (stdout = custom compaction instructions, ≤10.000 ký tự) |
| Fallback tóm tắt deterministic: regex trích user asks, file paths, lỗi | `:3259-3386` | ✅ PreCompact đọc transcript JSONL → sidecar `anchors.md` → **SessionStart(source=compact)** inject lại |
| Prune tool-result cũ (dedup, stub 1 dòng, archive gốc), **không stub vòng tool đang chờ** (tránh chạy lại side effect) | `:3087-3128`, `context_compressor_prune.py` | ⚠️ Chỉ khả thi bằng rewrite body ở proxy ⇒ phá prompt cache, lệch view của Claude Code ⇒ **không làm** ở MVP |
| Checkpoint filesystem bằng shadow git trước tool có side effect | `agent/checkpoints/manager.py:1-50` | ✅ PreToolUse hook (Write/Edit/Bash) — tùy chọn, bổ sung cho file-history native |
| Không bỏ cặp tool_call/tool_result đã thực thi khi resume | `agent/session_persistence.py:536-545` | ✅ Nguyên tắc: CSR **không bao giờ** sửa transcript |
| Credential pool: cooldown 401=5m, 429/402=1h, ưu tiên `reset_at`; 429 subscription với claim `five_hour/seven_day` ⇒ bench cả credential | `agent/credential_pool.py`, `credential_pool_model_cooldowns.py:1-90` | ✅ Đã có tương đương trong TeamClaude |
| Usage: `CanonicalUsage` (input, output, cache_read, cache_write theo TTL) | `agent/usage_pricing.py:67-97` | ✅ Mô hình dữ liệu Usage Tracker |
| Smart model routing | chỉ là config key `enabled: False`, **không có** router per-turn | — |

## 7. Claude Code 2.1.334 — các điểm tích hợp đã xác minh

Nguồn: `claude --help` trên máy + docs chính thức code.claude.com/docs (hooks, statusline, sessions, env-vars, llm-gateway, model-config, authentication, errors).

| Khả năng | Trạng thái | Ghi chú |
|---|---|---|
| `--session-id <uuid>`, `-r/--resume <id>` giữ **cùng session ID**, `-c/--continue`, `--fork-session`, `-n/--name` | ✅ | Transcript `~/.claude/projects/<cwd-encoded>/<id>.jsonl` (định dạng **nội bộ**, có thể đổi) |
| `--settings <file-or-json>` | ✅ | **Inject hooks/statusLine theo từng lần chạy, không sửa `~/.claude/settings.json`** |
| `--model`, `/model` giữa session, `--fallback-model` (≤3), alias `opusplan` | ✅ | |
| Hook **không thể** đổi model | ✅ (NOT FOUND trong docs + model-router README:134) | `PreModelSwitch` chỉ chặn được, `PostModelSwitch` chỉ thêm context |
| `UserPromptSubmit`: `additionalContext`, `decision:block` | ✅ | |
| `PreCompact` stdout ⇒ custom compaction instructions (≤10k ký tự); `PostCompact` có `compact_summary`; `SessionStart.source ∈ {startup,resume,clear,compact,fork}` | ✅ | |
| statusLine stdin: `session_id`, `transcript_path`, `model`, `cost.total_cost_usd` (ước tính), `context_window.*`, `rate_limits.five_hour/seven_day.{used_percentage,resets_at}` | ✅ | `rate_limits` chỉ có với Pro/Max/Ultra và sau response đầu tiên |
| Subagent `model:` frontmatter, `--agents <json>`, `CLAUDE_CODE_SUBAGENT_MODEL` | ✅ | |
| `ANTHROPIC_BASE_URL` với login subscription (gateway phải forward `Authorization` + `anthropic-beta`), `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, `ANTHROPIC_CUSTOM_HEADERS` | ✅ | Remote Control tắt khi base URL không phải api.anthropic.com |
| `--autocompact`, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, `/compact [instr]`, `/context`, `/usage` | ✅ | |
| Retry: `CLAUDE_CODE_MAX_RETRIES` (mặc định 10, max 15), `API_TIMEOUT_MS` (600000) | ✅ | |
| `CLAUDE_CONFIG_DIR` cô lập settings, session history **và login** (Keychain key theo dir) | ✅ | Đổi config dir ⇒ **mất truy cập session/MCP/settings cũ** ⇒ không dùng để xoay account |
| Tool chỉ chạy sau message hoàn chỉnh | ❌ NOT FOUND | Ngược lại, docs gợi ý tool đã xong có thể được giữ ⇒ xem §2.6 |
| Transcript có `message.usage` (input, output, cache_creation, cache_read, service_tier…) và `model` theo từng assistant message | ✅ (đọc 1 file local, chỉ xem key) | Nguồn dữ liệu Usage Tracker; định dạng không cam kết ổn định |

## 8. Tổng hợp: có sẵn / còn thiếu / rủi ro

### 8.1 Đã có sẵn (native) — CSR **không** tự xây lại
| Nhu cầu | Cung cấp bởi |
|---|---|
| Multi-account OAuth, refresh, xoay theo quota 5h/7d/per-model, 429/5xx/timeout, hold khi hết quota, storm control | **TeamClaude** |
| Session continuity khi đổi account (cùng process, cùng session ID, full transcript) | **Claude Code + TeamClaude** |
| Resume sau khi tắt CLI | **Claude Code** (`--resume`) |
| Compact, auto-compact, custom instructions | **Claude Code** |
| Quota 5h/7d hiện tại của session | **Claude Code statusLine** + **TeamClaude `/teamclaude/quota`** |
| Fallback model khi quá tải | **Claude Code** `--fallback-model` |

### 8.2 Còn thiếu — CSR phát triển
1. **Launcher thống nhất** `csr`: đảm bảo proxy chạy, chọn model, sinh session ID, inject settings/hooks per-launch, ghi session registry.
2. **Model Router** (rule-based + LLM classifier tùy chọn) ở **cấp session lúc khởi động** + gợi ý per-prompt (advisory) + subagent tiers.
3. **Session Registry & Recovery**: map CSR session ↔ Claude session ID ↔ cwd ↔ model ↔ account, `csr resume`, side-effect ledger.
4. **Context Optimizer**: PreCompact template, anchors sidecar, SessionStart re-inject, kiểm tra kích thước CLAUDE.md / số MCP tools / skills, chính sách đề xuất `/compact`.
5. **Usage Tracker** hợp nhất: TeamClaude status + transcript usage + statusline snapshots ⇒ SQLite.
6. **Safety/rollback**: backup, `csr doctor`, `csr uninstall` khôi phục nguyên trạng.

### 8.3 Rủi ro chính
| # | Rủi ro | Mức | Giảm thiểu |
|---|---|---|---|
| R1 | TeamClaude lưu token **plaintext** (0600) trong `~/.config/teamclaude.json` — trái yêu cầu "dùng Keychain" | Cao | Xem TD-04: chấp nhận có kiểm soát ở MVP + kiểm tra quyền file + loại khỏi git/backup; phương án Keychain là phase sau |
| R2 | `teamclaude import` làm hỏng login hiện tại của Claude Code (rotate refresh token) | Cao | CSR **cấm** import mặc định; chỉ `teamclaude login` |
| R3 | TeamClaude thay đổi nhanh, đổi tên TeamRouter | Trung bình | Pin version, adapter layer, contract tests |
| R4 | Định dạng transcript JSONL nội bộ có thể đổi | Trung bình | Parser phòng thủ, ưu tiên nguồn documented (statusLine, TeamClaude API) |
| R5 | Tool có side effect có thể chạy lặp khi stream đứt (chưa kiểm chứng) | Trung bình | Side-effect ledger + cảnh báo; không retry ở tầng CSR |
| R6 | ToS: tự động xoay nhiều subscription chưa được Anthropic xác nhận rõ | Trung bình | Chỉ account của chính người dùng, client chính chủ, tắt sx.org/extra-usage; người dùng tự đánh giá |
| R7 | Cache miss + mất thinking block khi đổi org | Thấp | Sticky account (threshold 0.98), cân nhắc `compactBeforeSwitch` (opt-in) |
| R8 | MITM mode đặt `HTTPS_PROXY` cho process con (git/gh/npm trong Bash tool) | Thấp–TB | CSR mặc định **base-URL mode** (TD-05), MITM opt-in |
