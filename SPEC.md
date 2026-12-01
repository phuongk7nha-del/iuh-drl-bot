# ĐẶC TẢ DỰ ÁN: IUH ĐRL ASSISTANT EXTENSION (MANIFEST V3)

## 1. Mục tiêu & Kiến trúc
- Chrome Extension (Manifest V3) viết bằng Vanilla JavaScript, không dùng framework hay bundler.
- Chạy trực tiếp trên trang danh sách sự kiện Đoàn trường IUH (`*://*.iuh.edu.vn/*`) khi người dùng đang đăng nhập.
- Cấu trúc thư mục (`iuh-drl-bot/`):
  - `manifest.json`
  - `schedule.json` (lịch học cố định của người dùng)
  - `content.js` (quét DOM, phân tích ngày giờ, kiểm tra trùng lịch, chèn nút xác nhận đăng ký)
  - `background.js` (gửi Discord Webhook, gọi Google Calendar API, bắn thông báo trình duyệt)
  - `popup.html` & `popup.js` (cấu hình Discord Webhook URL, xem log sự kiện đã xử lý)
  - `test-logic.js` (tự kiểm tra logic parse DOM & trùng lịch bằng Node `assert`)

## 2. Logic nghiệp vụ cốt lõi
1. **Phân tích DOM (`sample-dom.html`):**
   - Quét `table.tblDoanvien tbody tr`, lấy Tên sự kiện, ID từ `data-target` (`#myModal_<id>`), Thời gian bắt đầu/kết thúc và Địa điểm từ `.modal-body` tương ứng.
   - Tìm phần tử đăng ký khả dụng trong `td[5]` (`a, button, input[type="button"], input[type="submit"]`), bỏ qua các trạng thái loại trừ (`Đã đủ số lượng`, `Hết hạn`, `Đã đăng ký`).
2. **Kiểm tra trùng lịch học (`schedule.json`):**
   - Quy đổi ngày diễn ra sang thứ (`2` đến `8`).
   - Mở rộng khung giờ sự kiện bằng `buffer_minutes` (`±30` phút).
   - Nếu giao nhau (overlap) với bất kỳ lớp nào trong `weekly_classes` -> Tô viền đỏ, gắn badge `TRÙNG LỊCH`, không thông báo và không cho đăng ký.
3. **Human-in-the-loop + Discord Webhook:**
   - Không tự động click nút đăng ký gốc.
   - Khi phát hiện sự kiện hợp lệ mới (chưa có trong `notifiedIds` ở `chrome.storage.local`):
     - Gửi thông báo qua Discord Webhook (`discordWebhookUrl` lưu trong `chrome.storage.local`) gồm: Tên sự kiện, Thời gian, Địa điểm, Link trang IUH.
     - Lưu ID vào `notifiedIds` để tránh spam khi reload.
   - Tô viền xanh `<tr>` và chèn nút `[Xác nhận đăng ký]` ngay trên dòng đó.
   - Chỉ khi người dùng chủ động bấm `[Xác nhận đăng ký]`: extension mới click nút đăng ký gốc, lưu vào `registeredIds`, và yêu cầu `background.js` tạo lịch Google Calendar.
4. **Google Calendar (`background.js`):**
   - Chỉ chạy sau khi người dùng bấm `[Xác nhận đăng ký]` và chưa có trong `calendarCreatedIds`.
   - Dùng `chrome.identity.getAuthToken` + `events.insert` vào lịch `primary` với nhắc trước 60 phút và 15 phút.
