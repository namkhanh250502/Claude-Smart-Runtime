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
| `sessionHooks` | bool · `true` | Mỗi lần chạy, truyền `claude --settings ~/.csr/sessions/<id>/settings.json` chứa hook của CSR (SessionStart, Stop, SessionEnd, PreToolUse, PostToolUse). Không sửa `~/.claude` |
| `repeatWarnMinutes` | 0–1440 · `30` | PreToolUse nhắc model khi cùng một lệnh có side effect (Bash, Write, Edit, MultiEdit, NotebookEdit, `mcp__*`) đã chạy thành công trong khoảng này cùng session; `0` = tắt. Không chặn lệnh |
| `claudeBin` | string · `claude` | Đường dẫn / tên lệnh Claude Code. Env: `CSR_CLAUDE_BIN` |
| `teamclaude.version` | string · `1.1.32` | Phiên bản TeamClaude được pin |
| `teamclaude.port` | 1024–65535 · `3456` | Port cho config TeamClaude mới; nếu config TeamClaude đã có `proxy.port` thì giá trị đó thắng (có cảnh báo). Env: `CSR_PROXY_PORT` |
| `teamclaude.configPath` | string · `~/.csr/teamclaude/teamclaude.json` | File config (chứa token, 0600) TeamClaude dùng. Env: `CSR_TEAMCLAUDE_CONFIG` |
| `teamclaude.startTimeoutMs` | int · `15000` | Thời gian chờ proxy sẵn sàng |

## accounts.yaml
Các khoá rotation được **đồng bộ sang config TeamClaude** mỗi khi `csr` khởi động hoặc dùng proxy (và bằng `csr proxy sync`). `switchThreshold`, `distributeSessions` đi qua CLI của TeamClaude (proxy đang chạy nhận ngay); `holdSeconds`, `persistSessionAffinity` ghi bằng `atomicConfigUpdate` của TeamClaude và chỉ có hiệu lực khi proxy khởi động lại (`csr proxy restart`). Giá trị cũ được snapshot vào `~/.csr/backups/settings-*.json`.

| Key | Mặc định | Ý nghĩa |
|---|---|---|
| `switchThreshold` | `0.98` (0.01–1) | Mức dùng để TeamClaude chuyển request mới khỏi account (làm tròn 0.1%) |
| `distributeSessions` | `off` (`off`\|`on`\|`adaptive`\|`load`; `true`/`false` = `on`/`off`) | Phân tán session mới giữa các account cùng priority |
| `persistSessionAffinity` | `true` | Giữ pin conversation→account qua restart proxy (tận dụng prompt cache) |
| `holdSeconds` | `120` (1–3600) | Thời gian chờ tối đa khi `runtime.onAllExhausted: hold` |
| `allowImport` | `false` | Cho phép `teamclaude import` (dùng chung login với Claude Code — có thể làm hỏng login gốc). Không đặt được từ config project |

Priority từng account đặt bằng `csr accounts priority <tên> <n>` (khoá `priorities` đã bỏ ở Phase 3 để chỉ còn một nguồn).

## models.yaml
| Key | Mặc định | Ý nghĩa |
|---|---|---|
| `default` | `null` | Model truyền `--model` khi không có gì khác quyết định; `null` = để Claude Code tự chọn. Env: `CSR_DEFAULT_MODEL` |
| `fallbacks` | `[]` (≤3) | Truyền `--fallback-model` (bỏ model trùng với model chính) |
| `aliases` | `quick: haiku, worker: sonnet, deep: opus` | Tên tầng dùng cho subagent (Phase 5) |

## routing.yaml (Phase 5)
| Key | Mặc định | Ý nghĩa |
|---|---|---|
| `enabled` | `false` | Bật Model Router. Env: `CSR_ROUTING_ENABLED=1` |
| `confidenceThreshold` | `0.7` | Dưới ngưỡng thì dùng LLM classifier (nếu bật) hoặc default |
| `perPromptHints` | `false` | Hook `UserPromptSubmit` gợi ý model/subagent |
| `llmClassifier.{enabled,model,timeoutMs}` | `false, haiku, 8000` | Classifier LLM qua `claude -p` |
| `rules[]` | `[]` | `{taskType, match[], model, maxPromptChars?}` |
| `taskOverrides` | `{}` | `taskType: model` |

## context.yaml (Phase 6)
| Key | Mặc định | Ý nghĩa |
|---|---|---|
| `autoCompactPct` | `null` | Ngưỡng auto-compact truyền cho Claude Code; `null` = giữ mặc định |
| `suggestCompactPct` | `70` | % context để statusline gợi ý `/compact` |
| `preCompactTemplate` | `default` | Template hướng dẫn tóm tắt cho PreCompact hook |
| `anchorsMaxChars` | `4000` | Giới hạn anchors inject lại sau compact |
| `claudeMdWarnBytes` | `20000` | Cảnh báo CLAUDE.md lớn |
| `largeReadAdvisoryKB` | `0` | Nhắc khi đọc lại file lớn; `0` = tắt |
