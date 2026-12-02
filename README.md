# Claude Smart Runtime (`csr`)

Chạy Claude Code qua một pool nhiều tài khoản Claude của chính bạn. Khi một tài khoản hết quota, request tự chuyển sang tài khoản khác mà session đang chạy không bị gián đoạn.

## Cách sử dụng

```bash
csr                          # mở Claude Code qua proxy
csr "giải thích file này"    # kèm prompt đầu tiên
csr -m opus                  # chọn model cho session
csr -- --resume <session-id> # mọi tham số sau -- được chuyển thẳng cho claude
csr --direct                 # chạy claude trực tiếp, không qua proxy
csr resume                   # mở lại session gần nhất ở thư mục này (hoặc: csr resume <id|tên>, --last)
csr sessions [--all]         # danh sách session: trạng thái, số lượt, model, account
csr route "<prompt>"         # xem csr sẽ chọn model nào cho prompt này và vì sao (--json)
```

**Model Router** (tắt mặc định; bật bằng `routing.enabled: true` hoặc `CSR_ROUTING_ENABLED=1`): với `csr "<prompt>"`, CSR phân loại prompt đầu tiên (rule tiếng Việt + tiếng Anh, có thể nhờ thêm LLM nếu bật) rồi chọn `--model` lúc khởi động, ví dụ giải thích khái niệm → haiku, CRUD/refactor/debug thường → sonnet, kiến trúc/bảo mật/bug khó → opus. `-m` luôn thắng. Model chỉ được chọn lúc khởi động, không đổi giữa session. Khi router bật, Claude Code còn có thêm 3 subagent `csr-quick`/`csr-worker`/`csr-deep` để tự giao việc dễ hoặc khó cho đúng model. `models.fallbacks` được truyền thành `--fallback-model` khi model chính quá tải hoặc không dùng được.

Mỗi lần chạy, `csr` cấp một session ID cho Claude Code và ghi vào `~/.csr/csr.db`, nên `csr resume` mở lại đúng hội thoại trong đúng thư mục. Hook của CSR được nạp riêng cho lần chạy đó (`claude --settings …`), không sửa `~/.claude`; hook của bạn vẫn chạy bình thường. Khi model định chạy lại đúng một lệnh có side effect (ví dụ cùng lệnh Bash) trong cùng session, CSR nhắc model kiểm tra kết quả lần trước — không chặn lệnh.

**Context**: khi Claude Code compact hội thoại (tự động hoặc `/compact`), CSR thêm vào yêu cầu tóm tắt một khung 10 mục (yêu cầu nguyên văn, quyết định, file đã sửa, lỗi…) cùng các "anchor" trích từ transcript: những yêu cầu gần nhất của bạn, file đã sửa/đọc, lỗi tool gần nhất. Sau auto-compact, anchors được đưa lại vào context. `context.autoCompactPct` đặt ngưỡng auto-compact; `context.statusLine: true` hiện % context và gợi ý `/compact` trên status line (thay status line của bạn trong lần chạy đó).

Kiểm tra và điều khiển:

```bash
csr status              # proxy, account đang dùng, thiết lập rotation, các lần đổi account gần đây
csr quota               # quota 5h / 7d / 7d Sonnet và thời điểm reset của từng account
csr doctor              # kiểm tra môi trường (node, claude, teamclaude, quyền file)
csr doctor context      # những gì nạp vào mọi request ở đây (CLAUDE.md, MCP, skills) và token trước/sau các lần compact
csr usage               # token theo model, ngày, session (--since 24h|7d|all, --session <id>, --json); theo account nếu bật accounts.usageHistory
csr proxy start | stop | restart
csr proxy sync          # áp thiết lập rotation trong accounts.yaml cho TeamClaude (--dry-run để xem trước)
csr proxy logs          # xem log proxy
csr config print        # xem cấu hình đang dùng
csr config explain <key>  # xem một giá trị cấu hình lấy từ đâu
```

Lần đầu cài (chi tiết, terminal của IntelliJ: `docs/INSTALL_MACOS.md`; toàn bộ lệnh: `docs/USAGE.md`):

```bash
pnpm install && pnpm build
npm install -g .        # đưa lệnh csr vào PATH
csr proxy install       # cài TeamClaude vào ~/.csr/vendor
```

Thêm tài khoản vào pool (mỗi tài khoản đăng nhập trên trình duyệt):

```bash
csr accounts add                 # đăng nhập một tài khoản Claude (Pro/Max/Team)
csr accounts add --paste         # dán mã đăng nhập thay vì để trình duyệt tự gọi lại
csr accounts                     # danh sách tài khoản, trạng thái, quota 5h/7d
csr accounts relogin <tên>       # đăng nhập lại khi token hết hạn
csr accounts disable|enable <tên>
csr accounts priority <tên> <n>  # số nhỏ được dùng trước (hoặc --first / --last)
csr switch [<tên>]      # đổi tài khoản ngay (không tên: liệt kê); --session [id] chỉ ghim một session
csr completion zsh      # gợi ý Tab: thêm eval "$(csr completion zsh)" vào ~/.zshrc
csr accounts remove <tên>        # xoá tài khoản và token khỏi pool
```

Trước mỗi thay đổi, `csr` lưu danh sách tài khoản (không có token) vào `~/.csr/backups`. Lệnh `csr accounts import` (lấy login của Claude Code) bị chặn: nó dùng chung refresh token với Claude Code, và khi một bên làm mới token thì bên kia bị đăng xuất.

## Cách hoạt động

```
claude ──ANTHROPIC_BASE_URL──► TeamClaude proxy (127.0.0.1:3456) ──token của account được chọn──► api.anthropic.com
```

1. `csr` khởi động proxy [TeamClaude](https://github.com/KarpelesLab/teamclaude) ở nền nếu proxy chưa chạy.
2. `csr` mở `claude` với biến `ANTHROPIC_BASE_URL` trỏ vào proxy.
3. Với mỗi request, proxy chọn một tài khoản trong pool và thay token của tài khoản đó vào request.
4. Proxy đọc header quota mà Anthropic trả về để theo dõi mức dùng 5 giờ và 7 ngày của từng tài khoản.
5. Khi một tài khoản bị từ chối vì hết quota (HTTP 429), proxy gửi lại chính request đó qua tài khoản khác, nên Claude Code không thấy lỗi.
6. Session vẫn tiếp tục bình thường vì vẫn là cùng một tiến trình `claude`, và mỗi turn Claude Code đều gửi lại toàn bộ lịch sử hội thoại. Turn đầu tiên sau khi đổi tài khoản sẽ không dùng được prompt cache.
7. Khi mọi tài khoản đều hết quota, Claude Code nhận lỗi 429 kèm thời điểm quota được reset.

### Những gì `csr` không đụng tới

- `~/.claude`, `~/.claude.json` và login Claude Code lưu trong Keychain.
- Token của các tài khoản trong pool nằm riêng ở `~/.csr/teamclaude/teamclaude.json` (quyền 0600). Mọi file của `csr` đều nằm trong `~/.csr`.
- Log không bao giờ chứa token.

Muốn quay về Claude Code nguyên bản: `csr uninstall` (giữ config và tài khoản) hoặc `csr uninstall --purge` (xoá toàn bộ `~/.csr`), rồi `npm rm -g claude-smart-runtime`. Lệnh `claude` vẫn dùng được độc lập bất cứ lúc nào.
