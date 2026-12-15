# Triển khai lên VPS Ubuntu 24.04 (Azure)

Stack: MongoDB, NATS, Rocket.Chat 8.9.0, `rc-setup`, bridge và Caddy (HTTPS tự động).
Cấu hình trong [`docker-compose.yml`](../docker-compose.yml); profile của Caddy tên là `proxy`.

Trong tài liệu: `<host>` là tên miền của VPS, `<user>` và `<key>` là tài khoản và khoá SSH.
Lệnh khối `powershell` chạy trên máy cá nhân, khối `bash` chạy trên VPS.

## 0. Yêu cầu

- VPS 2 vCPU, 4 GB RAM; bản ghi DNS của `<host>` trỏ về IP công khai.
- Network Security Group của Azure mở cổng 22, 80, 443 (`ufw` trên máy không thay được NSG).

## 1. Tạo `.env` cho server (trên máy cá nhân)

```powershell
node deploy/make-server-env.js <host>
```

Kết quả là `data/server.env` (không commit). Token Telegram, Facebook, AI được giữ nguyên;
mật khẩu admin, mật khẩu agent, `ROCKETCHAT_WEBHOOK_SECRET`, `ADMIN_API_KEY` là mới.
Chạy lại script không đổi các secret đã sinh. **Giữ file này**: đó là nơi xem mật khẩu để đăng nhập.

| Tài khoản Rocket.Chat | Tên đăng nhập | Mật khẩu trong `data/server.env` |
|---|---|---|
| Admin | `admin` | `RC_ADMIN_PASSWORD` |
| Agent (bridge dùng chung) | `support.agent` | `ROCKETCHAT_AGENT_PASSWORD` |

## 2. Đưa mã nguồn lên server

```bash
sudo mkdir -p /opt/rc-bridge && sudo chown "$USER": /opt/rc-bridge
git clone --branch feat/docker-compose https://github.com/anhtuan74k5/rc-omnichannel-bridge /opt/rc-bridge
```

```powershell
scp -i <key> data/server.env <user>@<host>:/opt/rc-bridge/.env
```

```powershell
scp -i <key> deploy/bootstrap.sh deploy/README-deploy.md <user>@<host>:/opt/rc-bridge/deploy/
```

(Bước `scp` thứ hai chỉ cần khi các file này chưa được commit lên nhánh.)

## 3. Chuẩn bị máy và chạy

```bash
chmod 600 /opt/rc-bridge/.env
sudo bash /opt/rc-bridge/deploy/bootstrap.sh
exit   # đăng nhập lại để dùng docker không cần sudo
```

**Trước khi chạy bridge trên server, dừng bridge trên máy cá nhân** (`Ctrl+C` ở cửa sổ
`npm run dev`). Một bot Telegram chỉ được có một nơi nhận tin; hai nơi cùng polling sẽ lỗi `409 Conflict`.

```bash
cd /opt/rc-bridge
docker compose --profile proxy up -d --build
docker compose ps -a                          # bridge "healthy", rc-setup "Exited (0)"
curl -s http://127.0.0.1:3001/health          # chỉ xem được từ trong server
docker compose logs -f bridge
```

Lần đầu Rocket.Chat mất vài phút. Sau đó `https://<host>` phải mở được với chứng chỉ hợp lệ.

## 4. Nối các nền tảng

- **Telegram:** giữ `TELEGRAM_POLLING=true` (đã đặt sẵn), không phải làm gì thêm.
  README chính không bắt buộc webhook cho production; polling ít chỗ hỏng hơn khi demo.
- **Messenger:** Meta for Developers → Messenger → Webhooks, đổi Callback URL thành
  `https://<host>/webhook/facebook`, Verify token bằng `FB_VERIFY_TOKEN`. Kiểm tra Page vẫn
  đăng ký trường `messages`.
