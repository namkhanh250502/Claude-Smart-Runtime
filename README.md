# Claude Smart Runtime (`csr`)

Chạy Claude Code qua một pool nhiều tài khoản Claude của chính bạn. Khi một tài khoản hết quota, request tự chuyển sang tài khoản khác mà session đang chạy không bị gián đoạn.

## Cách sử dụng

```bash
csr                          # mở Claude Code qua proxy
csr "giải thích file này"    # kèm prompt đầu tiên
csr -m opus                  # chọn model cho session
csr -- --resume <session-id> # mọi tham số sau -- được chuyển thẳng cho claude
csr --direct                 # chạy claude trực tiếp, không qua proxy
```

Kiểm tra và điều khiển:

```bash
csr status              # proxy đang chạy không, quota 5h/7d của từng account
csr doctor              # kiểm tra môi trường (node, claude, teamclaude, quyền file)
csr proxy start | stop  # bật/tắt proxy
csr proxy logs          # xem log proxy
csr config print        # xem cấu hình đang dùng
csr config explain <key>  # xem một giá trị cấu hình lấy từ đâu
```

Lần đầu cài:

```bash
pnpm install && pnpm build
csr proxy install       # cài TeamClaude vào ~/.csr/vendor
```

> Lệnh thêm tài khoản `csr accounts add` sẽ có ở Phase 2.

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

Muốn quay về Claude Code nguyên bản: chạy `csr proxy stop` rồi xóa `~/.csr`. Lệnh `claude` vẫn dùng được độc lập bất cứ lúc nào.
