# Agent: Goi Y Tieng Duc

- **Version**: 0.1.0
- **Description**: Nghe người đối diện nói tiếng Đức, hiện bản dịch tiếng Việt và 2–3 câu trả lời gợi ý tiếng Đức (trình độ A1) kèm nghĩa.

## Pages

- `pages/index`: màn hình duy nhất. Mở app là tự nghe.
  - Chạm (Enter / click nhẫn) = đọc to câu tiếng Đức đang hiện (câu của bạn hoặc câu gợi ý). Đang nói tiếng Việt thì chạm = xong. Đang nghỉ thì chạm = nghe lại.
  - Vuốt tới (ArrowUp / lăn lên) = đổi câu gợi ý.
  - Vuốt lùi (ArrowDown / lăn xuống) = "Tôi muốn nói": nói tiếng Việt, ngừng nói ~1,2 giây là tự dịch, chỉ hiện chữ (không tự đọc). Vuốt lùi lần nữa để hủy.
- Không bao giờ tự đọc tiếng Đức; chỉ đọc khi người dùng chạm. Âm thanh đã tải được lưu tạm để chạm lại không phải tải lại.
- Tự tạm nghỉ (tắt mic) sau 60 giây không có tiếng Đức nào và không có thao tác.
- Khi phát tiếng Đức, mic gửi khoảng lặng để server không nhận nhầm là người đối diện nói.

## Capabilities

- Permissions: `RECORD_AUDIO`
- Mic: `getUserMedia` với `microphoneMode: 'far-field'` (ưu tiên người nói phía trước), lùi về `omnidirectional` rồi mặc định nếu thiết bị không hỗ trợ.
- `MediaRecorder` `audio/wav`, mỗi 100 ms một đoạn, bỏ header RIFF, gửi PCM16 16 kHz qua WebSocket tới server riêng (`config.js`).
- Server trả về JSON: bản dịch + gợi ý.

## Privacy

- Âm thanh chỉ được gửi lên server của chính người dùng để nhận dạng giọng nói; agent không lưu âm thanh.
