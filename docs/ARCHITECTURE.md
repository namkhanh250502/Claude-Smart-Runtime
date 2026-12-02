# ARCHITECTURE — Claude Smart Runtime (CSR)

> Trạng thái: **ĐỀ XUẤT** (chưa triển khai). Căn cứ: [RESEARCH.md](RESEARCH.md).
> Nhãn: 🟦 **NATIVE** = dùng nguyên của Claude Code / TeamClaude · 🟩 **CSR** = runtime tự phát triển.

## 1. Nguyên tắc

1. **Orchestrator, không phải proxy mới.** CSR điều phối 3 thành phần có sẵn: Claude Code CLI (execution engine), TeamClaude (account pool + proxy), và lớp CSR mỏng (launcher, router, registry, optimizer, tracker).
2. **Không sửa cấu hình global.** Mọi hook/statusLine/agents được inject **theo từng lần chạy** bằng `claude --settings <file>` và `--agents`. `~/.claude/settings.json`, `~/.claude.json`, Keychain của Claude Code **không bị đụng tới**.
3. **Không sửa transcript / không rewrite request body.** Context optimization chỉ qua cơ chế được document (compact, hooks, CLAUDE.md).
4. **Không retry ở tầng CSR.** Retry thuộc TeamClaude (trước khi trả header) và Claude Code (sau đó). CSR chỉ quan sát và ghi nhận.
5. **Fail-open.** Hook/statusline của CSR lỗi thì Claude Code vẫn chạy bình thường (exit 0, timeout ngắn).
6. **Rollback 1 lệnh.** `claude` gốc luôn chạy được độc lập; `csr uninstall` xóa toàn bộ dấu vết CSR.

## 2. Tổng quan

```
┌──────────────────────────── csr (Node/TS CLI) ─────────────────────────────┐
│ CLI Interface ─► Config Manager ─► Model Router (Task Classifier)          │
│      │                                  │                                  │
│      ▼                                  ▼                                  │
│ Session Manager ──► Launcher ──spawn──► claude --session-id/--resume       │
│      │                 │                 --model X --settings csr.json      │
│      │                 │                 env: ANTHROPIC_BASE_URL=proxy      │
│      │                 ▼                        │                          │
│      │         Account Manager ◄─HTTP─► TeamClaude server :3456 ◄──────────┘
│      │         Quota Manager             (pool, rotate, refresh, 429)  │
│      ▼                                          │                       ▼
│ SQLite (~/.csr/csr.db) ◄── Usage Tracker ◄── hooks/statusline (csr hook …) │
│                              Context Optimizer (PreCompact/SessionStart)  │
└────────────────────────────────────────────────────────────────────────────┘
```

Luồng `csr` (mặc định):
1. Load config + validate → 2. `AccountManager.ensureProxy()` (khởi động TeamClaude headless/LaunchAgent nếu chưa chạy, health check) → 3. `ModelRouter.route()` (từ prompt đầu nếu có, cấu hình project, override) → 4. `SessionManager.create()` sinh UUID → 5. `Launcher` dựng env + `--settings` tạm → `spawn('claude', …, {stdio:'inherit'})` → 6. hooks gửi sự kiện về `csr hook <event>` → SQLite → 7. khi `claude` thoát: ghi exit status, lưu checkpoint metadata.

Nếu proxy không khả dụng: hỏi/fallback theo `runtime.proxyDownPolicy` = `fail` (mặc định) | `direct` (chạy `claude` không qua proxy, cảnh báo rõ).

## 3. Module

Mỗi module là một thư mục `src/<module>/` với `index.ts` export interface; phụ thuộc qua constructor injection để test.

### 3.1 Configuration Manager 🟩
- **Trách nhiệm**: đọc `~/.csr/config/*.yaml` + `<project>/.csr/*.yaml` (override), merge default → file → env (`CSR_*`) → CLI flags; validate bằng **zod**; `schemaVersion` + migration.
- **Input/Output**: paths, env, argv → `ResolvedConfig` (immutable).
- **Lỗi**: file sai schema hoặc key không tồn tại (gõ sai) ⇒ in key + file nguồn, exit 2 (schema strict — đã triển khai Phase 0).
- **Test**: unit (merge precedence, migration, env override), snapshot `csr config --print`.

```ts
export interface ConfigManager {
  load(opts: { cwd: string; env: NodeJS.ProcessEnv; cli: Partial<CliOverrides> }): Promise<ResolvedConfig>;
  explain(key: string): ConfigProvenance; // giá trị đến từ default/file/env/cli
}
export interface ResolvedConfig {
  schemaVersion: 1;
  runtime: RuntimeConfig; accounts: AccountsConfig; models: ModelsConfig;
  routing: RoutingConfig; context: ContextConfig;
}
```

