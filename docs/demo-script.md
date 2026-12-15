# Kịch bản demo (10-12 phút)

Chạy từ laptop Windows: Rocket.Chat + MongoDB + NATS trong Docker, bridge bằng
`npm start` (cổng 3001), ngrok domain cố định cho Messenger, Telegram dùng polling.
Chuẩn bị theo [demo-checklist.md](demo-checklist.md).

## Màn hình cần mở sẵn

| # | Cửa sổ | Dùng để |
|---|---|---|
| A | Telegram (khách) - chat với bot | Gửi tin của khách |
| B | Messenger (khách) - tài khoản **có vai trò trên Meta app**, chat với Page | Meta app đang ở chế độ Development nên người khác không nhắn được |
| C | Rocket.Chat `http://localhost:3000` (agent, trạng thái Online) | Trả lời khách |
| D | Cửa sổ terminal đang chạy `npm start` | Chỉ vào log |
| E | Tab `http://localhost:3001/health` | Số liệu |
| F | PowerShell trống | Lệnh demo gián đoạn |
| G | Sơ đồ kiến trúc trong README (mục Architecture) | Mở đầu |

## Trước khi bắt đầu (không tính giờ)

- `npm run demo:check` không còn mục FAIL.
- Phòng Rocket.Chat của khách Telegram và Messenger **đã đóng** (đóng phòng thì AI được bật lại).
  Nếu phòng còn mở mà AI im lặng, khách gõ `/bot`.
