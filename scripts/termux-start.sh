#!/data/data/com.termux/files/usr/bin/bash
# Chạy server trên điện thoại (có mạng: AI trên mạng, mất mạng: AI trên điện thoại).
# Bật điểm phát wifi của điện thoại và cho kính nối vào trước khi chạy.
MODELS="$HOME/models"
WHISPER_PORT=8178
LLM_PORT=8179
LOGS="$HOME/kinh-goi-y-logs"
CONFIG="$HOME/kinh-goi-y/agent/config.js"
mkdir -p "$LOGS"
termux-wake-lock 2>/dev/null

cleanup() { kill $WHISPER_PID $LLM_PID 2>/dev/null; termux-wake-unlock 2>/dev/null; }
trap cleanup EXIT INT TERM

echo "Đang mở AI nhận giọng và AI dịch trên điện thoại…"
"$HOME/whisper.cpp/build/bin/whisper-server" -m "$MODELS/ggml-small-q5_1.bin" -l vi -t 4 \
  --host 127.0.0.1 --port $WHISPER_PORT > "$LOGS/whisper.log" 2>&1 &
WHISPER_PID=$!
llama-server -m "$MODELS/qwen2.5-3b-instruct-q4_k_m.gguf" -c 2048 -t 4 \
  --host 127.0.0.1 --port $LLM_PORT > "$LOGS/llm.log" 2>&1 &
LLM_PID=$!

for i in $(seq 1 90); do
  W=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:$WHISPER_PORT/ 2>/dev/null)
  L=$(curl -s http://127.0.0.1:$LLM_PORT/health 2>/dev/null)
  if [ "$W" != "000" ] && echo "$L" | grep -q '"ok"'; then break; fi
  kill -0 $WHISPER_PID 2>/dev/null || { echo "AI nhận giọng bị tắt, xem $LOGS/whisper.log"; exit 1; }
  kill -0 $LLM_PID 2>/dev/null || { echo "AI dịch bị tắt, xem $LOGS/llm.log"; exit 1; }
  sleep 2
done
echo "AI trên điện thoại đã sẵn sàng."

# Địa chỉ của điện thoại trên điểm phát wifi: kính phải dùng đúng địa chỉ này.
IP=$(ifconfig 2>/dev/null | awk '/inet 192\.168\./{print $2}' | head -1)
WANT="ws://$IP:8080/ws"
HAVE=$(grep -o "ws://[^']*" "$CONFIG" 2>/dev/null)
if [ -z "$IP" ]; then
  echo "!! Chưa thấy điểm phát wifi. Bật điểm phát rồi chạy lại."
elif [ "$HAVE" != "$WANT" ]; then
  echo "!! Địa chỉ điện thoại đã đổi: $WANT (app kính đang dùng: ${HAVE:-chưa có})"
  echo "!! Cần cập nhật app kính, xem README mục Offline."
else
  echo "Kính kết nối tới: $WANT"
fi

cd "$HOME/kinh-goi-y/server"
APP_TOKEN=$(grep APP_TOKEN "$CONFIG" | cut -d"'" -f2) \
HOST=0.0.0.0 \
LOCAL_WHISPER_URL=http://127.0.0.1:$WHISPER_PORT \
LOCAL_LLM_URL=http://127.0.0.1:$LLM_PORT \
node server.js
