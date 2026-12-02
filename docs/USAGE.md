# Sử dụng `csr`

Cài đặt: xem `INSTALL_MACOS.md`. Cấu hình: xem `CONFIGURATION.md`. Mọi lệnh có `--help`.

## Chạy Claude Code
| Lệnh | Tác dụng |
|---|---|
| `csr` | Mở Claude Code qua pool tài khoản (khởi động proxy nếu cần) |
| `csr "<prompt>"` | Kèm prompt đầu tiên; nếu bật router, prompt này quyết định model |
| `csr -m opus` | Chọn model (`haiku`/`sonnet`/`opus`, tên đầy đủ, hoặc tầng `quick`/`worker`/`deep`) |
| `csr --direct` | Chạy `claude` không qua proxy (không xoay tài khoản), vẫn có session registry và hook |
| `csr -- <tham số claude>` | Mọi thứ sau `--` chuyển nguyên cho `claude`, vd. `csr -- -p "hi" --allowedTools Bash` |

## Session
| Lệnh | Tác dụng |
|---|---|
| `csr resume` | Mở lại session gần nhất ở thư mục hiện tại, hoặc gần nhất ở mọi nơi nếu thư mục này chưa có (cùng session ID, chạy lại trong thư mục của session) |
| `csr resume <id\|tiền tố\|tên>` | Mở lại một session cụ thể (`--last` = gần nhất ở thư mục này, nếu không có thì gần nhất ở mọi nơi); `-m` đổi model |
| `csr sessions [--all] [--json]` | Danh sách: trạng thái, số lượt, model, account cuối, thư mục |

## Tài khoản và quota
| Lệnh | Tác dụng |
|---|---|
| `csr accounts` | Danh sách tài khoản, trạng thái, quota 5h/7d |
| `csr accounts add [--paste]` | Đăng nhập thêm một tài khoản (trình duyệt) |
| `csr accounts relogin <tên>` | Đăng nhập lại khi token hết hạn |
| `csr accounts disable\|enable <tên>` | Rút / đưa lại tài khoản vào rotation |
| `csr accounts priority <tên> <n>` (`--first`/`--last`) | Số nhỏ được dùng trước |
| `csr switch` | Liệt kê tài khoản, `*` là tài khoản proxy đang dùng |
| `csr switch <tên>` | Chuyển ngay mọi session (trừ session đã ghim) sang tài khoản này; cần proxy đang chạy |
| `csr switch <tên> --session [id]` | Chỉ ghim một session vào tài khoản này (id/tiền tố/tên trong `csr sessions`; bỏ trống = session đang chạy lệnh, vd. gõ `! csr switch <tên> --session` trong Claude Code) |
| `csr switch --session [id] --clear` | Bỏ ghim, session theo rotation lại (`csr accounts switch …` là cùng lệnh) |
| `csr accounts remove <tên>` | Xoá tài khoản và token khỏi pool |
| `csr status [--json]` | Proxy, tài khoản đang dùng, thiết lập rotation, các lần đổi tài khoản gần đây |
| `csr quota [--json]` | Quota 5h / 7d / 7d Sonnet và thời điểm reset từng tài khoản |

## Proxy
`csr proxy install | start | stop | restart | logs [-n 100] | sync [--dry-run]` — `sync` áp thiết lập trong `accounts.yaml` cho TeamClaude; khoá chỉ có hiệu lực khi khởi động (`holdSeconds`, `persistSessionAffinity`, `usageHistory`) cần `csr proxy restart`.

## Model router (tắt mặc định)
Bật bằng `routing.enabled: true` (hoặc `CSR_ROUTING_ENABLED=1`). `csr route "<prompt>" [--json] [--no-llm]` xem trước model sẽ được chọn và lý do. Chi tiết: `CONFIGURATION.md` → `routing.yaml`.

## Context
| Lệnh / thiết lập | Tác dụng |
|---|---|
| `csr doctor context` | Kích thước CLAUDE.md, MCP server của project, skills/agents, token trước → sau các lần compact |
| `context.autoCompactPct` | Ngưỡng auto-compact của Claude Code |
| `context.statusLine: true` | Status line: model · % context · gợi ý `/compact` · quota 5h/7d (thay status line của bạn trong lần chạy) |
| `context.largeReadAdvisoryKB` | Nhắc khi model đọc lại nguyên một file lớn chưa đổi |

Khi Claude Code compact, CSR tự thêm khung tóm tắt 10 mục và các "anchor" (yêu cầu gần nhất, file đã sửa, lỗi) — không cần làm gì.

## Usage
```bash
csr usage                          # 7 ngày qua: theo model, ngày, session; theo account nếu bật accounts.usageHistory
csr usage --since 24h --by model
csr usage --session <id> --json
```
Số liệu lấy từ `usage` mà API trả về (transcript của Claude Code, lịch sử của TeamClaude); thiếu dữ liệu hiện `—`. Chi phí chỉ là ước tính của chính Claude Code (khi bật `context.statusLine`).

## Gợi ý bằng Tab
`eval "$(csr completion zsh)"` trong `~/.zshrc` (chỉ zsh) — xem `INSTALL_MACOS.md`.

## Cấu hình và kiểm tra
`csr config print [--json] | explain <key> | validate | path` · `csr doctor [--json]`

## Tên cờ cũ
`csr --status`, `--accounts`, `--quota`, `--usage`, `--config`, `--doctor`, `--resume`, `--sessions`, `--route`, `--uninstall` tương đương subcommand cùng tên (chỉ khi là tham số đầu tiên).

## Gỡ cài đặt
`csr uninstall [--purge] [--dry-run] [--yes]` — xem `INSTALL_MACOS.md`.

## Khi có sự cố
| Hiện tượng | Làm gì |
|---|---|
| `No accounts in the pool yet` | `csr accounts add`, hoặc `csr --direct` |
| Tài khoản `error` / token hết hạn | `csr accounts relogin <tên>` |
| Proxy không lên | `csr proxy logs`, `csr doctor`; `runtime.proxyDownPolicy: direct` để tự chạy thẳng `claude` |
| Mọi tài khoản hết quota | Claude Code nhận 429 kèm giờ reset (`runtime.onAllExhausted: hold` để chờ) — `csr quota` xem giờ reset |
| Session bị ngắt | `csr resume` |
| Muốn quay lại Claude Code nguyên bản | Gõ `claude` (luôn chạy độc lập), hoặc `csr uninstall` |
