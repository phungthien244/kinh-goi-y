# Agent: Nova

- **Version**: 0.5.0
- **Description**: Nói 1 câu tiếng Việt → hiện 1 câu tiếng Đức ngắn (B1) chia cụm để đọc to, kèm nghĩa tiếng Việt.

## Pages

- `pages/index`: màn hình duy nhất. Mở app ("Rokid, mở Nova") là **nghe 1 câu luôn** sau 0,8 giây, không cần chạm. Nếu không nói gì trong 6 giây thì tắt mic, chờ chạm.
  - Chạm (Enter / click nhẫn) = bắt đầu nói 1 câu. Đang nói thì chạm = xong ngay, dịch luôn.
  - Ngừng nói khoảng 1 giây là tự dịch. Tối đa 12 giây cho một câu.
  - Vuốt tới (ArrowUp / lăn lên) = nghe câu tiếng Đức (chỉ khi bạn yêu cầu, không bao giờ tự đọc).
  - Vuốt lùi (ArrowDown / lăn xuống) = huỷ khi đang nói, hoặc xoá câu đang hiện.
- Mic chỉ mở trong lúc bạn nói một câu, xong là tắt hẳn.
- Không dùng 3 phút thì tự ngắt kết nối server; lần chạm sau tự kết nối lại.
- Câu do AI trên điện thoại dịch (mất mạng) có chữ "offline" ở dòng trạng thái.

## Capabilities

- Permissions: `RECORD_AUDIO`, `INTERNET`
- Mic: `getUserMedia` với `microphoneMode: 'wearer'` (ưu tiên giọng người đeo), lùi về mặc định nếu không hỗ trợ.
- `MediaRecorder` `audio/wav`, mỗi 100 ms một đoạn, bỏ header RIFF, gửi PCM16 16 kHz qua WebSocket tới server riêng (`config.js`).
- Server trả về JSON: câu tiếng Đức, các cụm để đọc, nghĩa tiếng Việt.

## Privacy

- Âm thanh chỉ được gửi lên server của chính người dùng để nhận dạng giọng nói; agent không lưu âm thanh.
