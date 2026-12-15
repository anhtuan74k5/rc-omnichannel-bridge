# Checklist demo

Dùng cùng [demo-script.md](demo-script.md). Các lệnh chạy bằng PowerShell ở thư mục dự
án, trừ khi ghi khác. Tên container và thư mục stack Rocket.Chat dưới đây là của bản cài
hiện tại (`D:\Github\rocketchat-compose-2.0.0`); nếu khác, xem `docker ps -a`.

## `npm run demo:check`

```powershell
npm run demo:check
```

Chỉ đọc, không đổi gì, không in token. `[FAIL]` phải sửa; `[CHÚ Ý]` đọc rồi quyết định.
Nên thêm hai biến này vào `.env`:

| Biến | Ý nghĩa |
|---|---|
| `DEMO_PUBLIC_URL` | Địa chỉ ngrok cố định (`https://<tên-của-bạn>.ngrok-free.dev`), để đối chiếu tunnel |
| `DEMO_DATE` | Ngày demo, dạng `2026-12-18`; báo FAIL nếu token Facebook hết hạn trước ngày đó |

Chạy từ một thư mục không có `.env` (ví dụ một worktree) thì chỉ đường dẫn tới file:

```powershell
$env:DOTENV_CONFIG_PATH = "D:\Github\rc-omnichannel-bridge\.env"; npm run demo:check
```

Ngoài phạm vi kiểm tra: Meta đã đăng ký đúng Callback URL chưa, và tin nhắn có đi trọn
vòng không. Hai việc đó phải thử bằng tin nhắn thật. Ngay sau khi khởi động bridge, mục
webhook Rocket.Chat báo `[CHÚ Ý]` là bình thường: gửi một tin từ agent rồi chạy lại.

## Một ngày trước

- [ ] Không sửa mã, không `git pull`, không nâng phiên bản gì sau bước này.
- [ ] `npm ci`, rồi `npm test` (tất cả pass) và `npm run lint` (0 lỗi).
- [ ] Khởi động đủ stack, chạy `npm run demo:check`.
- [ ] Hạn token Facebook (mục `Facebook: Page token`): còn xa ngày demo, cả token lẫn
      quyền truy cập dữ liệu. Sắp hết thì tạo lại Page token và chạy `npm run fb:check`.
