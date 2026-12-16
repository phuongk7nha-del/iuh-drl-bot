# Hướng dẫn tự triển khai `iuh-drl-bot` (Bring Your Own Bot)

Mỗi người tự fork repo để chạy Worker riêng trên GitHub Actions (hoàn toàn miễn phí), dữ liệu lịch học & sự kiện chỉ nằm trong tài khoản Supabase cá nhân của bạn.

---

## Chế độ 1: Nhanh (Khuyên dùng — 1 APK dùng chung + Discord + Supabase)

Không cần cài Flutter hay tạo Firebase. Bạn dùng chung file `.apk` phát hành sẵn và kết nối vào Supabase riêng:

1. **Fork repo** này về tài khoản GitHub của bạn (chọn **Private** nếu muốn riêng tư).
2. **Tạo Supabase (Free Tier):**
   - Tạo project mới tại Supabase.
   - Mở **SQL Editor**, dán và chạy toàn bộ nội dung file [`supabase/schema.sql`](supabase/schema.sql).
   - Mở **Authentication → Users → Add user**, tạo 1 tài khoản email + password cố định cho bạn.
   - Lấy `Project URL`, `anon` (publishable) key, và `service_role` key trong **Project Settings → API**.
3. **Nạp GitHub Secrets** (*Settings → Secrets and variables → Actions*):
   - `IUH_USER` — Mã số sinh viên
   - `IUH_PASS` — Mật khẩu cổng trường
   - `GEMINI_API_KEY` — API key Gemini để đọc mã xác nhận
   - `DISCORD_WEBHOOK_URL` — Webhook kênh Discord cá nhân
   - `TARGET_URL` — `https://doantn.iuh.edu.vn/doanvien.html@211@Tra-cuu`
   - `SUPABASE_URL` — Project URL ở bước 2
   - `SUPABASE_SERVICE_ROLE_KEY` — `service_role` key ở bước 2
4. **Cài APK & Kết nối:**
   - Cài file APK dùng chung lên điện thoại Android.
   - Ở màn hình **Login**, bấm **Cấu hình máy chủ**, nhập `SUPABASE_URL` và `SUPABASE_ANON_KEY` của bạn → **Lưu cấu hình** → đăng nhập bằng email/password vừa tạo ở bước 2.

---

## Chế độ 2: Đầy đủ Push Notification FCM Android (Tùy chọn)

Nếu muốn nhận Push Notification gốc trên Android (ngoài Discord), tạo thêm Firebase miễn phí để tự build APK riêng:

1. Tạo project tại **Firebase Console** → thêm ứng dụng Android với package ID `vn.edu.iuh.drlbot` → tải file `google-services.json`.
2. Vào **Project Settings → Service accounts → Generate new private key** để tải file JSON Service Account.
3. Nạp thêm 3 secret vào **GitHub Repository Secrets**:
   - `GOOGLE_SERVICES_JSON` — toàn bộ nội dung file `google-services.json`
   - `FIREBASE_SERVICE_ACCOUNT_JSON` — toàn bộ nội dung file Service Account JSON
   - `SUPABASE_ANON_KEY` — `anon` key Supabase (tùy chọn gắn sẵn vào APK lúc build)
4. Vào tab **Actions → Build Android APK (IUH DRL) → Run workflow**, đợi build xong và tải file `app-release.apk` trong mục **Artifacts** về cài.