- Khách Messenger đã được nạp tài liệu (xem [phần chuẩn bị Messenger](#nạp-tài-liệu-cho-khách-messenger)).
- File [demo-faq.md](demo-faq.md) nằm sẵn trong điện thoại / máy dùng Telegram.
- Một ảnh nhỏ (`demo.png`) nằm sẵn trên Desktop.
- Đoạn văn dài nằm trong clipboard hoặc một file Notepad. Tạo khoảng 4.700 ký tự
  (dưới giới hạn mặc định 5.000 của Rocket.Chat, trên giới hạn 4.096 của Telegram):

```powershell
(1..90 | ForEach-Object { "Dòng $_ : đây là đoạn văn dài để thử tách tin nhắn." }) -join "`n" | Set-Clipboard
```

## Tổng quan thời gian

| Phút | Nội dung |
|---|---|
| 0:00 - 1:00 | Giới thiệu bài toán và kiến trúc |
| 1:00 - 3:30 | Telegram: AI trả lời từ tài liệu, rồi chuyển cho nhân viên |
| 3:30 - 5:00 | Agent trả lời: markdown, ảnh, tin dài |
| 5:00 - 7:00 | Messenger: cùng luồng |
| 7:00 - 8:00 | Đóng phòng, khách nhắn lại, phòng mới |
| 8:00 - 10:30 | (Tuỳ chọn) Rocket.Chat bị tắt rồi bật lại; trong lúc chờ xem `/health` |
| 10:30 - 11:30 | `/health`, log, giới hạn đã biết, kết luận |

Nếu bỏ phần gián đoạn, chuyển phần `/health` lên ngay sau phút 8 và kết thúc ở phút 10.

---

## Phút 0:00 - 1:00: Mở đầu

- **Làm:** mở sơ đồ ở cửa sổ G.
- **Nói:** khách nhắn trên Telegram/Messenger; bridge Node.js chuyển vào Rocket.Chat
  Omnichannel qua API livechat; agent chỉ cần một giao diện; AI trả lời trước, không
  đủ thông tin thì chuyển cho người.
- **Khán giả thấy:** một sơ đồ, hai nền tảng, một hộp thư agent.
- **Dự phòng:** không mở được README thì mở ảnh chụp sơ đồ đã lưu sẵn.

## Phút 1:00 - 3:30: Telegram - AI trả lời từ tài liệu rồi chuyển cho nhân viên

### Bước 1 (1:00): khách gửi tài liệu

- **Làm (A):** gửi file `demo-faq.md` cho bot dưới dạng tài liệu (File).
- **Khán giả thấy:** bot đáp `Đã nhận tài liệu "demo-faq.md". Bạn có thể đặt câu hỏi về
  nội dung tài liệu này.` Trong Rocket.Chat (C) xuất hiện phòng của khách, có file.
- **Nói:** file của khách luôn đến agent; khi AI bật thì được đánh chỉ mục riêng cho
  đúng khách đó.
- **Dự phòng:** chỉ thấy `Đã nhận tài liệu "demo-faq.md".` (không mời hỏi) nghĩa là AI
  đang tạm dừng: gõ `/bot`, đợi `Trợ lý AI đã được bật lại...` rồi sang bước 2. Không
  thấy gì: xem log D có dòng `Received document` không; nếu không, khởi động lại bridge.

### Bước 2 (1:45): hỏi về tài liệu

- **Làm (A):** gõ `Phí giao hàng nội thành là bao nhiêu và giao trong mấy ngày?`
- **Khán giả thấy:** bot trả lời 25.000 đồng, 1 ngày làm việc. Trong phòng Rocket.Chat
  có câu hỏi và dòng `🤖 AI: ...`. Log D có `[ai] Using ... document chunk(s)`.
- **Nói:** tài liệu được tìm theo **từ khoá**, và chỉ trong tài liệu của khách này.
- **Dự phòng:** câu trả lời lạc đề: hỏi `Tóm tắt tài liệu vừa gửi`. AI không phản hồi
  hoặc chuyển ngay cho nhân viên (API chậm quá `AI_TIMEOUT_MS`, mặc định 30 giây): nói
  rằng đây chính là cơ chế an toàn, rồi đi thẳng sang bước 4.

### Bước 3 (2:30, nếu còn giờ): câu hỏi thứ hai

- **Làm (A):** `Chính sách đổi trả thế nào?`
- **Khán giả thấy:** đổi trả trong 7 ngày, còn tem và hoá đơn.
- **Dự phòng:** bỏ qua.

### Bước 4 (2:50): chuyển cho nhân viên

- **Làm (A):** `Tôi muốn khiếu nại đơn hàng, cho tôi gặp nhân viên hỗ trợ.`
- **Khán giả thấy:** khách nhận tin chuyển tiếp (nội dung là `AI_HANDOFF_MESSAGE`; nếu
  không đặt thì là câu tiếng Anh mặc định). Phòng Rocket.Chat có dòng `🤖 AI: ...`.
- **Nói:** sau khi chuyển, AI im lặng trong phòng này 30 phút (`AI_RESUME_AFTER_MINUTES`);
  khách có thể gõ `/bot` để bật lại.
- **Dự phòng:** AI vẫn tự trả lời: agent trả lời một tin bất kỳ, AI sẽ dừng.

## Phút 3:30 - 5:00: Agent trả lời

Ở C, mở phòng của khách Telegram; nếu có nút **Take / Join** thì bấm trước khi trả lời.

### Bước 5 (3:30): markdown

- **Làm (C):** dán:

  ```text
  Chào bạn, *đơn hàng* của bạn _đang được xử lý_. Mã: `DX-1024`. Xem thêm tại [trang hỗ trợ](https://example.com).
  ```

- **Khán giả thấy (A):** chữ đậm, nghiêng, mã, liên kết bấm được; đến trong khoảng 1 giây
  (Rocket.Chat đẩy qua webhook).
- **Dự phòng:** tin đến chậm 10-60 giây: webhook im, polling đang bù. Nói đúng như vậy
  và chỉ vào `rocketChatWebhook` trong `/health`.

### Bước 6 (4:00): ảnh

- **Làm (C):** đính kèm `demo.png`, ghi chú thích `*Ảnh* sản phẩm bạn hỏi`, gửi.
- **Khán giả thấy (A):** ảnh hiện trực tiếp, chú thích đi kèm, có định dạng.
- **Dự phòng:** log D có lỗi tải file: gửi lại một lần; nếu vẫn lỗi, chỉ vào dòng
  `⚠️ [Bridge] ...` trong phòng (bridge báo cho agent khi không gửi được) rồi đi tiếp.

### Bước 7 (4:30): tin dài

- **Làm (C):** dán đoạn dài đã chuẩn bị, gửi.
- **Khán giả thấy (A):** hai tin liên tiếp, đúng thứ tự, không mất dòng.
- **Nói:** Telegram giới hạn 4096 ký tự, Messenger 2000; bridge tự tách.
- **Dự phòng:** Rocket.Chat đề nghị gửi thành file: huỷ, xoá bớt vài dòng rồi gửi lại.

## Phút 5:00 - 7:00: Messenger

### Bước 8 (5:00): AI trả lời

- **Làm (B):** `Phí giao hàng ngoại tỉnh là bao nhiêu?`
- **Khán giả thấy:** Page trả lời 40.000 đồng, 3 đến 5 ngày. C có phòng mới của khách
  Messenger (tên lấy từ hồ sơ Facebook, hoặc `FB <psid>`).
- **Nói:** webhook của Meta đi qua ngrok, được kiểm chữ ký bằng App Secret. File khách
  gửi qua Messenger đến agent nhưng không tự đánh chỉ mục; tài liệu cho khách này được
  quản trị viên nạp qua `/documents/upload`.
- **Dự phòng:** không có gì ở C sau 15 giây: mở `http://127.0.0.1:4040` xem có
  `POST /webhook/facebook` không. Không có: dùng video dự phòng cho phần Messenger và
  làm tiếp trên Telegram.

### Bước 9 (5:45): chuyển cho nhân viên

- **Làm (B):** `Cho tôi gặp nhân viên.`
- **Khán giả thấy:** tin chuyển tiếp trên Messenger.

### Bước 10 (6:15): agent trả lời

- **Làm (C):** Take / Join, gửi lại dòng markdown ở bước 5, rồi gửi `demo.png` kèm chú thích.
- **Khán giả thấy (B):** chữ thường, không còn ký hiệu markdown (Messenger không có định
  dạng); ảnh đến trước, chú thích là một tin riêng ngay sau.
- **Dự phòng:** có dòng `⚠️ [Bridge]` trong phòng: đọc lý do cho khán giả (đó là tính
  năng báo lỗi). Cửa sổ 24 giờ đã đóng thì khách nhắn một tin mới rồi gửi lại.

## Phút 7:00 - 8:00: Đóng phòng, phòng mới

### Bước 11 (7:00): đóng

- **Làm (C):** ở phòng **Telegram**, bấm đóng cuộc trò chuyện (Close / End chat).
- **Khán giả thấy (A):** đúng **một** tin `Cuộc trò chuyện đã kết thúc. Nếu cần hỗ trợ
  thêm, bạn cứ nhắn tin lại nhé!`
- **Dự phòng:** đợi tối đa 1 phút (polling). Không có thì đi tiếp bước 12.

### Bước 12 (7:25): khách nhắn lại

- **Làm (A):** `Mình hỏi thêm: tai nghe S1 bảo hành bao lâu?`
- **Khán giả thấy:** C có **phòng mới**; AI hoạt động lại và trả lời 12 tháng.
- **Làm tiếp (C):** Take / Join phòng mới và trả lời `Mình hỗ trợ tiếp nhé.` (việc này
  dừng AI, cần cho phần sau).
- **Dự phòng:** khách được báo hệ thống không sẵn sàng: kiểm tra agent đang Online
  (Rocket.Chat không mở phòng khi không có agent), rồi nhắn lại.

## Phút 8:00 - 10:30: (Tuỳ chọn) Rocket.Chat gián đoạn

Chỉ làm khi đã tập trước và đo được thời gian Rocket.Chat khởi động lại trên laptop
(thường 1-3 phút). Dùng **Telegram**, phòng đang mở, AI đã dừng (bước 12). Không khởi
động lại bridge và không sửa file mã nguồn trong lúc này. Tên container lấy từ dòng
`Docker: rocketchat` của `demo:check`.

### Bước 13 (8:00): tắt

- **Làm (F):**

  ```powershell
  docker stop rocketchat-compose-200-rocketchat-1
  ```

- **Làm (A):** gõ `Tin 1`, đợi 3 giây, gõ `Tin 2`, rồi `Tin 3`.
- **Khán giả thấy:** khách nhận **một** lần: `Hệ thống hỗ trợ đang tạm gián đoạn. Tin nhắn
  của bạn sẽ được chuyển đến nhân viên khi hệ thống hoạt động trở lại.` Log D có
  `Unavailable; keeping a message`.

### Bước 14 (8:30): bật lại

- **Làm (F):**

  ```powershell
  docker start rocketchat-compose-200-rocketchat-1
  ```

- Trong lúc chờ: trình bày phần `/health` bên dưới.
- **Khán giả thấy (C, tải lại trang khi Rocket.Chat lên):** `Tin 1`, `Tin 2`, `Tin 3` vào
  phòng **đúng thứ tự**, trễ tối đa khoảng 1 phút sau khi Rocket.Chat sẵn sàng.
- **Nói:** bridge giữ tin và thử lại với khoảng cách tăng dần, tối thiểu trong 10 phút;
  với Telegram polling, offset không vượt qua tin đang chờ. Tin Messenger đang chờ được
  lưu lại, nên vẫn được gửi sau khi bridge khởi động lại (tối đa 50 tin mỗi khách).
- **Dự phòng:** quá 3 phút chưa lên: chiếu video dự phòng đoạn này, để Rocket.Chat khởi
  động ở nền, chuyển sang kết luận.

## Phút 10:30 - 11:30: `/health`, log, kết luận

- **Làm (E):** tải lại `http://localhost:3001/health`.
- **Chỉ vào:**
  - `status`, `activeRooms`, `uptimeSeconds`;
  - `rocketChatWebhook`: `enabled`, `alive`, `events`, `delivered`, `rejected`;
  - `lastAgentPollAt`, `lastTelegramPollAt` (mốc thời gian tính bằng mili giây);
  - `facebookQueueDepth`, `rocketChat429`, `customerRateLimited`;
  - `credentialsRejectedAt`: token bị nền tảng từ chối sẽ hiện ở đây.
- **Làm (D):** chỉ một dòng `[timing] ... ai=..ms rocketchat=..ms reply=..ms total=..ms`
  và nói rằng log chỉ ghi độ dài tin nhắn, không ghi nội dung; token được che.
- **Kết luận:** giới hạn đã biết (README, mục Known limitations): Meta app chế độ
  Development, một tiến trình bridge duy nhất, tài liệu AI tìm theo từ khoá, Zalo mới
  kiểm với mock.
- **Dự phòng:** trang không tải: mở ảnh chụp `/health` đã lưu và xem log.

---

## Nạp tài liệu cho khách Messenger

Làm **trước ngày demo**. Cần `ADMIN_API_KEY` trong `.env` (đặt xong khởi động lại bridge).
PSID của khách hiện trong log bridge, dòng `[facebook] Received message { psid: ... }`.
Chạy ở thư mục dự án; lệnh sẽ hỏi PSID và khoá, không lưu vào file:

```powershell
$psid = Read-Host "PSID"; $key = Read-Host "ADMIN_API_KEY"; $body = @{ platform = 'facebook'; platformUserId = $psid; filename = 'demo-faq.md'; content = [IO.File]::ReadAllText("$PWD\docs\demo-faq.md") } | ConvertTo-Json; Invoke-RestMethod -Method Post -Uri http://localhost:3001/documents/upload -Headers @{ Authorization = "Bearer $key" } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
```

Kết quả đúng có `success : True`. Tài liệu lưu trong `data/documents/` và còn nguyên
sau khi khởi động lại.

## Lưu ý để AI trả lời ổn định

- Không đưa vào câu hỏi demo các chủ đề thời tiết hoặc nguyên thủ quốc gia: chúng đi
  qua tra cứu trực tuyến, không dùng tài liệu.
- `AI_BUSINESS_CONTEXT` trong `.env` (nếu có) không nên mâu thuẫn với `demo-faq.md`.
- Bấm **Start** trong chat Telegram mới sẽ nhận lời chào tiếng Anh có sẵn của bot.
- Câu chữ AI trả lời thay đổi giữa các lần; chỉ cần đúng số liệu.