- [ ] `.env` có `ADMIN_API_KEY`, `AI_ENABLED=true`; đã [nạp tài liệu cho khách
      Messenger](demo-script.md#nạp-tài-liệu-cho-khách-messenger).
- [ ] Tài khoản Facebook dùng làm khách vẫn có vai trò trên Meta app và vẫn đăng nhập được.
- [ ] Ngrok: đăng nhập đúng tài khoản, domain cố định còn dùng được.
- [ ] Sao lưu dữ liệu bridge (tắt bridge trước để file không bị ghi giữa chừng):

```powershell
$b = "$HOME\demo-backup\$(Get-Date -Format yyyyMMdd-HHmm)"; New-Item -ItemType Directory -Force $b | Out-Null; Copy-Item data, mapping.json*, mapping.db*, .env -Destination $b -Recurse -ErrorAction SilentlyContinue; Get-ChildItem $b -Force
```

- [ ] Sao lưu Rocket.Chat (dùng `docker cp`; đừng chuyển hướng `>` trong PowerShell vì
      sẽ làm hỏng file nhị phân):

```powershell
docker exec rocketchat-compose-200-mongodb-1 mongodump --archive=/tmp/rc-demo.archive
```

```powershell
docker cp rocketchat-compose-200-mongodb-1:/tmp/rc-demo.archive "$HOME\demo-backup\rc-demo.archive"
```

- [ ] Bản sao lưu có `.env`: giữ trên máy hoặc USB riêng, không đưa lên nơi công khai.
- [ ] Tập trọn kịch bản một lần, bấm giờ; đo thời gian Rocket.Chat khởi động lại.
- [ ] Quay (hoặc quay lại) video dự phòng; chép vào laptop và một USB, mở thử.
- [ ] Windows Update: tạm dừng cập nhật để máy không tự khởi động lại.

## Một giờ trước

- [ ] Cắm sạc.
- [ ] Settings > System > Power: khi cắm sạc, Sleep = **Never** (màn hình cũng vậy); đóng
      nắp = Do nothing nếu dùng màn hình ngoài. Ghi lại giá trị cũ để trả lại sau demo.
- [ ] Bật Do not disturb; thoát ứng dụng có thể bật thông báo hoặc chiếm cổng 3000/3001.
- [ ] Mạng: kết nối mạng sẽ dùng khi demo; chuẩn bị sẵn 4G từ điện thoại.
- [ ] Khởi động **đúng thứ tự**:
  1. Docker Desktop, đợi trạng thái Running.
  2. Rocket.Chat và phụ thuộc:

     ```powershell
     docker start rocketchat-compose-200-mongodb-1 rocketchat-compose-200-nats-1 rocketchat-compose-200-rocketchat-1
     ```

  3. Đợi `http://localhost:3000` mở được (1-3 phút). Bridge **thoát** nếu đăng nhập agent
     thất bại lúc khởi động, nên đừng chạy sớm.
  4. Ngrok, trong một cửa sổ riêng:

     ```powershell
     ngrok http --url=<tên-của-bạn>.ngrok-free.dev 3001
     ```

  5. Bridge, trong **một** cửa sổ duy nhất:

     ```powershell
     npm start
     ```

     Ngày demo dùng `npm start`, không dùng `npm run dev`: chế độ `--watch` từng tự khởi động lại bridge khi đang test.

  6. Đăng nhập Rocket.Chat bằng agent, trạng thái **Online**, đang nhận chat Omnichannel.
- [ ] Đóng mọi phòng livechat thử cũ (mỗi lần đóng, khách nhận một tin báo kết thúc), rồi
      xoá lịch sử chat Telegram trên máy khách nếu muốn màn hình sạch.
- [ ] Gửi một tin thử mỗi kênh, agent trả lời; sau đó đóng hai phòng này (AI được bật lại).
- [ ] `npm run demo:check` không còn FAIL; mục webhook Rocket.Chat là `[OK]`.
- [ ] Mở sẵn các cửa sổ theo bảng đầu kịch bản, thêm `http://127.0.0.1:4040`; phóng to
      chữ (trình duyệt, terminal) để người ngồi xa đọc được.
- [ ] `demo-faq.md`, `demo.png`, đoạn văn dài đã sẵn sàng; video dự phòng đã mở sẵn.

## Nếu hỏng giữa buổi

Quy tắc: thử sửa tối đa **1 phút**, không được thì chiếu video và nói rõ đang chiếu video.
Không sửa mã, không sửa file trong `src/`.

Chạy `npm run demo:check` trong cửa sổ khác để biết hỏng ở đâu. Sửa theo thứ tự từ dưới
lên: Docker → Rocket.Chat → ngrok → bridge → agent.

| Triệu chứng | Khởi động lại gì, theo thứ tự |
|---|---|
| Cả hai kênh không vào Rocket.Chat | Xem log bridge. Nếu `fetch failed`: Rocket.Chat (`docker start ...`), đợi lên; bridge tự gửi lại tin đang chờ, **đừng khởi động lại bridge** |
| Chỉ Messenger không vào | Cửa sổ ngrok (tắt, chạy lại cùng domain); xem `http://127.0.0.1:4040`. Không cần sửa gì trên Meta |
| Chỉ Telegram không vào | Mạng, rồi bridge. Đảm bảo không có bản bridge thứ hai |
| Bridge treo hoặc thoát | Ctrl+C trong cửa sổ bridge, `npm start` lại. Phương án thay thế: `powershell -File scripts\restart-bridge.ps1` (chạy nền, log ở `%TEMP%\bridge.log`) |
| Agent trả lời nhưng khách chờ lâu | Webhook im; polling vẫn giao tin, chỉ chậm hơn. Cứ tiếp tục |
| Khách được báo hệ thống không sẵn sàng | Agent chuyển sang Online, khách nhắn lại |
| AI không trả lời | Agent trả lời thay. Nếu phòng đang tạm dừng AI: khách gõ `/bot` |
| Docker Desktop lỗi | Khởi động lại Docker Desktop, rồi làm lại từ bước 1; trong lúc đó chiếu video |
| Mất mạng | Chuyển sang 4G điện thoại; ngrok tự nối lại, nếu không thì chạy lại |

Lưu ý khi khởi động lại bridge: tin Messenger đang chờ Rocket.Chat đã được lưu và gửi tiếp
khi bridge chạy lại; tin Telegram (polling) được lấy lại.

## Sau demo

- [ ] Đóng các phòng livechat demo.
- [ ] Ctrl+C bridge và ngrok.
- [ ] Dừng stack: `docker stop rocketchat-compose-200-rocketchat-1 rocketchat-compose-200-nats-1 rocketchat-compose-200-mongodb-1`.
- [ ] Trả lại cài đặt Sleep, Do not disturb, Windows Update.
- [ ] Nếu màn hình chiếu hoặc bản ghi có lộ token, khoá hay `.env`: thu hồi và tạo mới
      (BotFather, Meta, nhà cung cấp AI, `ADMIN_API_KEY`).
- [ ] Ghi lại câu hỏi của hội đồng và lỗi đã gặp.

## Video dự phòng: các cảnh cần quay

Quay màn hình ghép cạnh nhau (khách + Rocket.Chat), mỗi cảnh một file ngắn để nhảy đúng
đoạn. Che hoặc tránh quay `.env`, trang token của Meta, thông báo cá nhân.

1. Sơ đồ kiến trúc và `npm run demo:check` toàn OK (15 giây).
2. Telegram: gửi `demo-faq.md`, bot xác nhận.
3. Telegram: AI trả lời câu phí giao hàng; log `[ai] Using ... document chunk(s)`.
4. Telegram: xin gặp nhân viên, tin chuyển tiếp, phòng trong Rocket.Chat.
5. Agent gửi markdown, ảnh kèm chú thích, tin dài tách làm hai.
6. Messenger: AI trả lời, chuyển nhân viên.
7. Messenger: agent trả lời chữ và ảnh.
8. Đóng phòng, khách nhận tin kết thúc, nhắn lại, phòng mới, AI trả lời.
9. Tắt Rocket.Chat, khách gửi `Tin 1-3`, nhận một thông báo, bật lại, tin vào đúng thứ tự
   (giữ nguyên đồng hồ trên hình, cắt bớt đoạn chờ).
10. `/health` và một dòng `[timing]`.