- **Webhook Omnichannel:** `rc-setup` tự đặt URL `http://bridge:3001/webhook/rocketchat` và secret.
  Kiểm tra tại Administration → Settings → Omnichannel → Webhooks; không cần nhập tay nếu đã đúng.
- **Agent:** đăng nhập `https://<host>` bằng tài khoản agent, đặt trạng thái online và
  **Available**. Không có agent online thì Rocket.Chat từ chối mở phòng mới.

## Cập nhật

```bash
cd /opt/rc-bridge
sudo rc-bridge-backup
git rev-parse --short HEAD                    # ghi lại để rollback
docker tag rc-omnichannel-bridge:local rc-omnichannel-bridge:prev
git pull --ff-only
docker compose --profile proxy up -d --build
```

Nếu `git pull` báo file chưa được theo dõi sẽ bị ghi đè (các file đã `scp` ở bước 2),
xoá bản copy đó rồi pull lại.

Đổi cấu hình: sửa `.env` (hoặc `data/server.env` rồi `scp` lại), chạy `docker compose --profile proxy up -d`.
Đổi `deploy/Caddyfile` thì thêm `docker compose --profile proxy restart caddy`.

## Sao lưu

Tự động lúc 03:00 giờ Việt Nam (cron, `/etc/cron.d/rc-bridge-backup`), giữ 7 bản mới nhất trong
`/opt/rc-bridge/backups`; log ở `/var/log/rc-bridge-backup.log`. Bridge dừng vài giây trong lúc sao lưu.

```bash
sudo rc-bridge-backup                         # sao lưu ngay
ls -lh /opt/rc-bridge/backups
```

Mỗi lần có hai file: `mongo-<thời gian>.archive.gz` (Rocket.Chat, gồm cả file upload) và
`bridge-data-<thời gian>.tar.gz` (mapping, offset Telegram, tài liệu). Bản sao lưu nằm cùng ổ đĩa
với server, nên thỉnh thoảng tải về máy (và không để lộ, vì chứa tin nhắn khách hàng):

```powershell
scp -i <key> "<user>@<host>:/opt/rc-bridge/backups/*" data/
```

`.env` không nằm trong bản sao lưu; bản gốc là `data/server.env` trên máy cá nhân.

## Khôi phục

Ghi đè dữ liệu hiện tại. Chọn hai file cùng thời gian.

```bash
cd /opt/rc-bridge
docker compose stop bridge rocketchat
docker compose exec -T mongodb mongorestore --archive --gzip --drop < backups/mongo-<thời gian>.archive.gz
docker compose run --rm --no-deps -T --user root --entrypoint sh bridge -c \
  'find /app/data -mindepth 1 -delete && tar -xzf - -C /app && chown -R node:node /app/data' \
  < backups/bridge-data-<thời gian>.tar.gz
docker compose --profile proxy up -d
```

## Rollback

**Bản cập nhật bị lỗi** (ngay sau khi cập nhật, dùng lại image cũ):

```bash
cd /opt/rc-bridge
docker tag rc-omnichannel-bridge:prev rc-omnichannel-bridge:local
git checkout <commit-cũ>
docker compose --profile proxy up -d --no-build --force-recreate bridge
```

Muốn quay lại nhánh sau đó: `git checkout feat/docker-compose`. Nếu dữ liệu cũng hỏng, làm thêm phần Khôi phục.

**Server hỏng, quay về chạy trên máy cá nhân** (phương án dự phòng khi demo):

1. Trên VPS: `docker compose stop bridge` (bắt buộc, để Telegram chỉ còn một nơi nhận).
2. Trên máy: bật stack Docker local, `npm run dev` và ngrok với tên miền cố định.
3. Trên Meta Dashboard, đổi Callback URL về `https://<tên-miền-ngrok>/webhook/facebook`.

## Dừng

`docker compose --profile proxy down` giữ dữ liệu. **Không dùng `down -v`** (xoá toàn bộ dữ liệu).
