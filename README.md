# Nova trên kính Rokid (0.6.0 · nói 1 câu, online)

Mở bằng giọng nói (trợ lý kính để tiếng Anh, cần internet): **"Hi Rokid, open the Nova agent"** → nói luôn câu tiếng Việt, không cần chạm.

Chạm gọng → nói **1 câu tiếng Việt** → kính hiện **1 câu tiếng Đức ngắn (B1)**, chia cụm để đọc to, kèm **nghĩa tiếng Việt** để bạn kiểm tra đúng ý.
Mic chỉ bật trong lúc bạn nói câu đó, nên ổn định và đỡ tốn pin.

```
Kính (AIUI agent)                  Server của bạn (Node.js, Render)
chạm → mic (giọng người đeo) ──PCM 16kHz──▶ /ws ──▶ Groq Whisper (tiếng Việt)
                                                    │ ngừng nói ~1 giây
HUD ◀── câu Đức chia cụm + nghĩa ◀─────────── Groq/Claude (rút gọn + dịch)
vuốt tới ──────────────────────────────────▶ Deepgram giọng Elara, chậm 0,85 (chỉ khi bạn yêu cầu)
```

## Thư mục

- `agent/` — agent AIUI chạy trên kính (JavaScript + Ink). Cài qua AIUI Studio + app Hi Rokid.
- `server/` — server WebSocket: nhận giọng tiếng Việt, dịch, đọc tiếng Đức.

## Thao tác trên kính

| Thao tác | Lúc nào | Chức năng |
|---|---|---|
| (mở app) | Vừa mở | Nghe câu tiếng Việt luôn, không cần chạm |
| Chạm gọng | Sẵn sàng / đang hiện câu | Nói câu mới |
| Chạm gọng | Đang nói | Xong ngay, dịch luôn (khỏi chờ 1 giây) |
| Vuốt tới | Đang hiện câu | Nghe câu tiếng Đức (không bao giờ tự đọc) |
| Vuốt lùi | Đang nói | Huỷ câu |
| Vuốt lùi | Đang hiện câu | Xoá màn hình |
| Quay lại | Bất kỳ | Thoát agent |

Ngừng nói khoảng 1 giây là tự dịch. Mỗi câu tối đa 12 giây. Không dùng 3 phút thì kính tự ngắt kết nối; lần chạm sau tự nối lại.

## 1. Chạy server

Cần Node.js 20.12 trở lên, khóa API của Groq và Deepgram (Claude là tuỳ chọn).

```bash
cd server
npm install
cp .env.example .env    # rồi điền APP_TOKEN, GROQ_API_KEY, DEEPGRAM_API_KEY
npm start
```

Kiểm tra: mở `http://localhost:8080/health` phải thấy `{"ok":true}`.

Chạy test (không cần khóa API):

```bash
npm test
```

Kính phải gọi được server qua internet bằng `wss://`. Cách nhanh để thử là mở đường hầm từ máy bạn:

```bash
cloudflared tunnel --url http://localhost:8080
```

Lệnh này in ra một địa chỉ `https://xxxx.trycloudflare.com` → địa chỉ WebSocket là `wss://xxxx.trycloudflare.com/ws`.

## 2. Cấu hình và đưa agent lên AIUI Studio

1. Sửa `agent/config.js`: `SERVER_URL` = địa chỉ `wss://…/ws` ở trên, `APP_TOKEN` = giống trong `.env`.
2. Mở AIUI Studio bản Global: https://aiui-global.rokid.com/
3. Chọn **Import from local folder** → chọn thư mục `agent`.
4. Thử bằng **Preview** (Simulator).
5. **Build & Review → Package AIX**.
6. Trên điện thoại, app Hi Rokid → **Settings → Developer → Update glasses resource package**.
7. Nói "Rokid, mở Nova".

**Lưu ý:** lệnh `aix pack` tạo thư mục ẩn `agent/.aix` chứa ID agent. Luôn xoá thư mục này trước khi nhập vào Studio, nếu không kính có thể báo "Lấy thông tin thất bại".

Thử không cần nói: mở `https://<server>/test?token=<APP_TOKEN>`, gõ câu tiếng Việt → kính (hoặc Simulator) hiện câu tiếng Đức.

## Đã kiểm tra / chưa kiểm tra

**Đã kiểm tra trong máy (0.3.0):**
- `aix check` của Rokid: 0 lỗi; `aix pack` đóng gói thành công.
- Server: 20 test tự động, gồm: câu tiếng Đức có cụm ghép lại đúng nguyên văn, chế độ 1 câu không mở luồng nhận dạng tiếng Đức (không tốn phí Deepgram), câu quá ngắn / không nói gì / lỗi AI đều báo rõ.
- Màn hình kính: chạy thử từng thao tác trên kính giả lập (chạm, vuốt tới, vuốt lùi, mất mạng, kết quả đến muộn sau khi huỷ). Mic luôn tắt sau mỗi câu.

**Chưa kiểm tra (cần kính thật):**
- Chế độ mic `wearer` trên kính thật khi chỗ ồn; độ trễ thực tế.
- Câu tiếng Đức 4 cụm cỡ chữ 22px có vừa màn hình kính không.
