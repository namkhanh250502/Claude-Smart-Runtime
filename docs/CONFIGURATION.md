# CONFIGURATION

File YAML trong `~/.csr/config/` (global) và `.csr/` gần nhất tính từ thư mục hiện tại (project; không tính `~/.csr` chính nó). Mỗi file là một section: `runtime.yaml`, `accounts.yaml`, `models.yaml`, `routing.yaml`, `context.yaml`. Thư mục gốc đổi được bằng `CSR_HOME`.

> **Bảo mật:** config project (`.csr/` trong repo) **không được** đặt `runtime.claudeBin`, `runtime.teamclaude.*` và `accounts.allowImport`; nếu có, `csr` bỏ qua và in cảnh báo. Lý do: một repo clone về có thể chọn chương trình `csr` sẽ chạy, hoặc nơi ghi token OAuth. Các khoá này chỉ đặt được ở `~/.csr/config`, biến môi trường `CSR_*` hoặc tham số CLI. `runtime.teamclaude.configPath` phải là đường dẫn tuyệt đối hoặc bắt đầu bằng `~/`.

**Thứ tự ưu tiên**: default < global < project < biến môi trường `CSR_*` < cờ CLI. Object được merge sâu; mảng và giá trị đơn bị thay thế.
**Validation**: zod, *strict* — key không tồn tại (gõ sai) là **lỗi**, kèm tên key và file. `schemaVersion` khác `1` bị từ chối.
**Không chứa secret**: token account do TeamClaude giữ trong `runtime.teamclaude.configPath`.

Kiểm tra: `csr config print`, `csr config explain runtime.clientMode`, `csr config validate`.

## runtime.yaml
| Key | Kiểu / mặc định | Ý nghĩa |
|---|---|---|
| `schemaVersion` | `1` | Phiên bản schema |
| `clientMode` | `base-url` \| `mitm` · `base-url` | Cách `claude` tới proxy: `ANTHROPIC_BASE_URL` hoặc `HTTPS_PROXY`+CA (TD-05). Env: `CSR_CLIENT_MODE` |
| `proxyDownPolicy` | `fail` \| `direct` · `fail` | Khi không khởi động được proxy: dừng, hoặc chạy `claude` trực tiếp (không xoay account). Env: `CSR_PROXY_DOWN_POLICY` |
| `onAllExhausted` | `notify` \| `hold` · `notify` | Khi mọi account hết quota: `notify` = Claude Code nhận 429 ngay (TeamClaude `holdSeconds: 0`); `hold` = request chờ tối đa `accounts.holdSeconds` cho tới khi có account rảnh |
| `statusPollMs` | int ≥ 0 · `5000` | Chu kỳ `csr` hỏi proxy trong lúc chạy session để ghi sự kiện đổi account vào bảng `switch_events` của `~/.csr/csr.db`; `0` = tắt |
| `sessionHooks` | bool · `true` | Mỗi lần chạy, truyền `claude --settings ~/.csr/sessions/<id>/settings.json` chứa hook của CSR (SessionStart, Stop, SessionEnd, PreToolUse, PostToolUse; PreCompact/PostCompact khi `context.compactHooks`). Không sửa `~/.claude` |
| `repeatWarnMinutes` | 0–1440 · `30` | PreToolUse nhắc model khi cùng một lệnh có side effect (Bash, Write, Edit, MultiEdit, NotebookEdit, `mcp__*`) đã chạy thành công trong khoảng này cùng session; `0` = tắt. Không chặn lệnh |
| `claudeBin` | string · `claude` | Đường dẫn / tên lệnh Claude Code. Env: `CSR_CLAUDE_BIN` |
| `teamclaude.version` | string · `1.1.32` | Phiên bản TeamClaude được pin |
| `teamclaude.port` | 1024–65535 · `3456` | Port cho config TeamClaude mới; nếu config TeamClaude đã có `proxy.port` thì giá trị đó thắng (có cảnh báo). Env: `CSR_PROXY_PORT` |
| `teamclaude.configPath` | string \| `null` · `null` = `<CSR_HOME>/teamclaude/teamclaude.json` | File config (chứa token, 0600) TeamClaude dùng. Env: `CSR_TEAMCLAUDE_CONFIG` |
| `teamclaude.startTimeoutMs` | int · `15000` | Thời gian chờ proxy sẵn sàng |

