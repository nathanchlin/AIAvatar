#!/usr/bin/env bash
set -e
APP_DIR="/root/xiaoxi-live-avatar"
VENV_PY="/root/xiaoxi-venv/bin/python"
PID_FILE="$APP_DIR/xiaoxi.pid"
LOG_FILE="$APP_DIR/xiaoxi.log"

# 确保 4090 MiniMax H3 Image 独立 ComfyUI (8189) 在线
if [ -d "/root/ComfyUI-H3-Image" ] && [ -x "/root/h3-image-venv/bin/python" ]; then
  if ! curl -sf http://127.0.0.1:8189/system_stats >/dev/null 2>&1; then
    cd /root/ComfyUI-H3-Image
    setsid /root/h3-image-venv/bin/python main.py --listen 0.0.0.0 --port 8189 --disable-auto-launch >> /root/h3-image-install/image-comfyui.log 2>&1 < /dev/null &
    echo $! > /root/h3-image-install/image-server.pid
    echo "AUTO_STARTED_H3_IMAGE_8189_PID=$!"
  fi
fi

if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE" 2>/dev/null || true)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
    sleep 1
  fi
fi

cd "$APP_DIR"
export PYTHONIOENCODING=utf-8
export HOST="${HOST:-0.0.0.0}"
export PORT="${PORT:-8765}"
export HTTPS_PORT="${HTTPS_PORT:-8766}"
export LLM_URL="${LLM_URL:-http://127.0.0.1:11434/v1/chat/completions}"
export LLM_MODEL="${LLM_MODEL:-huihui_ai/gemma-4-abliterated:26b-qat}"
export COMFY_URL="${COMFY_URL:-http://127.0.0.1:8188}"
export COMFY_IMAGE_URL="${COMFY_IMAGE_URL:-http://127.0.0.1:8189}"

setsid "$VENV_PY" -u "$APP_DIR/server.py" > "$LOG_FILE" 2>&1 < /dev/null &
echo $! > "$PID_FILE"
echo "STARTED_PID=$(cat "$PID_FILE")"