### 3.2 Account Manager 🟦+🟩 (adapter TeamClaude)
- **Trách nhiệm**: vòng đời proxy (start/stop/health), liệt kê account, thêm account (**gọi `teamclaude login` tương tác**), disable/enable/priority, pin session. **Không** đọc/ghi token trực tiếp.
- **Phụ thuộc**: `TeamClaudeAdapter` (spawn CLI có phiên bản đã pin + HTTP control API `127.0.0.1:<port>`).
- **Luồng thêm account**: `csr accounts add` → snapshot metadata (không token) vào `~/.csr/backups` → `teamclaude login --oauth` (stdio inherit, người dùng đăng nhập trên trình duyệt) → siết quyền 0700/0600 → đọc lại danh sách. `import` bị chặn trừ khi `accounts.allowImport: true`.
- **Lỗi**: proxy không lên trong `startTimeoutMs` ⇒ `ProxyUnavailableError`; account `error` ⇒ hiển thị lệnh `csr accounts relogin <name>`.
- **Bảo mật**: redact mọi chuỗi khớp `sk-ant-[a-z0-9]+-…` trong log; không bao giờ log body config TeamClaude.
- **Test**: unit với fake adapter; contract test với TeamClaude thật trên **config dir tạm** (`XDG_CONFIG_HOME=tmp`) + upstream mock.

```ts
export interface AccountManager {
  ensureProxy(): Promise<ProxyEndpoint>;           // {baseUrl, mode:'base-url'|'mitm', env}
  list(): Promise<AccountStatus[]>;
  add(opts: { name?: string; longLived?: boolean }): Promise<void>; // interactive
  setEnabled(name: string, enabled: boolean): Promise<void>;
  setPriority(name: string, p: number): Promise<void>;
  pinSession(claudeSessionId: string, account: string | null): Promise<void>;
}
export interface AccountStatus {
  name: string; tier?: string; org?: string; state: 'active'|'available'|'exhausted'|'rate_limited'|'error'|'disabled';
  quota: QuotaSnapshot; activeConversations?: number;
}
```

### 3.3 Quota Manager 🟦 (đọc) + 🟩 (tổng hợp)
- **Trách nhiệm**: hợp nhất quota từ `GET /teamclaude/quota` (fleet + per account, 5h/7d/Sonnet/Fable) và `rate_limits` từ statusLine (session hiện tại). **Quyết định xoay vẫn thuộc TeamClaude**; CSR chỉ cấu hình `switchThreshold`, `holdSeconds`, `distributeSessions` qua adapter và hiển thị.
- **Chính sách khi tất cả hết quota**: `runtime.onAllExhausted` = `notify` (mặc định: Claude Code nhận 429 kèm reset time) | `hold` (đặt `holdSeconds` của TeamClaude) .
- **Không suy diễn**: field nào provider không trả ⇒ `null`, hiển thị `—`.

```ts
export interface QuotaSnapshot {
  fiveHour?: Window | null; sevenDay?: Window | null;
  perModel?: Record<'sonnet'|'fable'|string, Window | null>;
  source: 'teamclaude-headers'|'teamclaude-probe'|'statusline'; observedAt: number;
}
export interface Window { usedPct: number | null; resetsAt: number | null; status?: 'allowed'|'rejected'|null }
```

### 3.4 Session Manager 🟩
Phân biệt rõ các khái niệm:

| Khái niệm | Chủ sở hữu | CSR làm gì |
|---|---|---|
| Claude Code Session ID | Claude Code | CSR **sinh UUID** và truyền `--session-id`; resume bằng `--resume <id>` (giữ nguyên ID) |
| Conversation history | Claude Code (JSONL) | Chỉ đọc (usage, anchors) |
| OAuth account | TeamClaude | Ghi nhận account phục vụ (từ status), pin khi người dùng yêu cầu |
| Proxy session/affinity | TeamClaude (`x-claude-code-session-id`) | Bật `distributeSessions` + `persistSessionAffinity` tùy cấu hình |
| Prompt cache | Anthropic (theo org, TTL ngắn) | Không kiểm soát; hạn chế xoay |
| Tool execution state | Claude Code | Ledger PostToolUse (chỉ để phát hiện lặp, không replay) |

