# TEST PLAN — Claude Smart Runtime

## 1. Chiến lược
| Lớp | Công cụ | Phạm vi |
|---|---|---|
| Unit | vitest | config merge/validate, classifier, policy, redaction, parser transcript, SQLite repo, hook I/O |
| Contract | vitest + TeamClaude pinned | shape của `/teamclaude/status`, `/quota`, output `teamclaude env` |
| Integration | vitest + **mock upstream** + TeamClaude thật + fake `claude` | luồng proxy/429/resume/hook |
| E2E thủ công | Claude Code thật + account thật | các kịch bản không giả lập an toàn được; ghi bằng chứng |

**Mock upstream**: HTTP server giả `api.anthropic.com` (`/v1/messages` SSE), điều khiển được: header `anthropic-ratelimit-unified-{5h,7d,7d_oi}-{utilization,reset,status}`, 429 có/không `retry-after`, 5xx/529, đứt stream sau N bytes, 401 cho token hết hạn, endpoint `/v1/oauth/token` giả.
**Fake claude**: script Node gửi request theo kịch bản tới `ANTHROPIC_BASE_URL`, ghi lại response — dùng cho test không cần CLI thật.
Mọi test tự động dùng `XDG_CONFIG_HOME`/`HOME` tạm, **không bao giờ** dùng token hoặc `~/.claude` thật.

## 2. Kịch bản bắt buộc

| # | Kịch bản | Loại | Kỳ vọng |
|---|---|---|---|
| 1 | Một tài khoản bình thường | Int + E2E | Request đi qua proxy, usage ghi SQLite (transcript + lịch sử TeamClaude theo account khớp số API trả về) |
| 2 | Ba tài khoản đồng thời | Int | Sticky trên account ưu tiên; `distributeSessions` phân tán khi bật |
| 3 | Một account HTTP 429 rate-limit | Int | Không xoay; chờ ≤60s hoặc 1 hop sang account rảnh; client không thấy lỗi |
| 4 | Hết quota 5h | Int | 429 `5h-status: rejected` ⇒ xoay + resend; `switch_events` +1 |
| 5 | Hết quota 7d | Int | Như #4 với bucket 7d; account không được chọn lại tới reset |
| 6 | Tất cả hết quota | Int | `notify`: client nhận 429 + thời điểm reset sớm nhất; `hold`: kết nối giữ tới khi mock reset |
| 7 | OAuth token hết hạn | Int | Proxy refresh (mock token endpoint); refresh fail ⇒ account `error`, `csr status` hiện lệnh relogin |
| 8 | Proxy khởi động lại | Int | Request đang bay bị cắt, fake client retry thành công; affinity khôi phục khi bật persist |
| 9 | Claude Code CLI khởi động lại | E2E | `csr resume --last` mở lại đúng session ID + cwd |
| 10 | Resume session | Unit+E2E | Registry → `claude --resume <id>`; session thiếu JSONL ⇒ lỗi rõ ràng |
| 11 | Hai session song song | Int | SQLite không lock lỗi; usage/ledger tách đúng session |
| 12 | Streaming gặp lỗi | Int + E2E | Lỗi trước header ⇒ failover trong suốt; sau header ⇒ kết nối hủy, client retry; CSR ghi sự kiện, không resend |
| 13 | Model không khả dụng | Int | `--fallback-model` được truyền; router fallback theo `models.fallbacks` |
| 14 | Context vượt giới hạn | E2E | Auto-compact native kích hoạt; PreCompact template được dùng (kiểm tra `compact_summary` có các mục) |
| 15 | Compact và resume | E2E | Sau compact + resume, anchors có trong context đúng một lần: auto-compact ⇒ SessionStart(compact) inject; `/compact` thủ công ⇒ Claude Code đã giữ output PreCompact nên không inject lại |
| 16 | Tool call side effect gặp retry | Int + E2E | Ledger phát hiện lặp cùng `hash(input)`; PreToolUse cảnh báo; không có retry ở tầng CSR |
| 17 | MCP và Skills sau khi đổi account | E2E | Cùng process ⇒ MCP tools/skills vẫn liệt kê và gọi được sau switch (ép switch bằng `csr accounts`/pin) |

## 3. Kiểm thử an toàn & rollback
- Redaction: log không chứa chuỗi khớp `sk-ant-` trong mọi test (assert trên file log).
- Checksum `~/.claude/settings.json`, `~/.claude.json` (trong HOME tạm) không đổi sau mọi lệnh CSR.
- `csr uninstall --purge` ⇒ không còn file CSR, `~/.claude/settings.json` cùng sha256 với trước khi cài, `claude` chạy trực tiếp được (e2e). `CSR_HOME` trỏ vào HOME, `/` hoặc thư mục Claude Code ⇒ từ chối (unit).
- Quyền file: `~/.csr` 0700, `csr.db` 0600; `csr doctor` báo lỗi khi `teamclaude.json` khác 0600.

## 4. Model Router
- Golden set ≥ 100 prompt (VI/EN) gắn nhãn `taskType` + model kỳ vọng; báo cáo accuracy/confusion matrix.
- Test đảm bảo classifier LLM **không** được gọi khi confidence ≥ ngưỡng; timeout/lỗi ⇒ default model.

## 5. Tiêu chí pass của phase
Theo DoD trong IMPLEMENTATION_PLAN; mỗi kịch bản E2E có log bằng chứng trong `docs/PROGRESS.md`.
