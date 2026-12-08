#!/data/data/com.termux/files/usr/bin/bash
# Cài một lần: AI chạy trên điện thoại để dùng khi không có mạng.
# Cần wifi lúc chạy (tải khoảng 2,5 GB). Chạy lại an toàn: bỏ qua phần đã có.
set -e
MODELS="$HOME/models"
WHISPER_MODEL="$MODELS/ggml-small-q5_1.bin"
LLM_MODEL="$MODELS/qwen2.5-3b-instruct-q4_k_m.gguf"

echo "== 1/4 Cài công cụ =="
pkg install -y llama-cpp git cmake clang wget nodejs-lts net-tools

echo "== 2/4 Build whisper.cpp (nhận giọng, mất vài phút) =="
if [ ! -x "$HOME/whisper.cpp/build/bin/whisper-server" ]; then
  [ -d "$HOME/whisper.cpp" ] || git clone --depth 1 https://github.com/ggml-org/whisper.cpp "$HOME/whisper.cpp"
  cd "$HOME/whisper.cpp"
  cmake -B build -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_SERVER=ON
  cmake --build build -j4 --target whisper-server
fi

echo "== 3/4 Tải mô hình (2,3 GB, có thể tải tiếp nếu bị ngắt) =="
mkdir -p "$MODELS"
wget -c -O "$WHISPER_MODEL" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin
wget -c -O "$LLM_MODEL" https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf

echo "== 4/4 Cài server =="
cd "$HOME/kinh-goi-y/server" && npm install --omit=dev

echo
echo "Xong. Mỗi lần dùng: bash ~/kinh-goi-y/scripts/termux-start.sh"