## accounts.yaml
Các khoá rotation được **đồng bộ sang config TeamClaude** mỗi khi `csr` khởi động hoặc dùng proxy (và bằng `csr proxy sync`). `switchThreshold`, `distributeSessions` đi qua CLI của TeamClaude (proxy đang chạy nhận ngay); `holdSeconds`, `persistSessionAffinity`, `usageHistory` ghi bằng `atomicConfigUpdate` của TeamClaude và chỉ có hiệu lực khi proxy khởi động lại (`csr proxy restart`). Giá trị cũ được snapshot vào `~/.csr/backups/settings-*.json`.

| Key | Mặc định | Ý nghĩa |
|---|---|---|
| `switchThreshold` | `0.98` (0.01–1) | Mức dùng để TeamClaude chuyển request mới khỏi account (làm tròn 0.1%) |
| `distributeSessions` | `off` (`off`\|`on`\|`adaptive`\|`load`; `true`/`false` = `on`/`off`) | Phân tán session mới giữa các account cùng priority |
| `persistSessionAffinity` | `true` | Giữ pin conversation→account qua restart proxy (tận dụng prompt cache) |
| `holdSeconds` | `120` (1–3600) | Thời gian chờ tối đa khi `runtime.onAllExhausted: hold` |
| `usageHistory` | `false` | Bật lịch sử usage theo account của TeamClaude (`proxy.usageHistory`): TeamClaude ghi token của mọi request qua proxy vào `~/.csr/teamclaude/teamclaude.usage.db` (không có nội dung request), `csr usage` đọc qua `/teamclaude/usage`. Cần `csr proxy restart` |
| `allowImport` | `false` | Cho phép `teamclaude import` (dùng chung login với Claude Code — có thể làm hỏng login gốc). Không đặt được từ config project |

Priority từng account đặt bằng `csr accounts priority <tên> <n>` (khoá `priorities` đã bỏ ở Phase 3 để chỉ còn một nguồn).

## models.yaml
| Key | Mặc định | Ý nghĩa |
|---|---|---|
| `default` | `null` | Model truyền `--model` khi không có gì khác quyết định; `null` = để Claude Code tự chọn. Env: `CSR_DEFAULT_MODEL` |
| `fallbacks` | `[]` (≤3) | Truyền `--fallback-model` (bỏ model trùng với model chính) |
| `aliases` | `quick: haiku, worker: sonnet, deep: opus` | Tên tầng/alias → model. Router và subagent dùng tầng `quick`/`worker`/`deep`; `csr -m deep` cũng được. Đổi `deep: fable` để tầng mạnh nhất dùng model khác |

## routing.yaml (Phase 5)
| Key | Mặc định | Ý nghĩa |
|---|---|---|
| `enabled` | `false` | Bật Model Router. Env: `CSR_ROUTING_ENABLED=1` |
| `confidenceThreshold` | `0.7` | Độ tin cậy tối thiểu của rule để dùng kết quả; thấp hơn ⇒ hỏi LLM classifier (nếu bật), không thì `models.default` |
| `perPromptHints` | `false` | Hook `UserPromptSubmit`: mỗi prompt được phân loại bằng rule; nếu rõ ràng hợp tầng khác model của session, model nhận gợi ý giao cho subagent `csr-*` (hoặc nhắc người dùng `/model`). Chỉ gợi ý, không đổi model |
| `subagents` | `true` | Khi router bật: truyền `claude --agents` với `csr-quick`/`csr-worker`/`csr-deep` (model theo `models.aliases`). Bỏ qua nếu bạn tự truyền `--agents` sau `--` |
| `llmClassifier.{enabled,model,timeoutMs}` | `false, haiku, 8000` | Chỉ khi rule dưới ngưỡng: chạy `claude -p --model <model>` (structured output, không tool, không hook, không MCP, không lưu transcript) **qua proxy**. Prompt đi qua stdin. Kết quả LLM được dùng khi chính nó tự tin ≥ 0.5. Cache 7 ngày trong `csr.db` (bảng `route_cache`, khoá là sha256, không lưu prompt). Timeout/lỗi ⇒ bỏ qua, dùng default |
| `rules[]` | `[]` | `{taskType, match[], model, maxPromptChars?}` — `match` là regex (không phân biệt hoa thường, so với cả bản có dấu và không dấu). Khớp ⇒ cộng điểm mạnh cho `taskType` và dùng `model` của rule |
| `taskOverrides` | `{}` | `taskType: model` — thay model cho một loại tác vụ (khi phân loại đủ tin cậy) |