- **Registry** (SQLite `sessions`): `csr_id, claude_session_id, cwd, model, name, created_at, last_seen_at, status(running|exited|crashed), exit_code, last_account`.
- **Resume**: `csr resume [id|--last]` ⇒ `claude --resume <claude_session_id>` trong đúng `cwd`, cùng `--settings`, model theo lựa chọn cũ (hoặc override). Session không có file JSONL ⇒ báo lỗi rõ.
- **Checkpoint cho task dài**: (a) native file-history/`/rewind` của Claude Code; (b) `PreCompact` + `Stop` hook ghi `anchors` (mục tiêu, file đang sửa, quyết định, lỗi) vào `~/.csr/sessions/<id>/anchors.md`; (c) tùy chọn shadow-git snapshot trước Write/Edit (Phase 6, opt-in).
- **Side-effect ledger**: `PostToolUse` cho `Bash|Write|Edit|mcp__*` ghi `(session, tool_use_id, tool, hash(input), ts)`. `PreToolUse` cảnh báo (không chặn, `additionalContext`) nếu cùng `hash(input)` của tool **không idempotent** đã chạy thành công trong N phút trước đó cùng session.
- **Streaming bị rate-limit** (tóm tắt từ RESEARCH §2.6): trước header ⇒ TeamClaude failover trong suốt; sau header ⇒ kết nối bị hủy, Claude Code retry/tiếp tục. CSR: ghi sự kiện (`StopFailure`/API error hook nếu có), đếm retry, **không** tự resend.

```ts
export interface SessionManager {
  create(input: { cwd: string; model: ModelChoice; name?: string }): Promise<CsrSession>;
  resume(ref: { csrId?: string; claudeSessionId?: string; last?: boolean; cwd: string }): Promise<CsrSession>;
  markExited(csrId: string, code: number | null, signal?: string): Promise<void>;
  list(filter?: { cwd?: string; status?: SessionStatus }): Promise<CsrSession[]>;
}
```

### 3.5 Model Router + Task Classifier 🟩
**Ràng buộc thực tế (đã xác minh)**: hook không đổi được model main conversation; `/model` và `--model` thì được. Do đó 3 tầng:

| Tầng | Cơ chế | Khi nào |
|---|---|---|
| **L1 – Session-level** (chính) | Chọn `--model` khi launch dựa trên prompt ban đầu (`csr "…"`), cấu hình project, flag `--model` | Mỗi lần `csr` / `csr resume` |
| **L2 – Subagent tiering** | Inject `--agents` gồm `csr-quick` (haiku), `csr-worker` (sonnet), `csr-deep` (opus) với `model:` | Luôn có; model chính tự quyết định ủy thác |
| **L3 – Per-prompt advisory** | `UserPromptSubmit` hook: classifier rule-based; nếu khác model hiện tại với độ tin cậy cao ⇒ `additionalContext` gợi ý ủy thác subagent hoặc nhắc người dùng `/model` | Opt-in (`routing.perPromptHints: true`) |

**Không** đổi model giữa một tác vụ: router chỉ quyết định tại thời điểm launch; giữa session chỉ gợi ý.

**Classifier**:
1. Rule engine (regex/keyword có trọng số + tín hiệu: độ dài prompt, số file/đường dẫn nhắc tới, từ khóa "architecture/security audit/race condition/refactor/CRUD/explain"). Kết quả có `confidence = f(margin giữa top-1 và top-2)`.
2. Nếu `confidence < routing.confidenceThreshold` **và** `routing.llmClassifier.enabled`: gọi LLM nhẹ **qua chính Claude Code** (`claude -p --model haiku --output-format json --json-schema … --settings <no-hooks>` đi qua proxy) — không cần API key riêng, tuân thủ "client chính chủ". Timeout 8s, cache theo hash prompt, fail-open về default.
3. Policy: override thủ công > task override > project config > classifier (nếu đủ confidence) > `models.default`. Model không khả dụng ⇒ `--fallback-model` từ `models.fallbacks`.

```ts
export interface Classification {
  taskType: 'concept_explain'|'code_read'|'crud'|'refactor'|'debug'|'architecture'|'security_audit'|'other';
  complexity: number; // 1..10
  recommendedModel: ModelAlias; confidence: number; // 0..1
  reason: string; source: 'rules'|'llm'|'override'|'default';
}
export interface TaskClassifier { classify(prompt: string, ctx: ClassifyContext): Promise<Classification> }
export interface ModelRouter {
  route(input: { prompt?: string; cwd: string; override?: ModelAlias }): Promise<{ model: ModelAlias; fallbacks: ModelAlias[]; decision: Classification }>;
}
```
- **Test**: bảng golden ~100 prompt (VI + EN) → model kỳ vọng; đo accuracy, không gọi LLM trong unit test (mock).

