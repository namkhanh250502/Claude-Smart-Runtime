# Cài đặt trên macOS

## Yêu cầu
- macOS, Node.js ≥ 22.13 (cần `node:sqlite`), pnpm.
- Claude Code đã cài và đăng nhập được (`claude --version`). CSR không thay thế login của Claude Code: `claude` vẫn cần login riêng của nó (kể cả khi chạy qua proxy).
- Một hoặc nhiều tài khoản Claude của chính bạn (Pro/Max/Team) để đưa vào pool.

## 1. Build và đưa `csr` vào PATH
```bash
git clone https://github.com/namkhanh250502/Claude-Smart-Runtime.git
cd Claude-Smart-Runtime
pnpm install && pnpm build        # → dist/cli.js
npm install -g .                  # tạo lệnh `csr` trỏ vào dist/cli.js của thư mục này
csr --version
```
`npm install -g .` tạo symlink tới thư mục repo, nên sau mỗi lần `git pull && pnpm build` lệnh `csr` dùng bản mới luôn. Không muốn cài global: chạy `node dist/cli.js …` hoặc `pnpm dev …` trong repo.

Dùng nvm: lệnh `csr` được cài vào phiên bản Node đang active; đổi phiên bản Node thì chạy lại `npm install -g .`.

## 2. Cài TeamClaude (proxy)
```bash
csr proxy install                 # TeamClaude bản pin vào ~/.csr/vendor (không cài global)
csr doctor                        # node, claude, teamclaude, quyền file, proxy
```

## 3. Thêm tài khoản
```bash
csr accounts add                  # mở trình duyệt để đăng nhập; lặp lại cho từng tài khoản
csr accounts                      # kiểm tra danh sách, trạng thái, quota
```
Token nằm trong `~/.csr/teamclaude/teamclaude.json` (quyền 0600), không nằm trong `~/.claude` hay Keychain của Claude Code. `csr accounts import` (dùng lại login của Claude Code) bị chặn mặc định vì hai bên dùng chung refresh token.

## 4. Chạy
```bash
cd ~/my-project
csr                               # Claude Code qua pool
```
Lần chạy đầu chưa có tài khoản nào, `csr` hỏi: thêm tài khoản ngay, chạy `claude` trực tiếp lần này, hoặc thoát.

## Gợi ý bằng Tab (zsh, tuỳ chọn)
Thêm một dòng vào `~/.zshrc` (CSR không tự sửa file này), rồi mở terminal mới:
```bash
eval "$(csr completion zsh)"
```
Tab gợi ý lệnh, lệnh con, cờ, **tên tài khoản** (`csr switch <Tab>`, `csr accounts disable <Tab>`…), **session** (`csr resume <Tab>`, `--session <Tab>`), model (`-m <Tab>`) và khoá config (`csr config explain <Tab>`). Tên tài khoản lấy từ metadata (không đọc token); mỗi lần Tab gọi `csr __complete`, không khởi động proxy. Chỉ hỗ trợ zsh.

## Terminal của IntelliJ / JetBrains
Terminal tích hợp của IntelliJ chạy shell đăng nhập của bạn (zsh) nên đọc `~/.zshrc` như Terminal.app: nếu `csr` chạy được ở Terminal.app thì cũng chạy được trong IDE. CSR không cần và không sửa cấu hình IDE.

- Nếu IDE báo `csr: command not found`: kiểm tra `which csr` ở Terminal.app, rồi chắc rằng thư mục đó (vd. `~/.nvm/versions/node/<v>/bin`) có trong `PATH` do `~/.zshrc` đặt (nvm phải được nạp trong `~/.zshrc`, không chỉ `~/.zprofile`). Mở lại tab terminal của IDE sau khi sửa.
- Muốn gõ ngắn hơn, thêm alias vào `~/.zshrc` (tuỳ chọn):
  ```bash
  alias cc='csr'                  # hoặc alias claude='csr' nếu muốn mọi lần gõ claude đều qua pool
  ```
  `alias claude='csr'` an toàn: alias chỉ có tác dụng với lệnh bạn gõ trong shell; `csr` vẫn tìm chương trình `claude` thật trong `PATH`. Gọi bản gốc khi cần: `command claude` hoặc `\claude`.

## Gỡ cài đặt
```bash
csr uninstall --dry-run           # xem sẽ xoá gì
csr uninstall                     # dừng proxy; xoá vendor, sessions, logs; GIỮ config, tài khoản, csr.db, backups
csr uninstall --purge             # xoá toàn bộ ~/.csr, kể cả token của các tài khoản trong pool (hỏi xác nhận; --yes để bỏ qua)
npm rm -g claude-smart-runtime    # gỡ lệnh csr
```
Sau đó xoá dòng alias và dòng `eval "$(csr completion zsh)"` (nếu có) trong `~/.zshrc`. `~/.claude`, `~/.claude.json` và login của Claude Code không bị đụng tới ở bất kỳ bước nào; `claude` chạy độc lập như trước.

`csr uninstall` chỉ xoá các mục CSR tạo ra theo tên trong `~/.csr` (file lạ được giữ lại và liệt kê), từ chối chạy nếu `CSR_HOME` trỏ vào thư mục home, `/` hoặc thư mục của Claude Code, và từ chối khi còn session `csr` đang chạy.