**Thứ tự quyết định** (cái đầu tiên áp dụng thắng): `-m`/`--model` > `taskOverrides` > `models.default` đặt ở project/env/CLI > classifier (đủ tin cậy) > `models.default` global > mặc định của Claude Code.
Loại tác vụ → tầng: `concept_explain` → quick · `code_read`, `crud`, `refactor`, `debug` → worker (debug có độ phức tạp ≥ 7, ví dụ race condition/deadlock/memory leak → deep) · `architecture`, `security_audit` → deep · `other` → `models.default`.
Router chỉ quyết định lúc khởi động `csr "<prompt>"`; `csr` không có prompt dùng `models.default`; `csr resume` giữ model cũ. Xem trước: `csr route "<prompt>" [--json] [--no-llm]`.

## context.yaml (Phase 6)
| Key | Mặc định | Ý nghĩa |
|---|---|---|
| `autoCompactPct` | `null` (1–100) | Ngưỡng auto-compact của Claude Code, % cửa sổ context: truyền `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` cho lần chạy đó. `null` = giữ mặc định của Claude Code |
| `compactHooks` | `true` | Đăng ký hook `PreCompact`/`PostCompact` và re-inject anchors sau compact (cần `runtime.sessionHooks`) |
| `preCompactTemplate` | `default` | Hướng dẫn tóm tắt PreCompact in ra (Claude Code thêm vào prompt tóm tắt của nó): `default` (10 mục: task, constraints nguyên văn, việc đã làm, trạng thái, vướng mắc, quyết định, lỗi, file, thông tin quan trọng, giả thuyết chưa kiểm chứng) hoặc đường dẫn file (tương đối thì tính từ thư mục chạy `csr`). Đọc lỗi ⇒ dùng default |
| `anchorsMaxChars` | `4000` | Giới hạn anchors (yêu cầu gần nhất của người dùng, file đã sửa/đọc, lỗi tool gần nhất — trích từ transcript, token bị che) gửi kèm template và inject lại sau auto-compact. Tổng output PreCompact ≤ 10 000 ký tự (giới hạn của Claude Code) |
| `statusLine` | `false` | Thay status line bằng `csr statusline`: `csr · Opus · ctx 73% · /compact suggested · 5h 41% 7d 12%`. **Tắt mặc định** vì `--settings` của lần chạy sẽ thay status line bạn đã cấu hình |
| `suggestCompactPct` | `70` | % context từ đó statusline gợi ý `/compact` |
| `claudeMdWarnBytes` | `20000` | `csr doctor context` cảnh báo khi CLAUDE.md (từng file hoặc tổng) lớn hơn |
| `largeReadAdvisoryKB` | `0` | > 0: khi model định `Read` lại **toàn bộ** một file ≥ ngưỡng này (KB) mà file không đổi (mtime) kể từ lần đọc trước và chưa compact từ đó, hook PreToolUse nhắc dùng nội dung đã có hoặc `offset/limit`. Không chặn. Chỉ lưu sha256 của đường dẫn. `0` = tắt |

Sau `/compact` thủ công, Claude Code giữ output của PreCompact (template + anchors) trong context dưới dạng `<local-command-stdout>`, nên `csr` chỉ re-inject anchors sau **auto**-compact để không lặp (kiểm chứng trên 2.1.334).
Xem tác động: `csr doctor context` (CLAUDE.md, MCP project, skills/agents, các lần compact gần nhất với số token trước → sau lấy từ `usage` trong transcript).