### 3.6 Context Optimizer 🟦 (native compact) + 🟩 (hooks, audit)
| Chức năng | Cơ chế |
|---|---|
| Ngưỡng auto-compact | Truyền `--autocompact`/`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` theo `context.autoCompactPct` (chỉ khi người dùng đặt) |
| Giữ quyết định/file/symbol khi compact | `PreCompact` hook in **template tóm tắt** (học Hermes) + anchors hiện có ⇒ Claude Code dùng làm custom instructions |
| Khôi phục sau compact | `SessionStart(source=compact)` inject `anchors.md` (giới hạn `context.anchorsMaxChars`) |
| Cảnh báo context lớn | statusLine hiển thị `context_window.used_percentage`; vượt `context.suggestCompactPct` ⇒ gợi ý `/compact` |
| Kiểm soát CLAUDE.md | `csr doctor context`: đo kích thước CLAUDE.md (global/project/nested), cảnh báo > ngưỡng, **chỉ báo cáo, không tự sửa** |
| Kiểm soát MCP/Skills | `csr doctor context`: liệt kê MCP servers/skills đang nạp (từ settings & `.mcp.json`), gợi ý `--strict-mcp-config` profile; không sửa file |
| Tránh đọc lại file lớn | Advisory `PreToolUse(Read)`: file > N KB đã đọc trong session và không đổi mtime ⇒ `additionalContext` nhắc dùng offset/limit (opt-in) |
| Đo trước/sau | Usage Tracker so sánh `context_window` trước/sau compact (PostCompact) và input tokens/turn |

Không làm: rewrite body ở proxy, xóa/sửa transcript, tự tóm tắt bằng engine riêng (để phase sau nếu đo cho thấy cần).

### 3.7 Usage Tracker 🟩
- **Nguồn**: (1) statusLine stdin (`csr statusline`) — snapshot mỗi lần render, throttle 5s; (2) hooks `Stop`, `PostCompact`, `SessionEnd`; (3) transcript JSONL `message.usage` (parse incremental theo offset, phòng thủ); (4) TeamClaude `/teamclaude/status` (account phục vụ, số lần switch, retry/429 nếu có trong status JSON).
- **Lưu**: SQLite `usage_events(session, ts, model, input, output, cache_read, cache_write, source)`, `quota_snapshots`, `switch_events`, `compact_events`.
- **Chỉ số**: theo session/model/account/ngày; số lần chuyển account, retry, compact; context trước/sau compact. Trường không có dữ liệu ⇒ `null`.
- **Đầu ra**: `csr usage`, `csr status`, statusline 1 dòng: `opus · acct a (5h 42% · 7d 61%) · ctx 38% · $~1.2`.

### 3.8 CLI Interface 🟩 (Commander.js)
Thiết kế subcommand (khả thi hơn flag kiểu `--status` vì flag lạ sẽ xung đột với flags truyền cho `claude`):

| Lệnh | Mô tả |
|---|---|
| `csr [prompt] [-m model] [-- <args claude>]` | Chạy Claude Code qua runtime |
| `csr resume [id] [--last]` | Resume session (cùng session ID) |
| `csr sessions [--all]` | Danh sách session |
| `csr status` | Proxy, account hiện tại, quota, session đang chạy |
| `csr accounts [list|add|relogin|disable|enable|priority|remove]` | Quản lý account (bọc TeamClaude) |
| `csr quota` | Quota 5h/7d/per-model mọi account |
| `csr usage [--session id] [--since 7d]` | Thống kê token/model/account |
| `csr route "<prompt>"` | Dry-run Model Router, in Classification |
| `csr doctor [context]` | Kiểm tra môi trường, quyền file, phiên bản; `context`: CLAUDE.md, MCP, skills, token trước/sau compact (thay cho `compact-advice` dự kiến ban đầu) |
| `csr config [print|explain <key>|validate|path]` | Cấu hình (không có `edit`: sửa file YAML trực tiếp) |
| `csr proxy [install|start|stop|restart|sync|logs]` | Điều khiển TeamClaude |
| `csr hook <event>` / `csr statusline` | Nội bộ, được gọi từ Claude Code |
| `csr uninstall [--purge] [--dry-run] [--yes]` | Rollback: mặc định giữ config/account/csr.db; `--purge` xoá toàn bộ `~/.csr` |

`--status`, `--accounts`, `--quota`, `--usage`, `--config`, `--doctor`, `--resume`, `--sessions`, `--route`, `--uninstall` được **alias** sang subcommand khi là tham số đầu tiên (`csr --status` ⇒ `csr status`); `-m/--model` là option thật.

