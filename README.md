# Gợi ý tiếng Đức trên kính Rokid (bản khung 0.1)

Người đối diện nói tiếng Đức → kính hiện **bản dịch tiếng Việt** + **2–3 câu trả lời tiếng Đức trình độ A1** kèm nghĩa.

```
Kính (AIUI agent)                 Server của bạn (Node.js)
mic far-field ──PCM 16kHz──▶  /ws ──▶ Deepgram (nhận dạng tiếng Đức)
                                         │ hết câu
HUD ◀──── JSON dịch + gợi ý ◀──────── Claude (dịch + gợi ý A1)
```

## Thư mục

- `agent/` — agent AIUI chạy trên kính (JavaScript + Ink). Không cần cáp, cài qua app Hi Rokid.
- `server/` — server WebSocket nhận âm thanh, gọi Deepgram và Claude.

## Thao tác trên kính

| Thao tác | Chức năng |
|---|---|
| Chạm gọng | Bắt đầu / dừng nghe |
| Vuốt tới / lui | Chuyển câu gợi ý |
| Quay lại | Thoát agent (tự tắt mic) |

Khi bạn đọc to một câu gợi ý, server nhận ra đó là giọng bạn và **không** tạo gợi ý mới cho câu đó.

## 1. Chạy server

Cần Node.js 20.12 trở lên, khóa API của Deepgram và Anthropic.

```bash
cd server
npm install
cp .env.example .env    # rồi điền APP_TOKEN, DEEPGRAM_API_KEY, ANTHROPIC_API_KEY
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
7. Nói "Hi Rokid, open Goi Y Tieng Duc".

## Đã kiểm tra / chưa kiểm tra

**Đã kiểm tra trong máy:**
- `aix check` của Rokid: cấu trúc, cú pháp, quyền — 0 lỗi; `aix pack` đóng gói thành công.
- Server: 5 test tự động (sai token bị chặn; luồng nghe → dịch → gợi ý; nhận ra giọng của chính bạn; lỗi LLM không làm sập kết nối; đọc JSON từ LLM).

**Chưa kiểm tra (cần kính / khóa API thật):**
- Giao diện trên kính thật và trong Simulator; font tiếng Việt có dấu trên màn hình kính.
- Kết nối thật tới Deepgram và Claude (chưa có khóa API).
- Chế độ mic far-field và chất lượng nhận dạng tiếng Đức chỗ ồn; độ trễ thực tế.