### 3.9 Logging & Monitoring 🟩
- **Pino** JSON → `~/.csr/logs/csr-YYYYMMDD.log` (rotate 7 ngày), level qua `CSR_LOG_LEVEL`. Hook chạy trong process ngắn ⇒ ghi log đồng bộ, không in ra stdout (stdout của hook có ý nghĩa với Claude Code).
- **Redaction** bắt buộc: `authorization`, `accessToken`, `refreshToken`, `apiKey`, regex `sk-ant-\w+-[\w-]+`. Unit test đảm bảo redaction.
- Không ghi prompt nội dung đầy đủ vào log (chỉ hash + độ dài), trừ khi `CSR_LOG_PROMPTS=1`.

## 4. Lưu trữ
```
~/.csr/
├── config/{runtime,accounts,models,routing,context}.yaml   # không chứa secret
├── csr.db                     # SQLite (better-sqlite3), WAL
├── sessions/<csr_id>/{settings.json, anchors.md}
├── logs/
└── backups/<timestamp>/       # trước mọi thao tác có rủi ro
```
Secrets: token account do TeamClaude giữ trong file riêng của CSR `~/.csr/teamclaude/teamclaude.json` (0600, truyền qua `TEAMCLAUDE_CONFIG`, tách khỏi `~/.config/teamclaude.json` — xem TD-04). CSR không lưu secret nào; nếu cần (vd. proxy key remote) ⇒ macOS Keychain qua `security` CLI, service `claude-smart-runtime`.

## 5. Error handling tổng hợp
| Lỗi | Phát hiện | Xử lý |
|---|---|---|
| Proxy không chạy | health check | start; thất bại ⇒ theo `proxyDownPolicy` |
| Account 429/hết quota | TeamClaude | TeamClaude xoay; CSR ghi `switch_events` (JSONL ở Phase 3, SQLite từ Phase 4) |
| Tất cả hết quota | TeamClaude 429 + `/quota` | `notify` (in thời điểm reset sớm nhất) hoặc `hold` |
| OAuth hết hạn/không refresh | `/teamclaude/status` state `error` | thông báo `csr accounts relogin <name>` |
| Proxy restart | Claude Code retry | ghi sự kiện; affinity khôi phục nếu `persistSessionAffinity` |
| Claude Code crash | exit code ≠ 0 / signal | registry `crashed`; in lệnh `csr resume` |
| Model không khả dụng | 4xx model / quá tải | `--fallback-model` native |
| Context vượt giới hạn | Claude Code auto-compact | PreCompact template + anchors |
| Hook CSR lỗi | exception | log, exit 0 (fail-open) |

## 6. Cấu hình (đề xuất, chi tiết từng thuộc tính sẽ ở `docs/CONFIGURATION.md` ở Phase 0)

`~/.csr/config/` (global) và `<project>/.csr/` (override theo project). Ưu tiên: CLI > env `CSR_*` > project > global > default. Mọi file có `schemaVersion: 1`, validate bằng zod. **Không chứa secret.**

```yaml
# runtime.yaml
schemaVersion: 1
clientMode: base-url          # base-url | mitm  (TD-05)
proxyDownPolicy: fail         # fail | direct
onAllExhausted: notify        # notify | hold
holdSeconds: 0
teamclaude: { version: "1.1.32", port: 3456 }

# accounts.yaml  (metadata; token do TeamClaude giữ)
schemaVersion: 1
switchThreshold: 0.98
distributeSessions: false
persistSessionAffinity: true
allowImport: false            # R2
priorities: { "me@personal.com": 0, "me@work.com": 1 }

# models.yaml
schemaVersion: 1
default: sonnet
fallbacks: [sonnet, haiku]
aliases: { quick: haiku, worker: sonnet, deep: opus }

# routing.yaml
schemaVersion: 1
enabled: true
confidenceThreshold: 0.7
perPromptHints: false
llmClassifier: { enabled: false, model: haiku, timeoutMs: 8000 }
rules:                        # có thể mở rộng
  - { taskType: security_audit, match: ["security audit", "pentest", "lỗ hổng"], model: opus }
  - { taskType: architecture,   match: ["kiến trúc", "architecture", "system design"], model: opus }
  - { taskType: crud,           match: ["crud", "nestjs (controller|service|module)"], model: sonnet }
  - { taskType: concept_explain, match: ["là gì", "what is", "explain"], model: haiku, maxPromptChars: 400 }
taskOverrides: { refactor: sonnet }

# context.yaml
schemaVersion: 1
autoCompactPct: null          # null = giữ mặc định Claude Code
suggestCompactPct: 70
preCompactTemplate: default   # default | path tới file
anchorsMaxChars: 4000
claudeMdWarnBytes: 20000
largeReadAdvisoryKB: 0        # 0 = tắt
```
