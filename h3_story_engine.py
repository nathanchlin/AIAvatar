"""
MiniMax H3 互动影游引擎（h3_story_engine.py）

核心能力：
1. 角色卡（Character Card）+ 环境卡（Environment Card）管理，支持上传自定义图片或直接调用本地 MiniMax H3 生图建卡。
2. 互动影游分支剧情树与本地 JSON 存档（assets/h3story/），支持：
   - 选项推动剧情 + 玩家自由输入行动
   - 状态追踪（地点、时间、好感度、物品/线索、关键标记）
   - 任意历史节点回溯重选（分支探索）
3. 9:16 竖屏本地 MiniMax H3（ComfyUI）多模式出图与出有声视频：
   - 多卡融合分镜图（minimax_h3_image_pruned_w4a8 + MiniMaxH3ImageConditioning，<Picture 1>/<Picture 2> 角色卡+环境卡融合）
   - 分镜首帧转有声视频（minimax_h3_fl2va_pruned_int8_convrot + 4步/8步 Turbo LoRA + MiniMaxH3ImageToVideo，原生对白与环境音）
   - 多卡参考直出有声视频（minimax_h3_fused_refdelta / ref2va + MiniMaxH3ReferenceToVideo）
   - 自动抽取视频末帧（last_frame）供下一幕无缝续演
4. 异步任务队列（防反向代理超时），同时支持自动/手动切换 MiniMax 云端 9:16 兜底与完全独立的默认开局示例包。
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import os
import random
import re
import shutil
import subprocess
import threading
import time
import urllib.parse
import uuid
from pathlib import Path
from typing import Any

import httpx

# 9:16 竖屏分辨率档位（全部严格为 32 的整数倍，适配 MiniMax H3 潜空间网格；默认 480P · 10秒）
H3_STORY_PRESETS: dict[str, dict[str, Any]] = {
    "fast": {
        "label": "480P · 10秒 极速影游 (9:16 有声剧情视频 · 推荐)",
        "img_width": 768,
        "img_height": 1344,
        "img_steps": 6,
        "vid_width": 480,
        "vid_height": 864,  # 15*32 × 27*32 = 480P 9:16
        "vid_frames": 243,  # 17*14 + 5 = 243 帧 @ 24fps ≈ 10.125s
        "vid_steps": 4,
        "prefer_lora_steps": 4,
        "cloud_resolution": "480P",
        "cloud_duration": 10,
    },
    "standard": {
        "label": "480P · 10秒 精细影游 (9:16 有声剧情视频)",
        "img_width": 896,
        "img_height": 1600,
        "img_steps": 6,
        "vid_width": 480,
        "vid_height": 864,
        "vid_frames": 243,  # ≈ 10.125s
        "vid_steps": 8,
        "prefer_lora_steps": 8,
        "cloud_resolution": "480P",
        "cloud_duration": 10,
    },
    "hd": {
        "label": "768P · 10秒 高清影游 (9:16 有声剧情视频)",
        "img_width": 1024,
        "img_height": 1824,
        "img_steps": 8,
        "vid_width": 544,
        "vid_height": 960,
        "vid_frames": 243,
        "vid_steps": 8,
        "prefer_lora_steps": 8,
        "cloud_resolution": "768P",
        "cloud_duration": 10,
    },
}

# MiniMax H3 Image 通用画幅尺寸表（全部严格为 32 的整数倍）
H3_IMAGE_ASPECT_SIZES: dict[str, tuple[int, int]] = {
    "9:16": (768, 1344),
    "16:9": (1344, 768),
    "1:1": (1024, 1024),
    "3:4": (896, 1184),
    "4:3": (1184, 896),
    "2k_9:16": (1088, 1920),
    "2k_16:9": (1920, 1088),
    "2k_1:1": (2048, 2048),
}

# 商用 MiniMax 云端视频模型选项（对应 POST /v2/video_generation）
CLOUD_STORY_VIDEO_MODELS: dict[str, dict[str, str]] = {
    "MiniMax-H3-Highspeed": {
        "id": "MiniMax-H3-Highspeed",
        "label": "MiniMax-H3-Highspeed (极速商用 · 推荐)",
        "desc": "云端高速音画同步，480P/768P，4~15秒原生对白与环境音",
    },
    "MiniMax-H3-Lite": {
        "id": "MiniMax-H3-Lite",
        "label": "MiniMax-H3-Lite (轻量高性价比)",
        "desc": "更低单次成本，适合高频剧情分支快速试演",
    },
    "MiniMax-H3": {
        "id": "MiniMax-H3",
        "label": "MiniMax-H3 (旗舰画质)",
        "desc": "电影级细节与光影表现，适合高质量成片",
    },
}

DEFAULT_STORY_ID = "demo_rainy_clocktower"

DEFAULT_STARTER_STORY: dict[str, Any] = {
    "id": DEFAULT_STORY_ID,
    "title": "雨夜钟楼：雾港谜影",
    "genre": "都市悬疑 · 互动影游",
    "aspect_ratio": "9:16",
    "premise": (
        "暴雨笼罩的雾港午夜，钟楼老钟在 23:47 突然停摆。你受邀来到顶层古董钟表修复室，"
        "神秘女修复师林晚递来一块与你记忆碎片一模一样的黄铜怀表，表盘背面刻着一行新鲜划痕——"
        "「别相信零点后敲门的人」。距离零点只剩十三分钟。"
    ),
    "cards": {
        "characters": [
            {
                "id": "char_linwan",
                "name": "林晚",
                "role": "女主 · 古董钟表修复师",
                "appearance": (
                    "24-year-old East Asian woman with shoulder-length softly wavy black hair, "
                    "amber eyes, subtle silver hairpin, wearing a tailored dark camel trench coat "
                    "over a cream turtleneck sweater, holding an antique brass pocket watch"
                ),
                "personality": "冷静敏锐、外冷内热、说话克制但眼神藏着秘密，对时间与机械结构极为执着。",
                "voice_desc": "清冷低柔的年轻女声，语速沉稳，雨夜中带着一丝克制的紧绷感。",
                "image_url": "/assets/h3story/cards/char_linwan.png",
                "enabled": True,
            }
        ],
        "environments": [
            {
                "id": "env_clocktower",
                "name": "雾港雨夜钟楼书房",
                "location_tag": "钟楼顶层 · 修复室",
                "visual_desc": (
                    "Moody neo-noir antique clocktower study at midnight during heavy rain, "
                    "tall arched gothic window streaming with raindrops and cool cyan neon city mist outside, "
                    "warm amber brass banker's lamp on a cluttered dark oak workbench covered with gears, "
                    "blueprints, and ticking wall clocks, dramatic chiaroscuro volumetric lighting, vertical 9:16 cinema."
                ),
                "mood": "冷暖撞色 · 暴雨悬疑",
                "image_url": "/assets/h3story/cards/env_clocktower.png",
                "enabled": True,
            }
        ],
    },
    "current_node_id": "node_0",
    "nodes": {
        "node_0": {
            "id": "node_0",
            "parent_id": None,
            "turn": 1,
            "chapter": "序幕 · 停摆的 23:47",
            "choice_taken": "开场",
            "narration": (
                "暴雨猛烈敲打着钟楼顶层的拱形彩窗，窗外雾港的冷蓝霓虹在水痕间扭曲闪烁。"
                "空气里弥漫着机油、旧纸张与雨水的潮湿气味。老旧的落地钟齿轮戛然而止，指针死死停在 23:47。"
                "桌灯暖黄的光晕下，林晚抬起琥珀色的眼睛看着你，将一枚仍带着余温的黄铜怀表推到桌沿。"
            ),
            "dialogue": [
                {
                    "speaker": "林晚",
                    "line": "你比约定的时间早到了三分钟。看看表背那行刻痕——零点钟声响起之前，我们只有一次选对的机会。",
                    "tone": "压低声音，冷静却隐隐透出急迫",
                }
            ],
            "scene_summary": "雨夜钟楼书房内，林晚在暖黄台灯与窗外蓝雨霓虹的对比光影下，将停摆的黄铜怀表递向镜头。",
            "image_prompt": (
                "Vertical 9:16 cinematic film still, photorealistic interactive movie frame. "
                "The woman from <Picture 1> stands beside the dark oak workbench inside the rainy clocktower study from <Picture 2>, "
                "leaning slightly toward the camera while extending an antique brass pocket watch in her hand. "
                "Warm amber desk lamp illuminating her face and trench coat against cool blue rain-streaked gothic window and neon city fog behind her. "
                "Shallow depth of field, 35mm anamorphic lens flare, subtle film grain, moody suspense atmosphere, no text, no watermark."
            ),
            "video_prompt": (
                "Vertical 9:16 cinematic 10-second live-action interactive movie opening shot, slow smooth dramatic push-in camera. "
                "Rain streaks heavily down the tall arched gothic window behind her as cool cyan neon city fog shimmers outside, "
                "and warm amber banker's lamp light flickers softly across the antique oak workbench covered with brass clock gears. "
                "Starting from the exact frame, the young East Asian woman blinks intently, slowly leans forward, lifts the antique brass pocket watch "
                "closer toward the viewer and gently tilts the engraved watch back into the warm light with a composed yet urgent expression. "
                "She speaks clearly and naturally in Mandarin with exact lip sync: "
                "'你比约定的时间早到了三分钟。看看表背那行刻痕——零点钟声响起之前，我们只有一次选对的机会。' "
                "At the end, she pauses, holding the viewer's gaze steadily as the distant clocktower hums in suspense. "
                "Audio: steady heavy rain tapping on arched glass, distant muffled thunder, antique brass clock ticking stopping abruptly at 23:47, "
                "clear calm young female Mandarin voice, dark neo-noir atmospheric suspense soundscape."
            ),
            "active_char_ids": ["char_linwan"],
            "active_env_id": "env_clocktower",
            "choices": [
                {
                    "id": "c1",
                    "label": "接过怀表，撬开表盖检查内部机芯与刻痕",
                    "hint": "搜证推理 · 发现隐藏机关",
                    "mood": "mystery",
                },
                {
                    "id": "c2",
                    "label": "直视林晚追问：这块表为什么会有我的名字缩写？",
                    "hint": "人物试探 · 提升羁绊或触发隐情",
                    "mood": "tension",
                },
                {
                    "id": "c3",
                    "label": "立刻走到楼梯口反锁木门，先确认楼下有没有脚步声",
                    "hint": "警惕防守 · 应对零点来客",
                    "mood": "action",
                },
            ],
            "state": {
                "location": "雾港钟楼 · 顶层修复室",
                "time": "23:47",
                "affinity": {"林晚": 55},
                "inventory": ["停摆的黄铜怀表"],
                "flags": ["序幕开启", "距离零点13分钟"],
            },
            "image_url": "/assets/h3story/media/demo_node_0.png",
            "video_url": "/assets/h3story/media/demo_node_0.mp4",
            "last_frame_url": "/assets/h3story/media/demo_node_0_last.png",
            "image_meta": {"engine": "starter", "width": 576, "height": 1024},
            "video_meta": {"engine": "comfy_local", "model": "minimax_h3_fl2va_pruned_int8_convrot.safetensors", "resolution": "480P", "duration": 10.1, "width": 480, "height": 864},
            "created_at": "2026-11-28 16:00:00",
        }
    },
    "created_at": "2026-11-28 16:00:00",
    "updated_at": "2026-11-28 16:00:00",
}


def _now_str() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


def _safe_id(prefix: str) -> str:
    return f"{prefix}_{int(time.time())}_{uuid.uuid4().hex[:6]}"


def _extract_json_object(raw: str) -> dict[str, Any] | None:
    if not raw:
        return None
    s = re.sub(r"<think>[\s\S]*?</think>", "", raw, flags=re.I).strip()
    s = re.sub(r"^```(?:json)?\s*", "", s, flags=re.I)
    s = re.sub(r"\s*```$", "", s).strip()
    start = s.find("{")
    end = s.rfind("}")
    if start == -1 or end == -1 or end <= start:
        return None
    candidate = s[start : end + 1]
    for cand in (candidate, re.sub(r",\s*([}\]])", r"\1", candidate)):
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict):
                return obj
        except Exception:
            continue
    return None


def _find_ffmpeg_bin() -> str | None:
    fb = shutil.which("ffmpeg")
    if fb:
        return fb
    try:
        import imageio_ffmpeg  # type: ignore

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and Path(exe).exists():
            return exe
    except Exception:
        pass
    return None


def _probe_video_info(video_path: Path) -> dict[str, Any]:
    """探测视频的宽、高与时长（优先 ffprobe，其次 PyAV），失败返回空字典。"""
    if not video_path.exists():
        return {}
    ffprobe = shutil.which("ffprobe")
    if ffprobe:
        try:
            res = subprocess.run(
                [
                    ffprobe,
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_entries",
                    "stream=width,height:format=duration",
                    "-of",
                    "json",
                    str(video_path),
                ],
                capture_output=True,
                text=True,
                timeout=12,
                check=True,
            )
            data = json.loads(res.stdout or "{}")
            out: dict[str, Any] = {}
            streams = data.get("streams") or []
            if streams:
                if streams[0].get("width"):
                    out["width"] = int(streams[0]["width"])
                if streams[0].get("height"):
                    out["height"] = int(streams[0]["height"])
            dur = (data.get("format") or {}).get("duration")
            if dur:
                out["duration"] = round(float(dur), 1)
            return out
        except Exception:
            pass
    try:
        import av  # type: ignore

        with av.open(str(video_path)) as container:
            v = container.streams.video[0]
            dur = float(container.duration) / 1_000_000.0 if container.duration else 0.0
            out = {"width": int(v.width), "height": int(v.height)}
            if dur > 0:
                out["duration"] = round(dur, 1)
            return out
    except Exception:
        return {}


def _extract_last_frame(video_path: Path, out_png: Path) -> bool:
    """提取视频末帧作为下一幕连续锚点图（依次支持 ffmpeg / imageio-ffmpeg / PyAV / comfy-venv PyAV / OpenCV）。"""
    if not video_path.exists():
        return False
    out_png.parent.mkdir(parents=True, exist_ok=True)

    ffmpeg_bin = _find_ffmpeg_bin()
    if ffmpeg_bin:
        try:
            subprocess.run(
                [
                    ffmpeg_bin,
                    "-y",
                    "-sseof",
                    "-0.15",
                    "-i",
                    str(video_path),
                    "-update",
                    "1",
                    "-frames:v",
                    "1",
                    str(out_png),
                ],
                check=True,
                capture_output=True,
                timeout=25,
            )
            if out_png.exists() and out_png.stat().st_size > 1024:
                return True
        except Exception:
            pass

    # 兜底 1: 当前环境 PyAV
    try:
        import av  # type: ignore

        with av.open(str(video_path)) as container:
            last_img = None
            for frame in container.decode(video=0):
                last_img = frame
            if last_img is not None:
                last_img.to_image().save(out_png, "PNG")
                if out_png.exists() and out_png.stat().st_size > 1024:
                    return True
    except Exception:
        pass

    # 兜底 2: Linux GPU 容器内 ComfyUI 虚拟环境通常自带 PyAV
    comfy_py = Path("/root/comfy-venv/bin/python")
    if comfy_py.exists():
        try:
            code = (
                "import sys, av; "
                "c = av.open(sys.argv[1]); "
                "last = None\n"
                "for f in c.decode(video=0): last = f\n"
                "if last is not None: last.to_image().save(sys.argv[2], 'PNG')"
            )
            subprocess.run([str(comfy_py), "-c", code, str(video_path), str(out_png)], check=True, capture_output=True, timeout=25)
            if out_png.exists() and out_png.stat().st_size > 1024:
                return True
        except Exception:
            pass

    # 兜底 3: OpenCV
    try:
        import cv2  # type: ignore

        cap = cv2.VideoCapture(str(video_path))
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        if total > 1:
            cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, total - 2))
        ok, frame = cap.read()
        cap.release()
        if ok and frame is not None:
            cv2.imwrite(str(out_png), frame)
            if out_png.exists() and out_png.stat().st_size > 1024:
                return True
    except Exception:
        pass

    return False


def _ensure_fallback_card_png(dest: Path, title: str, subtitle: str, palette: tuple[tuple[int, int, int], tuple[int, int, int]]) -> None:
    """仅当尚未生成真实 MiniMax H3 图片时创建干净的 9:16 占位卡，确保前端永不裂图。"""
    if dest.exists() and dest.stat().st_size > 2048:
        return
    try:
        from PIL import Image, ImageDraw
    except Exception:
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    w, h = 576, 1024
    c1, c2 = palette
    img = Image.new("RGB", (w, h), c1)
    draw = ImageDraw.Draw(img)
    for y in range(h):
        t = y / max(1, h - 1)
        r = int(c1[0] * (1 - t) + c2[0] * t)
        g = int(c1[1] * (1 - t) + c2[1] * t)
        b = int(c1[2] * (1 - t) + c2[2] * t)
        draw.line([(0, y), (w, y)], fill=(r, g, b))
    draw.rectangle([28, 28, w - 28, h - 28], outline=(210, 175, 115), width=2)
    draw.text((52, h - 160), title, fill=(245, 240, 230))
    draw.text((52, h - 120), subtitle, fill=(175, 195, 220))
    img.save(dest, "PNG")


class H3StoryManager:
    """管理 H3 互动影游的卡库、存档、异步生图/生视频任务与本地 ComfyUI MiniMax H3 编排。"""

    def __init__(
        self,
        assets_dir: Path,
        default_comfy_url: str = "http://127.0.0.1:8188",
        default_image_comfy_url: str = "",
        minimax_cloud: Any = None,
    ) -> None:
        self.assets_dir = assets_dir
        self.root_dir = assets_dir / "h3story"
        self.cards_dir = self.root_dir / "cards"
        self.media_dir = self.root_dir / "media"
        self.stories_dir = self.root_dir / "stories"
        self.free_images_dir = assets_dir / "h3image"
        self.free_refs_dir = self.free_images_dir / "refs"
        self.config_path = self.root_dir / "config.json"

        for d in (self.root_dir, self.cards_dir, self.media_dir, self.stories_dir, self.free_images_dir, self.free_refs_dir):
            d.mkdir(parents=True, exist_ok=True)

        self.default_comfy_url = (default_comfy_url or "http://127.0.0.1:8188").rstrip("/")
        env_img_url = os.environ.get("COMFY_IMAGE_URL", "").strip()
        self.default_image_comfy_url = (default_image_comfy_url or env_img_url or "http://127.0.0.1:8189").rstrip("/")
        self.minimax_cloud = minimax_cloud

        self._lock = threading.RLock()
        self._comfy_gpu_lock = threading.Lock()
        self._upload_cache: dict[str, str] = {}  # (comfy_url|sha256) -> uploaded filename
        self._jobs: dict[str, dict[str, Any]] = {}
        self._config = self._load_config()

        self._ensure_starter_story()

    def _load_config(self) -> dict[str, Any]:
        cfg = {
            "comfy_url": self.default_comfy_url,
            "image_comfy_url": self.default_image_comfy_url,
            "default_quality": "fast",
            "default_engine": "auto",  # auto | minimax_cloud | comfy_local
            "cloud_video_model": "MiniMax-H3-Highspeed",  # MiniMax-H3-Highspeed | MiniMax-H3-Lite | MiniMax-H3
            "default_video_mode": "fl2va",  # fl2va (首帧转有声视频) | ref2va (多卡直出有声视频)
            "auto_generate_media": "video",  # video (每幕选择后自动加载480P·10s视频) | both (先出图再转视频) | image | none
            "video_duration": 10,  # 目标单幕视频时长（秒），默认 10 秒
            "video_resolution": "480P",  # 480P | 768P
            "free_vram_after": True,
            "use_prev_last_frame": True,  # 默认衔接上一幕尾帧，让连续剧情视频无缝过渡
        }
        if self.config_path.exists():
            try:
                saved = json.loads(self.config_path.read_text(encoding="utf-8"))
                if isinstance(saved, dict):
                    cfg.update({k: v for k, v in saved.items() if v is not None})
            except Exception:
                pass
        if not str(cfg.get("image_comfy_url") or "").strip():
            cfg["image_comfy_url"] = self.default_image_comfy_url
        return cfg

    def _save_config(self) -> None:
        try:
            self.config_path.write_text(
                json.dumps(self._config, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        except Exception:
            pass

    def get_config(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._config)

    def update_config(self, updates: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            for k in (
                "comfy_url",
                "image_comfy_url",
                "default_quality",
                "default_engine",
                "cloud_video_model",
                "default_video_mode",
                "auto_generate_media",
                "video_duration",
                "video_resolution",
                "free_vram_after",
                "use_prev_last_frame",
            ):
                if k in updates and updates[k] is not None:
                    val = updates[k]
                    if k == "comfy_url":
                        val = str(val).strip().rstrip("/") or self.default_comfy_url
                    elif k == "image_comfy_url":
                        val = str(val).strip().rstrip("/") or self.default_image_comfy_url
                    elif k == "default_engine":
                        v = str(val).strip().lower()
                        val = v if v in ("auto", "comfy_local", "minimax_cloud") else "auto"
                    elif k == "cloud_video_model":
                        v = str(val).strip()
                        val = v if v in CLOUD_STORY_VIDEO_MODELS else "MiniMax-H3-Highspeed"
                    elif k == "video_duration":
                        try:
                            val = int(min(15, max(4, int(val))))
                        except Exception:
                            val = 10
                    elif k == "video_resolution":
                        v = str(val).strip().upper()
                        val = v if v in ("480P", "768P") else "480P"
                    self._config[k] = val
            self._save_config()
            return dict(self._config)

    def _story_path(self, story_id: str) -> Path:
        safe = re.sub(r"[^a-zA-Z0-9_\-]", "_", story_id)
        return self.stories_dir / f"{safe}.json"

    def _ensure_starter_story(self) -> None:
        # 仅当卡片尚无真实图片时生成占位，防止首次打开裂图；已有真实 H3 图则直接保留
        _ensure_fallback_card_png(
            self.cards_dir / "char_linwan.png",
            "Lin Wan (Character Card)",
            "9:16 Starter Card",
            ((24, 34, 58), (88, 62, 48)),
        )
        _ensure_fallback_card_png(
            self.cards_dir / "env_clocktower.png",
            "Rainy Clocktower Study",
            "9:16 Environment Card",
            ((12, 24, 44), (36, 52, 74)),
        )
        starter_path = self._story_path(DEFAULT_STORY_ID)
        if not starter_path.exists():
            data = json.loads(json.dumps(DEFAULT_STARTER_STORY, ensure_ascii=False))
            # 如果开场媒体文件还不存在，清空对应 url 让前端显示"点击生成"或使用环境卡底图
            n0 = data["nodes"]["node_0"]
            if not (self.media_dir / "demo_node_0.png").exists():
                n0["image_url"] = ""
            if not (self.media_dir / "demo_node_0.mp4").exists():
                n0["video_url"] = ""
            if not (self.media_dir / "demo_node_0_last.png").exists():
                n0["last_frame_url"] = ""
            starter_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    def list_stories(self) -> list[dict[str, Any]]:
        self._ensure_starter_story()
        out: list[dict[str, Any]] = []
        for p in sorted(self.stories_dir.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True):
            try:
                d = json.loads(p.read_text(encoding="utf-8"))
                nodes = d.get("nodes") or {}
                cur_id = d.get("current_node_id") or "node_0"
                cur = nodes.get(cur_id) or {}
                out.append(
                    {
                        "id": d.get("id") or p.stem,
                        "title": d.get("title") or p.stem,
                        "genre": d.get("genre") or "互动影游",
                        "aspect_ratio": d.get("aspect_ratio") or "9:16",
                        "node_count": len(nodes),
                        "current_chapter": cur.get("chapter") or "",
                        "cover_url": cur.get("image_url")
                        or ((d.get("cards") or {}).get("characters") or [{}])[0].get("image_url", ""),
                        "updated_at": d.get("updated_at") or "",
                    }
                )
            except Exception:
                continue
        return out

    def get_story(self, story_id: str) -> dict[str, Any]:
        self._ensure_starter_story()
        p = self._story_path(story_id)
        if not p.exists():
            raise FileNotFoundError(f"剧情存档不存在: {story_id}")
        with self._lock:
            d = json.loads(p.read_text(encoding="utf-8"))
        # 校验开场媒体是否存在（避免文件被手动清理后产生 404）
        for node in (d.get("nodes") or {}).values():
            for key in ("image_url", "video_url", "last_frame_url"):
                u = str(node.get(key) or "")
                if u.startswith("/assets/h3story/"):
                    fp = self.assets_dir / u.removeprefix("/assets/")
                    if not fp.exists():
                        node[key] = ""
        return d

    def save_story(self, story: dict[str, Any]) -> dict[str, Any]:
        story["updated_at"] = _now_str()
        p = self._story_path(story["id"])
        with self._lock:
            p.write_text(json.dumps(story, ensure_ascii=False, indent=2), encoding="utf-8")
        return story

    def create_story(
        self,
        title: str,
        premise: str,
        genre: str = "互动影游 · 9:16",
        copy_default_cards: bool = True,
    ) -> dict[str, Any]:
        sid = _safe_id("story")
        now = _now_str()
        cards = (
            json.loads(json.dumps(DEFAULT_STARTER_STORY["cards"], ensure_ascii=False))
            if copy_default_cards
            else {"characters": [], "environments": []}
        )
        chars = cards.get("characters") or []
        envs = cards.get("environments") or []
        char_name = chars[0]["name"] if chars else "主角"
        env_name = envs[0]["name"] if envs else "未知场景"
        env_desc = envs[0].get("visual_desc", "") if envs else premise
        char_app = chars[0].get("appearance", "") if chars else ""

        img_prompt_parts = [
            "Vertical 9:16 cinematic film still, photorealistic interactive movie opening shot."
        ]
        if chars and envs:
            img_prompt_parts.append(
                f"The character from <Picture 1> ({char_app[:140]}) inside the environment from <Picture 2> ({env_desc[:140]})."
            )
        elif chars:
            img_prompt_parts.append(f"The character from <Picture 1> ({char_app[:140]}).")
        elif envs:
            img_prompt_parts.append(f"Inside the environment from <Picture 1> ({env_desc[:140]}).")
        img_prompt_parts.append(f"Story scene: {premise[:240]}. Dramatic cinematic lighting, shallow depth of field, no text.")

        story: dict[str, Any] = {
            "id": sid,
            "title": (title or "未命名互动影游").strip()[:60],
            "genre": (genre or "互动影游 · 9:16").strip()[:40],
            "aspect_ratio": "9:16",
            "premise": (premise or "一段新的 9:16 互动影游旅程由此展开。").strip(),
            "cards": cards,
            "current_node_id": "node_0",
            "nodes": {
                "node_0": {
                    "id": "node_0",
                    "parent_id": None,
                    "turn": 1,
                    "chapter": "第一幕 · 序章启程",
                    "choice_taken": "开场",
                    "narration": premise.strip() or f"镜头缓缓推近{env_name}，{char_name}正等待你的第一个决定。",
                    "dialogue": [
                        {
                            "speaker": char_name,
                            "line": "准备好了吗？接下来的每一步选择，都会改写今晚的结局。",
                            "tone": "沉稳而期待",
                        }
                    ],
                    "scene_summary": f"{env_name}中，{char_name}迎面注视镜头，故事正式拉开帷幕。",
                    "image_prompt": " ".join(img_prompt_parts),
                    "video_prompt": (
                        "Vertical 9:16 cinematic live-action shot, gentle slow push-in camera, atmospheric lighting. "
                        f"{char_name} looks intently toward the camera, subtle natural breathing and expression shift, "
                        "speaks clearly in Mandarin: '准备好了吗？接下来的每一步，都会改写今晚的结局。' "
                        "Audio: rich ambient room soundscape, clear Mandarin dialogue, subtle cinematic tension."
                    ),
                    "active_char_ids": [c["id"] for c in chars if c.get("enabled", True)][:2],
                    "active_env_id": envs[0]["id"] if envs else "",
                    "choices": [
                        {"id": "c1", "label": "仔细观察四周环境，寻找隐藏线索", "hint": "探索线索", "mood": "mystery"},
                        {"id": "c2", "label": f"主动与{char_name}交谈，试探对方真实意图", "hint": "人物互动", "mood": "tension"},
                        {"id": "c3", "label": "直接采取果断行动，推进眼前局势", "hint": "推进剧情", "mood": "action"},
                    ],
                    "state": {
                        "location": env_name,
                        "time": "序幕",
                        "affinity": {char_name: 50} if chars else {},
                        "inventory": [],
                        "flags": ["新开局"],
                    },
                    "image_url": "",
                    "video_url": "",
                    "last_frame_url": "",
                    "image_meta": {},
                    "video_meta": {},
                    "created_at": now,
                }
            },
            "created_at": now,
            "updated_at": now,
        }
        return self.save_story(story)

    def reset_demo_story(self) -> dict[str, Any]:
        """重置默认示例剧情的进度与分支（保留已生成的开场图/视频与默认角色环境卡）。"""
        p = self._story_path(DEFAULT_STORY_ID)
        if p.exists():
            p.unlink(missing_ok=True)
        self._ensure_starter_story()
        return self.get_story(DEFAULT_STORY_ID)

    # ---------- 角色卡 / 环境卡 CRUD ----------

    def save_uploaded_card_image(self, filename: str, raw: bytes, card_type: str = "character") -> str:
        ext = Path(filename or "card.png").suffix.lower()
        if ext not in (".png", ".jpg", ".jpeg", ".webp"):
            ext = ".png"
        prefix = "char" if card_type == "character" else "env"
        fname = f"{prefix}_{int(time.time())}_{uuid.uuid4().hex[:6]}{ext}"
        dest = self.cards_dir / fname
        dest.write_bytes(raw)
        return f"/assets/h3story/cards/{fname}"

    def upsert_card(self, story_id: str, card_type: str, card_data: dict[str, Any]) -> dict[str, Any]:
        story = self.get_story(story_id)
        bucket_key = "characters" if card_type == "character" else "environments"
        bucket: list[dict[str, Any]] = story.setdefault("cards", {}).setdefault(bucket_key, [])

        cid = str(card_data.get("id") or "").strip() or _safe_id("char" if card_type == "character" else "env")
        existing = next((c for c in bucket if c.get("id") == cid), None)

        if card_type == "character":
            item = {
                "id": cid,
                "name": str(card_data.get("name") or "未命名角色").strip()[:32],
                "role": str(card_data.get("role") or "登场角色").strip()[:48],
                "appearance": str(card_data.get("appearance") or "").strip()[:600],
                "personality": str(card_data.get("personality") or "").strip()[:400],
                "voice_desc": str(card_data.get("voice_desc") or "").strip()[:200],
                "image_url": str(card_data.get("image_url") or (existing or {}).get("image_url") or "").strip(),
                "enabled": bool(card_data.get("enabled", True)),
            }
        else:
            item = {
                "id": cid,
                "name": str(card_data.get("name") or "未命名场景").strip()[:40],
                "location_tag": str(card_data.get("location_tag") or "").strip()[:40],
                "visual_desc": str(card_data.get("visual_desc") or "").strip()[:700],
                "mood": str(card_data.get("mood") or "电影质感").strip()[:40],
                "image_url": str(card_data.get("image_url") or (existing or {}).get("image_url") or "").strip(),
                "enabled": bool(card_data.get("enabled", True)),
            }

        if existing:
            existing.update(item)
        else:
            bucket.append(item)
        self.save_story(story)
        return {"ok": True, "card": item, "story": story}

    def delete_card(self, story_id: str, card_type: str, card_id: str) -> dict[str, Any]:
        story = self.get_story(story_id)
        bucket_key = "characters" if card_type == "character" else "environments"
        bucket = story.setdefault("cards", {}).setdefault(bucket_key, [])
        story["cards"][bucket_key] = [c for c in bucket if c.get("id") != card_id]
        self.save_story(story)
        return {"ok": True, "story": story}

    def select_node(self, story_id: str, node_id: str) -> dict[str, Any]:
        story = self.get_story(story_id)
        if node_id not in (story.get("nodes") or {}):
            raise KeyError(f"节点不存在: {node_id}")
        story["current_node_id"] = node_id
        self.save_story(story)
        return story

    # ---------- ComfyUI 本地 MiniMax H3 探测与执行 ----------

    @staticmethod
    def _probe_single_comfy(client: httpx.Client, url: str) -> dict[str, Any]:
        out: dict[str, Any] = {
            "url": url,
            "online": False,
            "vram_total_gb": 0.0,
            "vram_free_gb": 0.0,
            "unets": [],
            "clips": [],
            "vaes": [],
            "loras": [],
            "has_image_cond": False,
            "has_i2v": False,
            "has_ref2v": False,
        }
        if not url:
            return out
        try:
            rs = client.get(f"{url}/system_stats")
            if rs.status_code != 200:
                return out
            out["online"] = True
            stats = rs.json()
            devs = stats.get("devices") or []
            if devs:
                out["vram_total_gb"] = round(devs[0].get("vram_total", 0) / (1024**3), 2)
                out["vram_free_gb"] = round(devs[0].get("vram_free", 0) / (1024**3), 2)

            def _get_list(node_name: str, field_name: str) -> list[str]:
                r = client.get(f"{url}/object_info/{node_name}", timeout=5.0)
                if r.status_code != 200:
                    return []
                d = r.json().get(node_name, {}).get("input", {}).get("required", {}).get(field_name, [[]])
                return [str(x) for x in d[0]] if d and isinstance(d[0], list) else []

            def _has_node(node_name: str) -> bool:
                r = client.get(f"{url}/object_info/{node_name}", timeout=5.0)
                if r.status_code != 200:
                    return False
                data = r.json()
                return isinstance(data, dict) and node_name in data

            out["unets"] = _get_list("UNETLoader", "unet_name")
            out["clips"] = _get_list("CLIPLoader", "clip_name")
            out["vaes"] = _get_list("VAELoader", "vae_name")
            out["loras"] = _get_list("LoraLoaderModelOnly", "lora_name")
            out["has_image_cond"] = _has_node("MiniMaxH3ImageConditioning")
            out["has_i2v"] = _has_node("MiniMaxH3ImageToVideo")
            out["has_ref2v"] = _has_node("MiniMaxH3ReferenceToVideo")
        except Exception:
            pass
        return out

    def probe_engines(self, comfy_url_override: str = "", image_comfy_url_override: str = "") -> dict[str, Any]:
        comfy_url = (comfy_url_override or self._config.get("comfy_url") or self.default_comfy_url).rstrip("/")
        image_comfy_url = (
            image_comfy_url_override or self._config.get("image_comfy_url") or self.default_image_comfy_url
        ).rstrip("/")
        cloud_pub = self.minimax_cloud.get_public_status() if self.minimax_cloud else {}
        cloud_configured = bool(cloud_pub.get("configured"))
        info: dict[str, Any] = {
            "comfy_url": comfy_url,
            "comfy_online": False,
            "image_comfy_url": image_comfy_url,
            "image_comfy_online": False,
            "image_node_ready": False,
            "vram_total_gb": 0.0,
            "vram_free_gb": 0.0,
            "image_vram_total_gb": 0.0,
            "image_vram_free_gb": 0.0,
            "image_model": "",
            "image_clip_model": "",
            "fl2va_model": "",
            "ref2va_model": "",
            "clip_model": "",
            "image_vae": "",
            "video_vae": "",
            "audio_vae": "",
            "lora_4step": "",
            "lora_8step": "",
            "can_local_image": False,
            "can_local_fl2va": False,
            "can_local_ref2va": False,
            "cloud_configured": cloud_configured,
            "can_cloud_video": cloud_configured,
            "can_cloud_image": cloud_configured,
            "cloud_api_key_masked": str(cloud_pub.get("api_key_masked") or ""),
            "cloud_base_url": str(cloud_pub.get("base_url") or "https://api.minimaxi.com"),
            "cloud_video_model": str(self._config.get("cloud_video_model") or "MiniMax-H3-Highspeed"),
            "cloud_models": list(CLOUD_STORY_VIDEO_MODELS.values()),
            "presets": {k: v["label"] for k, v in H3_STORY_PRESETS.items()},
            "aspect_sizes": {k: list(v) for k, v in H3_IMAGE_ASPECT_SIZES.items()},
        }

        def _pick(pool: list[str], patterns: list[str]) -> str:
            for pat in patterns:
                for item in pool:
                    if pat.lower() in item.lower():
                        return item
            return ""

        with httpx.Client(timeout=4.0, trust_env=False) as client:
            vid_probe = self._probe_single_comfy(client, comfy_url)
            if image_comfy_url and image_comfy_url != comfy_url:
                img_probe = self._probe_single_comfy(client, image_comfy_url)
            else:
                img_probe = vid_probe

            # 若配置了独立生图端口但该端口未就绪，而视频端口恰好支持 MiniMaxH3ImageConditioning，则自动回退复用视频端口
            effective_img_probe = img_probe
            if not (img_probe["online"] and img_probe["has_image_cond"]) and (
                vid_probe["online"] and vid_probe["has_image_cond"]
            ):
                effective_img_probe = vid_probe
                info["image_comfy_url"] = comfy_url

            if vid_probe["online"]:
                info["comfy_online"] = True
                info["vram_total_gb"] = vid_probe["vram_total_gb"]
                info["vram_free_gb"] = vid_probe["vram_free_gb"]
                info["fl2va_model"] = _pick(vid_probe["unets"], ["minimax_h3_fl2va_pruned", "minimax_h3_fl2va"])
                info["ref2va_model"] = _pick(
                    vid_probe["unets"],
                    ["minimax_h3_fused_refdelta", "minimax_h3_ref2va_pruned", "minimax_h3_ref2va"],
                )
                info["clip_model"] = _pick(
                    vid_probe["clips"],
                    ["qwen3vl_32b_minimax_h3_nvfp4", "qwen3vl_32b_h3_ultra_uncensored", "qwen3vl_32b"],
                )
                info["video_vae"] = _pick(vid_probe["vaes"], ["minimax_h3_video_vae_fp16", "minimax_h3_video_vae"])
                info["audio_vae"] = _pick(vid_probe["vaes"], ["minimax_h3_audio_vae"])
                info["lora_4step"] = _pick(vid_probe["loras"], ["turbo_4步", "turbo_4", "4step"])
                info["lora_8step"] = _pick(vid_probe["loras"], ["turbo_8step", "8step", "turbo_8"])
                info["can_local_fl2va"] = bool(
                    vid_probe["has_i2v"]
                    and info["fl2va_model"]
                    and info["clip_model"]
                    and info["video_vae"]
                    and info["audio_vae"]
                )
                info["can_local_ref2va"] = bool(
                    vid_probe["has_ref2v"]
                    and info["ref2va_model"]
                    and info["clip_model"]
                    and info["video_vae"]
                    and info["audio_vae"]
                )

            if effective_img_probe["online"]:
                info["image_comfy_online"] = True
                info["image_node_ready"] = bool(effective_img_probe["has_image_cond"])
                info["image_vram_total_gb"] = effective_img_probe["vram_total_gb"]
                info["image_vram_free_gb"] = effective_img_probe["vram_free_gb"]
                if not info["vram_total_gb"]:
                    info["vram_total_gb"] = effective_img_probe["vram_total_gb"]
                    info["vram_free_gb"] = effective_img_probe["vram_free_gb"]
                info["image_model"] = _pick(
                    effective_img_probe["unets"],
                    ["minimax_h3_image_pruned_int8", "minimax_h3_image_pruned", "minimax_h3_image"],
                )
                info["image_clip_model"] = _pick(
                    effective_img_probe["clips"],
                    ["qwen3vl_32b_minimax_h3_nvfp4", "qwen3vl_32b_h3_ultra_uncensored", "qwen3vl_32b"],
                )
                if not info["clip_model"]:
                    info["clip_model"] = info["image_clip_model"]
                info["image_vae"] = _pick(effective_img_probe["vaes"], ["minimax_h3_image_vae"])
                info["can_local_image"] = bool(
                    effective_img_probe["has_image_cond"]
                    and info["image_model"]
                    and info["image_clip_model"]
                    and info["image_vae"]
                )
        return info

    def _resolve_asset_path(self, url_or_path: str) -> Path | None:
        s = (url_or_path or "").strip()
        if not s:
            return None
        if s.startswith("/assets/"):
            p = self.assets_dir / urllib.parse.unquote(s.removeprefix("/assets/"))
            return p if p.exists() else None
        p = Path(s)
        return p if p.exists() else None

    def _upload_image_to_comfy(self, client: httpx.Client, comfy_url: str, img_path: Path) -> str:
        raw = img_path.read_bytes()
        sha = hashlib.sha256(raw).hexdigest()[:16]
        cache_key = f"{comfy_url}|{sha}"
        if cache_key in self._upload_cache:
            return self._upload_cache[cache_key]
        ext = img_path.suffix.lower() or ".png"
        mime = "image/jpeg" if ext in (".jpg", ".jpeg") else ("image/webp" if ext == ".webp" else "image/png")
        upload_name = f"h3s_{sha}{ext}"
        r = client.post(
            f"{comfy_url}/upload/image",
            files={"image": (upload_name, raw, mime)},
            data={"overwrite": "true"},
        )
        r.raise_for_status()
        name = r.json()["name"]
        self._upload_cache[cache_key] = name
        return name

    def _run_comfy_graph(
        self,
        client: httpx.Client,
        comfy_url: str,
        graph: dict[str, Any],
        timeout_s: float = 420.0,
        progress_cb: Any = None,
        est_total_s: float = 75.0,
        task_label: str = "本地 MiniMax H3 正在渲染 480P·10秒有声剧情视频...",
        stage: str = "video_rendering",
    ) -> dict[str, Any]:
        rp = client.post(f"{comfy_url}/prompt", json={"prompt": graph})
        if rp.status_code != 200:
            raise RuntimeError(f"ComfyUI 任务提交失败 ({rp.status_code}): {rp.text[:400]}")
        pid = rp.json()["prompt_id"]
        t0 = time.time()
        while True:
            elapsed = time.time() - t0
            if elapsed > timeout_s:
                raise TimeoutError(f"本地 MiniMax H3 生成超时 ({int(timeout_s)}s)")
            if progress_cb:
                est_pct = int(min(88, 22 + (elapsed / max(6.0, est_total_s)) * 64))
                msg = f"{task_label} ({int(elapsed)}s)"
                try:
                    progress_cb(msg, stage=stage, progress=est_pct)
                except TypeError:
                    progress_cb(msg)
            hr = client.get(f"{comfy_url}/history/{pid}")
            hr.raise_for_status()
            hist = hr.json()
            if pid in hist:
                entry = hist[pid]
                st = entry.get("status", {})
                if st.get("status_str") == "error":
                    # 提取最直观的错误消息（如 CUDA OOM）
                    msgs = st.get("messages") or []
                    err_detail = ""
                    for m in msgs:
                        if isinstance(m, list) and len(m) >= 2 and m[0] == "execution_error":
                            em = m[1] if isinstance(m[1], dict) else {}
                            err_detail = f"{em.get('node_type', '')}: {em.get('exception_message', '')}"
                            break
                    if not err_detail:
                        err_detail = json.dumps(st, ensure_ascii=False)[:400]
                    raise RuntimeError(f"ComfyUI 执行报错: {err_detail.strip()}")
                if st.get("completed"):
                    outputs = entry.get("outputs", {})
                    for node_out in outputs.values():
                        if not isinstance(node_out, dict):
                            continue
                        for items in node_out.values():
                            if isinstance(items, list):
                                for item in items:
                                    if isinstance(item, dict) and "filename" in item:
                                        return item
                    raise RuntimeError("ComfyUI 已完成但未找到输出文件")
            time.sleep(0.8)

    def _download_comfy_output(
        self,
        client: httpx.Client,
        comfy_url: str,
        file_info: dict[str, Any],
        dest: Path,
    ) -> Path:
        params = urllib.parse.urlencode(
            {
                "filename": file_info["filename"],
                "subfolder": file_info.get("subfolder", ""),
                "type": file_info.get("type", "output"),
            }
        )
        dest.parent.mkdir(parents=True, exist_ok=True)
        with client.stream("GET", f"{comfy_url}/view?{params}") as resp:
            resp.raise_for_status()
            with dest.open("wb") as f:
                for chunk in resp.iter_bytes(65536):
                    f.write(chunk)
        return dest

    def _free_comfy_vram(self, client: httpx.Client, comfy_url: str) -> None:
        try:
            client.post(f"{comfy_url}/free", json={"unload_models": True, "free_memory": True}, timeout=10.0)
        except Exception:
            pass

    def _collect_reference_cards(
        self,
        story: dict[str, Any],
        node: dict[str, Any],
        use_prev_last_frame: bool = False,
    ) -> list[tuple[str, Path]]:
        """按顺序收集参考图：先激活角色卡，再当前环境卡，可选上一幕尾帧。返回 [(role_label, Path), ...]"""
        refs: list[tuple[str, Path]] = []
        cards = story.get("cards") or {}
        chars = cards.get("characters") or []
        envs = cards.get("environments") or []

        active_char_ids = node.get("active_char_ids") or []
        selected_chars = [c for c in chars if c.get("id") in active_char_ids] if active_char_ids else [
            c for c in chars if c.get("enabled", True)
        ]
        for c in selected_chars[:2]:
            p = self._resolve_asset_path(c.get("image_url", ""))
            if p:
                refs.append((f"Character '{c.get('name', 'character')}'", p))

        active_env_id = node.get("active_env_id") or ""
        selected_env = next((e for e in envs if e.get("id") == active_env_id), None)
        if not selected_env:
            selected_env = next((e for e in envs if e.get("enabled", True)), None)
        if selected_env:
            p = self._resolve_asset_path(selected_env.get("image_url", ""))
            if p:
                refs.append((f"Environment '{selected_env.get('name', 'scene')}'", p))

        if use_prev_last_frame and node.get("parent_id"):
            parent = (story.get("nodes") or {}).get(node["parent_id"])
            if parent:
                p = self._resolve_asset_path(parent.get("last_frame_url") or parent.get("image_url") or "")
                if p:
                    refs.append(("Previous Scene Visual Continuity", p))
        return refs

    @staticmethod
    def _format_minimax_error(resp_data: Any, status_code: int = 200, raw_text: str = "") -> str:
        """将 MiniMax 商用 API 返回的错误码转为易读中文提示。"""
        sc = None
        sm = ""
        if isinstance(resp_data, dict):
            br = resp_data.get("base_resp")
            if isinstance(br, dict):
                sc = br.get("status_code")
                sm = str(br.get("status_msg") or "").strip()
            if not sm:
                sm = str(resp_data.get("message") or resp_data.get("error") or "").strip()
        code_map = {
            1002: "请求过于频繁（限流），请稍后重试",
            1004: "MiniMax API Key 鉴权失败，请检查 Key 是否正确或已过期",
            1008: "MiniMax 商用账户余额不足，请先充值或切回本地 ComfyUI",
            1026: "提示词触发内容安全审核，请微调剧情描述后重试",
            2013: "请求参数不合法，请检查分辨率/时长/模型配置",
            2049: "MiniMax API Key 无效",
        }
        if sc in code_map:
            return f"{code_map[sc]} (code={sc}{f', {sm}' if sm else ''})"
        if sc not in (None, 0):
            return f"MiniMax 商用接口报错 (code={sc}): {sm or raw_text[:220]}"
        if status_code != 200:
            return f"MiniMax 商用接口 HTTP {status_code}: {sm or raw_text[:240]}"
        return sm or raw_text[:240] or "未知错误"

    def _generate_image_cloud_sync(
        self,
        prompt: str,
        ref_paths: list[tuple[str, Path]],
        dest_path: Path,
        progress_cb: Any = None,
    ) -> dict[str, Any]:
        """使用 MiniMax 商用生图接口 (POST /v1/image_generation, image-01) 生成 9:16 分镜图或卡面。"""
        if not self.minimax_cloud or not self.minimax_cloud.is_configured():
            raise RuntimeError("MiniMax 商用 API Key 未配置，请在「视频与引擎」中填写后重试。")
        key = self.minimax_cloud.get_api_key()
        base = self.minimax_cloud.get_base_url()

        # 清理本地 H3 专用的 <Picture n> 标记，避免生图模型误解
        clean_prompt = re.sub(r"Reference guide:.*?(?:\.|$)", "", (prompt or "").strip(), flags=re.IGNORECASE)
        clean_prompt = re.sub(r"<Picture\s*\d+>", "the subject", clean_prompt, flags=re.IGNORECASE).strip()
        if not clean_prompt:
            clean_prompt = "Vertical 9:16 cinematic film still, photorealistic lighting, shallow depth of field."
        clean_prompt = clean_prompt[:1450]

        t0 = time.time()
        if progress_cb:
            progress_cb("正在调用 MiniMax 商用生图接口 (image-01 · 9:16)...")

        headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
        payload: dict[str, Any] = {
            "model": "image-01",
            "prompt": clean_prompt,
            "aspect_ratio": "9:16",
            "response_format": "url",
            "n": 1,
            "prompt_optimizer": True,
        }

        # 若第一张参考图是角色卡，尝试附带 subject_reference 提升人物一致性
        char_ref = next((rp for lbl, rp in ref_paths if "character" in lbl.lower() and rp.exists()), None)
        if char_ref is not None:
            ext = char_ref.suffix.lower() or ".png"
            mime = "image/jpeg" if ext in (".jpg", ".jpeg") else ("image/webp" if ext == ".webp" else "image/png")
            b64 = base64.b64encode(char_ref.read_bytes()).decode("ascii")
            payload["subject_reference"] = [{"type": "character", "image_file": f"data:{mime};base64,{b64}"}]

        with httpx.Client(timeout=120.0) as client:
            r = client.post(f"{base}/v1/image_generation", headers=headers, json=payload)
            data = {}
            try:
                data = r.json()
            except Exception:
                data = {}
            br = data.get("base_resp") if isinstance(data, dict) else {}
            # 若账号/接口不支持 subject_reference，自动去掉参考图重试纯文本生图
            if (r.status_code != 200 or (isinstance(br, dict) and br.get("status_code") not in (0, None))) and "subject_reference" in payload:
                payload_retry = {k: v for k, v in payload.items() if k != "subject_reference"}
                r = client.post(f"{base}/v1/image_generation", headers=headers, json=payload_retry)
                try:
                    data = r.json()
                except Exception:
                    data = {}
                br = data.get("base_resp") if isinstance(data, dict) else {}

            if r.status_code != 200 or (isinstance(br, dict) and br.get("status_code") not in (0, None)):
                raise RuntimeError(self._format_minimax_error(data, r.status_code, r.text))

            d = data.get("data") or {}
            urls = d.get("image_urls") or []
            b64s = d.get("image_base64") or []
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            if urls and isinstance(urls[0], str) and urls[0].startswith("http"):
                with client.stream("GET", urls[0]) as dl:
                    dl.raise_for_status()
                    with dest_path.open("wb") as f:
                        for chunk in dl.iter_bytes(65536):
                            f.write(chunk)
            elif b64s and isinstance(b64s[0], str):
                raw_b64 = b64s[0].split(",", 1)[-1]
                dest_path.write_bytes(base64.b64decode(raw_b64))
            else:
                raise RuntimeError(f"MiniMax 商用生图未返回图片数据: {r.text[:240]}")

        return {
            "path": dest_path,
            "engine": "minimax_cloud",
            "model": "image-01",
            "width": 720,
            "height": 1280,
            "ref_count": 1 if "subject_reference" in payload else 0,
            "elapsed_s": round(time.time() - t0, 1),
        }

    def generate_image_sync(
        self,
        prompt: str,
        ref_paths: list[tuple[str, Path]],
        dest_path: Path,
        quality: str = "fast",
        engine_pref: str = "auto",  # auto | minimax_cloud | comfy_local
        comfy_url_override: str = "",
        image_comfy_url_override: str = "",
        seed: int | None = None,
        width_override: int | None = None,
        height_override: int | None = None,
        steps_override: int | None = None,
        aspect_ratio: str = "",
        progress_cb: Any = None,
    ) -> dict[str, Any]:
        """生成图片（支持本地 4090 ComfyUI MiniMax H3 Image [8189] 与 MiniMax 商用 image-01 自动/手动切换）。"""
        pref = (engine_pref or self._config.get("default_engine") or "auto").strip().lower()
        has_cloud = bool(self.minimax_cloud and self.minimax_cloud.is_configured())

        if pref == "minimax_cloud":
            return self._generate_image_cloud_sync(
                prompt=prompt,
                ref_paths=ref_paths,
                dest_path=dest_path,
                progress_cb=progress_cb,
            )

        preset = H3_STORY_PRESETS.get(quality) or H3_STORY_PRESETS["fast"]
        eng = self.probe_engines(comfy_url_override, image_comfy_url_override)
        image_comfy_url = eng["image_comfy_url"]
        video_comfy_url = eng["comfy_url"]
        if not eng["image_comfy_online"] or not eng["can_local_image"]:
            if pref != "comfy_local" and has_cloud:
                return self._generate_image_cloud_sync(
                    prompt=prompt,
                    ref_paths=ref_paths,
                    dest_path=dest_path,
                    progress_cb=progress_cb,
                )
            if not eng["image_comfy_online"]:
                raise RuntimeError(
                    f"本地 MiniMax H3 Image 服务未在线 ({image_comfy_url})，请确认 4090 8189 端口服务已启动，或切换为商用 MiniMax 接口。"
                )
            if not eng["image_node_ready"]:
                raise RuntimeError(
                    f"ComfyUI ({image_comfy_url}) 缺少 MiniMaxH3ImageConditioning 节点，请将生图地址指向 4090 的 H3 Image 实例 (http://127.0.0.1:8189)。"
                )
            raise RuntimeError(
                f"ComfyUI ({image_comfy_url}) 缺少本地 MiniMax H3 生图模型（minimax_h3_image / image_vae / qwen3vl），可切换为「商用 MiniMax」生成。"
            )

        if aspect_ratio and aspect_ratio in H3_IMAGE_ASPECT_SIZES:
            w, h = H3_IMAGE_ASPECT_SIZES[aspect_ratio]
        else:
            w, h = int(preset["img_width"]), int(preset["img_height"])
        if width_override and int(width_override) >= 256:
            w = max(256, min(2048, (int(width_override) // 32) * 32))
        if height_override and int(height_override) >= 256:
            h = max(256, min(2048, (int(height_override) // 32) * 32))
        steps = int(steps_override) if (steps_override and int(steps_override) > 0) else int(preset["img_steps"])
        steps = max(2, min(24, steps))
        use_seed = int(seed) if seed is not None else random.randint(1, 2**31 - 1)

        # 如果调用方未写 <Picture n> 且传了参考图，自动在 prompt 前加上清晰的图序说明
        final_prompt = (prompt or "").strip()
        if ref_paths and "<Picture 1>" not in final_prompt:
            mapping = ", ".join(f"<Picture {i}> is {label}" for i, (label, _) in enumerate(ref_paths[:5], 1))
            final_prompt = f"Reference guide: {mapping}. {final_prompt}"

        t0 = time.time()
        with self._comfy_gpu_lock:
            with httpx.Client(timeout=420.0, trust_env=False) as client:
                # 显存协同：执行 8189 生图前，先释放 8188 视频端可能缓存的显存，避免双 ComfyUI 抢卡 OOM
                if eng.get("comfy_online") and video_comfy_url and video_comfy_url != image_comfy_url:
                    self._free_comfy_vram(client, video_comfy_url)

                if progress_cb:
                    msg_up = "正在上传参考图到 4090 MiniMax H3 Image..." if ref_paths else "正在提交 4090 MiniMax H3 Image 生图任务..."
                    try:
                        progress_cb(msg_up, stage="imaging", progress=18)
                    except TypeError:
                        progress_cb(msg_up)

                clip_name = eng.get("image_clip_model") or eng.get("clip_model")
                graph: dict[str, Any] = {
                    "1": {
                        "class_type": "UNETLoader",
                        "inputs": {"unet_name": eng["image_model"], "weight_dtype": "default"},
                    },
                    "2": {
                        "class_type": "CLIPLoader",
                        "inputs": {"clip_name": clip_name, "type": "minimax", "device": "default"},
                    },
                    "3": {
                        "class_type": "VAELoader",
                        "inputs": {"vae_name": eng["image_vae"]},
                    },
                }

                cond_inputs: dict[str, Any] = {
                    "clip": ["2", 0],
                    "vae": ["3", 0],
                    "prompt": final_prompt,
                    "width": w,
                    "height": h,
                }
                for idx, (_label, rp) in enumerate(ref_paths[:5], 1):
                    up_name = self._upload_image_to_comfy(client, image_comfy_url, rp)
                    lid = str(20 + idx)
                    graph[lid] = {"class_type": "LoadImage", "inputs": {"image": up_name}}
                    cond_inputs[f"images.image_{idx}"] = [lid, 0]

                graph["4"] = {"class_type": "MiniMaxH3ImageConditioning", "inputs": cond_inputs}
                graph["5"] = {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["4", 0]}}
                graph["6"] = {
                    "class_type": "KSampler",
                    "inputs": {
                        "model": ["1", 0],
                        "positive": ["4", 0],
                        "negative": ["5", 0],
                        "latent_image": ["4", 1],
                        "seed": use_seed,
                        "steps": steps,
                        "cfg": 1.0,
                        "sampler_name": "euler",
                        "scheduler": "simple",
                        "denoise": 1.0,
                    },
                }
                graph["7"] = {"class_type": "VAEDecode", "inputs": {"samples": ["6", 0], "vae": ["3", 0]}}
                graph["8"] = {
                    "class_type": "SaveImage",
                    "inputs": {"images": ["7", 0], "filename_prefix": f"h3image/{dest_path.stem}"},
                }

                file_info = self._run_comfy_graph(
                    client,
                    image_comfy_url,
                    graph,
                    timeout_s=420.0,
                    progress_cb=progress_cb,
                    est_total_s=max(10.0, steps * 2.2),
                    task_label=f"本地 4090 MiniMax H3 Image 正在渲染 {w}×{h} 画面...",
                    stage="imaging",
                )
                self._download_comfy_output(client, image_comfy_url, file_info, dest_path)
                if self._config.get("free_vram_after", True):
                    self._free_comfy_vram(client, image_comfy_url)

        return {
            "path": dest_path,
            "engine": "comfy_local",
            "comfy_url": image_comfy_url,
            "model": eng["image_model"],
            "width": w,
            "height": h,
            "steps": steps,
            "seed": use_seed,
            "ref_count": min(5, len(ref_paths)),
            "elapsed_s": round(time.time() - t0, 1),
        }

    def generate_video_sync(
        self,
        prompt: str,
        first_frame_path: Path | None,
        ref_paths: list[tuple[str, Path]],
        dest_path: Path,
        quality: str = "fast",
        video_mode: str = "fl2va",  # fl2va | ref2va
        engine_pref: str = "auto",  # auto | minimax_cloud | comfy_local
        cloud_model_override: str = "",
        comfy_url_override: str = "",
        seed: int | None = None,
        duration_override: int | None = None,
        resolution_override: str = "",
        progress_cb: Any = None,
    ) -> dict[str, Any]:
        """生成 9:16 竖屏 MiniMax H3 有声剧情视频（默认 480P · 10秒，支持本地 ComfyUI 与商用 MiniMax API 一键切换）。"""
        preset = dict(H3_STORY_PRESETS.get(quality) or H3_STORY_PRESETS["fast"])
        cfg = self.get_config()
        target_dur = int(min(15, max(4, int(duration_override or cfg.get("video_duration") or preset.get("cloud_duration", 10)))))
        target_res = (resolution_override or str(cfg.get("video_resolution") or preset.get("cloud_resolution", "480P"))).strip().upper()
        if target_res not in ("480P", "768P"):
            target_res = "480P"

        preset["cloud_duration"] = target_dur
        preset["cloud_resolution"] = target_res
        if target_res == "480P":
            preset["vid_width"] = 480
            preset["vid_height"] = 864
        else:
            preset["vid_width"] = 544
            preset["vid_height"] = 960
        preset["vid_frames"] = max(22, int(round((target_dur * 24.0 - 5) / 17.0)) * 17 + 5)

        has_cloud = bool(self.minimax_cloud and self.minimax_cloud.is_configured())
        pref = (engine_pref or cfg.get("default_engine") or "auto").strip().lower()
        want_cloud = pref == "minimax_cloud"
        want_local = pref == "comfy_local"
        cloud_model = (cloud_model_override or str(cfg.get("cloud_video_model") or "MiniMax-H3-Highspeed")).strip()
        if cloud_model not in CLOUD_STORY_VIDEO_MODELS:
            cloud_model = "MiniMax-H3-Highspeed"

        if want_cloud:
            if not has_cloud:
                raise RuntimeError("MiniMax 商用 API Key 未配置，请在「视频与引擎」中填写后重试或切回本地 ComfyUI。")
            return self._generate_video_cloud_sync(
                prompt=prompt,
                first_frame_path=first_frame_path,
                ref_paths=ref_paths,
                dest_path=dest_path,
                preset=preset,
                cloud_model=cloud_model,
                video_mode=video_mode,
                progress_cb=progress_cb,
            )

        eng = self.probe_engines(comfy_url_override)
        comfy_url = eng["comfy_url"]
        can_local = eng["comfy_online"] and (
            (video_mode == "ref2va" and eng["can_local_ref2va"]) or eng["can_local_fl2va"]
        )

        # 自动模式策略：优先使用本地 ComfyUI MiniMax H3（零 API 消耗、稳定出 480P·10秒原生有声视频）；
        # 若本地 ComfyUI 未在线或缺少视频模型，再自动回退至商用 MiniMax 云端 H3。
        if not want_cloud and can_local:
            return self._generate_video_comfy_sync(
                eng=eng,
                prompt=prompt,
                first_frame_path=first_frame_path,
                ref_paths=ref_paths,
                dest_path=dest_path,
                preset=preset,
                video_mode=video_mode,
                seed=seed,
                progress_cb=progress_cb,
            )

        if want_local:
            if not eng["comfy_online"]:
                raise RuntimeError(f"本地 ComfyUI 未在线 ({comfy_url})，请启动本地 ComfyUI 8188 端口或切换为商用 MiniMax 接口。")
            raise RuntimeError(f"ComfyUI ({comfy_url}) 缺少本地 MiniMax H3 视频模型（fl2va / ref2va / vae）。")

        if has_cloud:
            return self._generate_video_cloud_sync(
                prompt=prompt,
                first_frame_path=first_frame_path,
                ref_paths=ref_paths,
                dest_path=dest_path,
                preset=preset,
                cloud_model=cloud_model,
                video_mode=video_mode,
                progress_cb=progress_cb,
            )

        raise RuntimeError(
            f"本地 ComfyUI ({comfy_url}) 未连接，且 MiniMax 商用 API 未配置。请配置 MiniMax API 或启动本地 ComfyUI。"
        )

    def _generate_video_comfy_sync(
        self,
        eng: dict[str, Any],
        prompt: str,
        first_frame_path: Path | None,
        ref_paths: list[tuple[str, Path]],
        dest_path: Path,
        preset: dict[str, Any],
        video_mode: str,
        seed: int | None,
        progress_cb: Any = None,
    ) -> dict[str, Any]:
        comfy_url = eng["comfy_url"]
        w, h = int(preset["vid_width"]), int(preset["vid_height"])
        frames = int(preset["vid_frames"])
        use_seed = int(seed) if seed is not None else random.randint(1, 2**31 - 1)

        use_ref2va = (video_mode == "ref2va") and eng["can_local_ref2va"] and bool(ref_paths)
        t0 = time.time()

        with self._comfy_gpu_lock:
            with httpx.Client(timeout=600.0, trust_env=False) as client:
                # 显存协同：执行 8188 视频渲染前，先释放 8189 生图端可能占用的显存，避免 OOM
                img_comfy_url = str(eng.get("image_comfy_url") or "")
                if eng.get("image_comfy_online") and img_comfy_url and img_comfy_url != comfy_url:
                    self._free_comfy_vram(client, img_comfy_url)

                graph: dict[str, Any] = {
                    "3": {
                        "class_type": "CLIPLoader",
                        "inputs": {"clip_name": eng["clip_model"], "type": "minimax", "device": "default"},
                    },
                    "4": {"class_type": "VAELoader", "inputs": {"vae_name": eng["video_vae"]}},
                    "5": {"class_type": "VAELoader", "inputs": {"vae_name": eng["audio_vae"]}},
                }

                if use_ref2va:
                    unet_name = eng["ref2va_model"]
                    graph["1"] = {
                        "class_type": "UNETLoader",
                        "inputs": {"unet_name": unet_name, "weight_dtype": "default"},
                    }
                    # fused_refdelta_r1024_turbo8 已内置 8 步加速，不额外叠 LoRA
                    is_fused_turbo = "turbo8" in unet_name.lower() or "fused" in unet_name.lower()
                    steps = 8 if is_fused_turbo else max(8, int(preset["vid_steps"]))
                    model_ref = ["1", 0]

                    final_prompt = (prompt or "").strip()
                    if "<Picture 1>" not in final_prompt:
                        mapping = ", ".join(f"<Picture {i}> is {lbl}" for i, (lbl, _) in enumerate(ref_paths[:3], 1))
                        final_prompt = f"Reference guide: {mapping}. Vertical 9:16 live-action shot. {final_prompt}"

                    ref_inputs: dict[str, Any] = {
                        "clip": ["3", 0],
                        "vae": ["4", 0],
                        "audio_vae": ["5", 0],
                        "prompt": final_prompt,
                        "width": w,
                        "height": h,
                        "length": frames,
                        "ref_image_size": "match",
                    }
                    for idx, (_lbl, rp) in enumerate(ref_paths[:3], 1):
                        up = self._upload_image_to_comfy(client, comfy_url, rp)
                        lid = str(20 + idx)
                        graph[lid] = {"class_type": "LoadImage", "inputs": {"image": up}}
                        ref_inputs[f"ref_images.ref_image_{idx}"] = [lid, 0]
                    graph["7"] = {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": ref_inputs}
                    used_mode = "ref2va"
                else:
                    unet_name = eng["fl2va_model"]
                    graph["1"] = {
                        "class_type": "UNETLoader",
                        "inputs": {"unet_name": unet_name, "weight_dtype": "default"},
                    }
                    prefer_steps = int(preset.get("prefer_lora_steps", 4))
                    chosen_lora = eng["lora_4step"] if prefer_steps <= 4 else (eng["lora_8step"] or eng["lora_4step"])
                    if not chosen_lora:
                        chosen_lora = eng["lora_4step"] or eng["lora_8step"]
                    if chosen_lora:
                        graph["2"] = {
                            "class_type": "LoraLoaderModelOnly",
                            "inputs": {"model": ["1", 0], "lora_name": chosen_lora, "strength_model": 1.0},
                        }
                        model_ref = ["2", 0]
                        steps = 4 if chosen_lora == eng["lora_4step"] else 8
                    else:
                        model_ref = ["1", 0]
                        steps = 12

                    i2v_inputs: dict[str, Any] = {
                        "clip": ["3", 0],
                        "vae": ["4", 0],
                        "prompt": (prompt or "").strip(),
                        "width": w,
                        "height": h,
                        "length": frames,
                    }
                    anchor_p = first_frame_path or (ref_paths[0][1] if ref_paths else None)
                    if anchor_p and anchor_p.exists():
                        up = self._upload_image_to_comfy(client, comfy_url, anchor_p)
                        graph["6"] = {"class_type": "LoadImage", "inputs": {"image": up}}
                        i2v_inputs["first_frame"] = ["6", 0]
                    graph["7"] = {"class_type": "MiniMaxH3ImageToVideo", "inputs": i2v_inputs}
                    used_mode = "fl2va"

                graph["8"] = {"class_type": "RandomNoise", "inputs": {"noise_seed": use_seed}}
                graph["9"] = {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "res_multistep"}}
                graph["10"] = {
                    "class_type": "BasicScheduler",
                    "inputs": {"model": model_ref, "scheduler": "simple", "steps": steps, "denoise": 1.0},
                }
                graph["11"] = {"class_type": "BasicGuider", "inputs": {"model": model_ref, "conditioning": ["7", 0]}}
                graph["12"] = {
                    "class_type": "SamplerCustomAdvanced",
                    "inputs": {
                        "noise": ["8", 0],
                        "guider": ["11", 0],
                        "sampler": ["9", 0],
                        "sigmas": ["10", 0],
                        "latent_image": ["7", 1],
                    },
                }
                graph["13"] = {"class_type": "VAEDecode", "inputs": {"samples": ["12", 0], "vae": ["4", 0]}}
                graph["14"] = {"class_type": "VAEDecodeAudio", "inputs": {"samples": ["12", 0], "vae": ["5", 0]}}
                graph["15"] = {
                    "class_type": "CreateVideo",
                    "inputs": {"images": ["13", 0], "audio": ["14", 0], "fps": 24.0, "bit_depth": 8},
                }
                graph["16"] = {
                    "class_type": "SaveVideo",
                    "inputs": {
                        "video": ["15", 0],
                        "filename_prefix": f"video/h3story_{dest_path.stem}",
                        "format": "mp4",
                        "codec": "h264",
                    },
                }

                file_info = self._run_comfy_graph(
                    client,
                    comfy_url,
                    graph,
                    timeout_s=600.0,
                    progress_cb=progress_cb,
                    est_total_s=max(45.0, (frames / 24.0) * (steps * 6.0)),
                )
                if progress_cb:
                    try:
                        progress_cb("视频渲染完成，正在下载并提取衔接尾帧...", stage="downloading", progress=93)
                    except TypeError:
                        progress_cb("视频渲染完成，正在下载...")
                self._download_comfy_output(client, comfy_url, file_info, dest_path)
                if self._config.get("free_vram_after", True):
                    self._free_comfy_vram(client, comfy_url)

        last_frame_path = dest_path.with_name(f"{dest_path.stem}_last.png")
        has_last = _extract_last_frame(dest_path, last_frame_path)
        probed = _probe_video_info(dest_path)

        return {
            "path": dest_path,
            "last_frame_path": last_frame_path if has_last else None,
            "engine": "comfy_local",
            "video_mode": used_mode,
            "model": unet_name,
            "resolution": preset.get("cloud_resolution", "480P"),
            "duration": probed.get("duration") or round(frames / 24.0, 1),
            "width": probed.get("width") or w,
            "height": probed.get("height") or h,
            "frames": frames,
            "steps": steps,
            "seed": use_seed,
            "elapsed_s": round(time.time() - t0, 1),
        }

    def _generate_video_cloud_sync(
        self,
        prompt: str,
        first_frame_path: Path | None,
        ref_paths: list[tuple[str, Path]],
        dest_path: Path,
        preset: dict[str, Any],
        cloud_model: str = "MiniMax-H3-Highspeed",
        video_mode: str = "fl2va",
        progress_cb: Any = None,
    ) -> dict[str, Any]:
        """MiniMax 商用云端接口（MiniMax-H3-Highspeed / H3-Lite / H3）9:16 有声剧情视频生成（带实时进度与末帧提取）。"""
        key = self.minimax_cloud.get_api_key()
        base = self.minimax_cloud.get_base_url()
        if not key:
            raise RuntimeError("MiniMax 商用 API Key 未配置")

        chosen_model = (cloud_model or str(self._config.get("cloud_video_model") or "MiniMax-H3-Highspeed")).strip()
        if chosen_model not in CLOUD_STORY_VIDEO_MODELS:
            chosen_model = "MiniMax-H3-Highspeed"
        target_res = str(preset.get("cloud_resolution", "480P")).upper()
        target_dur = int(min(15, max(4, int(preset.get("cloud_duration", 10)))))
        t0 = time.time()

        def _notify(msg: str, stage: str = "video_rendering", pct: int | None = None) -> None:
            if not progress_cb:
                return
            try:
                progress_cb(msg, stage=stage, progress=pct)
            except TypeError:
                progress_cb(msg)

        def _upload_path(client: httpx.Client, p: Path) -> str:
            ext = p.suffix.lower() or ".png"
            mime = "image/jpeg" if ext in (".jpg", ".jpeg") else ("image/webp" if ext == ".webp" else "image/png")
            return self.minimax_cloud._upload_video_input(client, base, key, p.name, p.read_bytes(), mime)

        with httpx.Client(timeout=240.0) as client:
            used_cloud_mode = "cloud_first_frame"
            content: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
            anchor_p = first_frame_path or (ref_paths[0][1] if ref_paths else None)

            if video_mode == "ref2va" and ref_paths:
                _notify("正在上传角色卡/环境卡到商用 MiniMax 接口...", stage="video_submitting", pct=18)
                for _lbl, rp in ref_paths[:3]:
                    if rp.exists():
                        fid = _upload_path(client, rp)
                        content.append({"type": "image_url", "image_url": {"url": f"mm_file://{fid}"}, "role": "reference_image"})
                used_cloud_mode = "cloud_ref2va"
            elif anchor_p and anchor_p.exists():
                _notify("正在上传上一幕衔接帧到商用 MiniMax 接口...", stage="video_submitting", pct=18)
                fid = _upload_path(client, anchor_p)
                content.append({"type": "image_url", "image_url": {"url": f"mm_file://{fid}"}, "role": "first_frame"})

            payload = {
                "model": chosen_model,
                "resolution": target_res,
                "duration": target_dur,
                "ratio": "9:16",
                "generate_audio": True,
                "content": content,
            }
            _notify(f"已提交商用 {chosen_model} ({target_res} · {target_dur}秒) 任务...", stage="video_submitting", pct=26)
            r = client.post(
                f"{base}/v2/video_generation",
                headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                json=payload,
            )
            resp_json: dict[str, Any] = {}
            try:
                resp_json = r.json()
            except Exception:
                resp_json = {}
            br = resp_json.get("base_resp") if isinstance(resp_json, dict) else {}

            # 若 ref2va 多参考图不被当前模型接受，自动回退为单张 first_frame 提交
            if (
                used_cloud_mode == "cloud_ref2va"
                and anchor_p
                and anchor_p.exists()
                and (r.status_code != 200 or (isinstance(br, dict) and br.get("status_code") not in (0, None)))
            ):
                fid = _upload_path(client, anchor_p)
                payload["content"] = [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": f"mm_file://{fid}"}, "role": "first_frame"},
                ]
                used_cloud_mode = "cloud_first_frame"
                r = client.post(
                    f"{base}/v2/video_generation",
                    headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                    json=payload,
                )
                try:
                    resp_json = r.json()
                except Exception:
                    resp_json = {}
                br = resp_json.get("base_resp") if isinstance(resp_json, dict) else {}

            if r.status_code != 200 or (isinstance(br, dict) and br.get("status_code") not in (0, None)):
                raise RuntimeError(self._format_minimax_error(resp_json, r.status_code, r.text))
            task_id = str(resp_json.get("task_id") or resp_json.get("id") or "")
            if not task_id:
                raise RuntimeError(f"MiniMax 商用接口未返回 task_id: {self._format_minimax_error(resp_json, r.status_code, r.text)}")

            # 带实时进度回调的轮询（每 2 秒更新一次进度与耗时）
            headers = {"Authorization": f"Bearer {key}"}
            video_url = ""
            poll_t0 = time.time()
            timeout_s = 260.0
            while True:
                elapsed_poll = time.time() - poll_t0
                if elapsed_poll > timeout_s:
                    raise TimeoutError(f"MiniMax 商用视频生成超时 ({int(timeout_s)}s)")
                # 按典型 480P 10s 生成耗时（~35-55s）做平滑进度估计，封顶 88% 等下载完成到 100%
                est_pct = int(min(88, 28 + (elapsed_poll / 50.0) * 58))
                _notify(
                    f"商用 {chosen_model} 正在渲染 {target_res} · {target_dur}秒有声剧情视频... ({int(time.time() - t0)}s)",
                    stage="video_rendering",
                    pct=est_pct,
                )
                time.sleep(2.0)
                rq = client.get(
                    f"{base}/v2/query/video_generation",
                    headers=headers,
                    params={"task_id": task_id, "limit": 20},
                )
                if rq.status_code == 200:
                    data = rq.json()
                    items = data.get("items") or []
                    matched = next((it for it in items if str(it.get("id")) == str(task_id)), None)
                    if matched:
                        st = str(matched.get("status") or "").lower()
                        if st in ("succeeded", "success", "completed"):
                            video_url = (matched.get("content") or {}).get("url") or matched.get("video_url") or ""
                            if not video_url:
                                raise RuntimeError(f"MiniMax 商用任务成功但未返回视频 URL: {json.dumps(matched, ensure_ascii=False)[:300]}")
                            break
                        if st in ("failed", "fail", "error", "canceled"):
                            err_msg = matched.get("error") or matched.get("message") or matched
                            raise RuntimeError(f"MiniMax 商用生成失败: {err_msg}")
                        continue

                # 兜底查 v1
                r1 = client.get(f"{base}/v1/query/video_generation", headers=headers, params={"task_id": task_id})
                if r1.status_code == 200:
                    d1 = r1.json()
                    st1 = str(d1.get("status") or "").lower()
                    if st1 in ("success", "succeeded"):
                        file_id = str(d1.get("file_id") or "")
                        if file_id:
                            rf = client.get(f"{base}/v1/files/retrieve", headers=headers, params={"file_id": file_id})
                            rf.raise_for_status()
                            dl_url = (rf.json().get("file") or {}).get("download_url") or ""
                            if dl_url:
                                video_url = dl_url
                                break
                    elif st1 in ("fail", "failed"):
                        raise RuntimeError(f"MiniMax 商用生成失败: {d1}")

            _notify("商用视频渲染完成，正在下载并准备切入下一幕...", stage="downloading", pct=92)
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            with client.stream("GET", video_url) as dl:
                dl.raise_for_status()
                with dest_path.open("wb") as f:
                    for chunk in dl.iter_bytes(65536):
                        f.write(chunk)

        last_frame_path = dest_path.with_name(f"{dest_path.stem}_last.png")
        has_last = _extract_last_frame(dest_path, last_frame_path)
        probed = _probe_video_info(dest_path)
        def_w, def_h = (480, 864) if target_res == "480P" else (768, 1366)

        return {
            "path": dest_path,
            "last_frame_path": last_frame_path if has_last else None,
            "engine": "minimax_cloud",
            "video_mode": used_cloud_mode,
            "model": chosen_model,
            "resolution": target_res,
            "duration": probed.get("duration") or target_dur,
            "width": probed.get("width") or def_w,
            "height": probed.get("height") or def_h,
            "elapsed_s": round(time.time() - t0, 1),
        }

    # ---------- 异步任务管理 ----------

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            j = self._jobs.get(job_id)
            return dict(j) if j else None

    def _create_job(self, kind: str, story_id: str, node_id: str = "", card_id: str = "") -> str:
        jid = _safe_id(f"job_{kind}")
        with self._lock:
            self._jobs[jid] = {
                "id": jid,
                "kind": kind,
                "story_id": story_id,
                "node_id": node_id,
                "card_id": card_id,
                "status": "running",
                "stage": "queued",
                "progress": 10,
                "message": "任务已进入队列...",
                "result": None,
                "error": "",
                "started_at": time.time(),
                "elapsed_s": 0.0,
            }
            # 清理过旧任务
            if len(self._jobs) > 60:
                oldest = sorted(self._jobs.values(), key=lambda x: x["started_at"])[:-40]
                for o in oldest:
                    self._jobs.pop(o["id"], None)
        return jid

    def _update_job(self, job_id: str, **kwargs: Any) -> None:
        with self._lock:
            j = self._jobs.get(job_id)
            if not j:
                return
            for k, v in kwargs.items():
                if v is not None:
                    j[k] = v
            j["elapsed_s"] = round(time.time() - j["started_at"], 1)

    def start_node_image_job(
        self,
        story_id: str,
        node_id: str,
        quality: str = "fast",
        engine_pref: str = "auto",
        prompt_override: str = "",
        comfy_url_override: str = "",
        image_comfy_url_override: str = "",
        use_prev_last_frame: bool = False,
    ) -> dict[str, Any]:
        story = self.get_story(story_id)
        node = (story.get("nodes") or {}).get(node_id)
        if not node:
            raise KeyError(f"节点不存在: {node_id}")
        jid = self._create_job("image", story_id, node_id=node_id)

        def _cb(msg: str, stage: str | None = None, progress: int | None = None) -> None:
            self._update_job(jid, message=msg, stage=stage or "imaging", progress=progress)

        def _worker() -> None:
            try:
                cur_story = self.get_story(story_id)
                cur_node = cur_story["nodes"][node_id]
                prompt = (prompt_override or cur_node.get("image_prompt") or cur_node.get("scene_summary") or "").strip()
                refs = self._collect_reference_cards(cur_story, cur_node, use_prev_last_frame=use_prev_last_frame)
                fname = f"scene_{story_id[:12]}_{node_id}_{int(time.time())}.png"
                dest = self.media_dir / fname
                meta = self.generate_image_sync(
                    prompt=prompt,
                    ref_paths=refs,
                    dest_path=dest,
                    quality=quality,
                    engine_pref=engine_pref,
                    comfy_url_override=comfy_url_override,
                    image_comfy_url_override=image_comfy_url_override,
                    progress_cb=_cb,
                )
                url = f"/assets/h3story/media/{fname}"
                cur_story = self.get_story(story_id)
                cur_story["nodes"][node_id]["image_url"] = url
                cur_story["nodes"][node_id]["image_meta"] = {k: v for k, v in meta.items() if k != "path"}
                if prompt_override:
                    cur_story["nodes"][node_id]["image_prompt"] = prompt_override
                self.save_story(cur_story)
                eng_tag = "商用 MiniMax" if meta.get("engine") == "minimax_cloud" else "本地 4090 H3 Image"
                self._update_job(
                    jid,
                    status="done",
                    stage="done",
                    progress=100,
                    message=f"9:16 分镜图生成完成 [{eng_tag}] ({meta['elapsed_s']}s)",
                    result={"image_url": url, "meta": cur_story["nodes"][node_id]["image_meta"], "node_id": node_id},
                )
            except Exception as exc:
                self._update_job(jid, status="error", stage="error", message=str(exc), error=str(exc))

        threading.Thread(target=_worker, daemon=True).start()
        return self.get_job(jid) or {"id": jid, "status": "running"}

    def start_node_video_job(
        self,
        story_id: str,
        node_id: str,
        quality: str = "fast",
        video_mode: str = "fl2va",
        engine_pref: str = "auto",
        cloud_model_override: str = "",
        prompt_override: str = "",
        comfy_url_override: str = "",
        use_prev_last_frame: bool = True,
        duration_override: int | None = None,
        resolution_override: str = "",
    ) -> dict[str, Any]:
        story = self.get_story(story_id)
        node = (story.get("nodes") or {}).get(node_id)
        if not node:
            raise KeyError(f"节点不存在: {node_id}")
        jid = self._create_job("video", story_id, node_id=node_id)

        def _cb(msg: str, stage: str | None = None, progress: int | None = None) -> None:
            self._update_job(jid, message=msg, stage=stage or "video_rendering", progress=progress)

        def _worker() -> None:
            try:
                cur_story = self.get_story(story_id)
                cur_node = cur_story["nodes"][node_id]
                prompt = (prompt_override or cur_node.get("video_prompt") or cur_node.get("scene_summary") or "").strip()
                refs = self._collect_reference_cards(cur_story, cur_node, use_prev_last_frame=use_prev_last_frame)

                # 首帧选择顺序：
                # 1) 若本幕已生成专属分镜图，优先用本幕分镜图；
                # 2) 否则优先用上一幕视频的末帧（last_frame_url）或上一幕分镜图，实现连续剧情无缝衔接；
                # 3) 再兜底使用首张角色/环境卡。
                first_frame = self._resolve_asset_path(cur_node.get("image_url", ""))
                if not first_frame and cur_node.get("parent_id"):
                    parent = (cur_story.get("nodes") or {}).get(cur_node["parent_id"])
                    if parent:
                        first_frame = self._resolve_asset_path(parent.get("last_frame_url") or parent.get("image_url") or "")
                        if not first_frame and parent.get("video_url"):
                            # 若父节点有视频但尚未提取末帧，现场补提一次
                            pvid = self._resolve_asset_path(parent.get("video_url", ""))
                            if pvid and pvid.exists():
                                lf_fallback = pvid.with_name(f"{pvid.stem}_last.png")
                                if _extract_last_frame(pvid, lf_fallback):
                                    first_frame = lf_fallback
                                    cur_story["nodes"][cur_node["parent_id"]]["last_frame_url"] = f"/assets/h3story/media/{lf_fallback.name}"
                                    self.save_story(cur_story)
                if not first_frame and refs:
                    first_frame = refs[0][1]

                fname = f"vid_{story_id[:12]}_{node_id}_{int(time.time())}.mp4"
                dest = self.media_dir / fname
                meta = self.generate_video_sync(
                    prompt=prompt,
                    first_frame_path=first_frame,
                    ref_paths=refs,
                    dest_path=dest,
                    quality=quality,
                    video_mode=video_mode,
                    engine_pref=engine_pref,
                    cloud_model_override=cloud_model_override,
                    comfy_url_override=comfy_url_override,
                    duration_override=duration_override,
                    resolution_override=resolution_override,
                    progress_cb=_cb,
                )
                vid_url = f"/assets/h3story/media/{fname}"
                lf_path = meta.get("last_frame_path")
                lf_url = f"/assets/h3story/media/{lf_path.name}" if isinstance(lf_path, Path) and lf_path.exists() else ""

                cur_story = self.get_story(story_id)
                cur_story["nodes"][node_id]["video_url"] = vid_url
                if lf_url:
                    cur_story["nodes"][node_id]["last_frame_url"] = lf_url
                clean_meta = {k: v for k, v in meta.items() if k not in ("path", "last_frame_path")}
                cur_story["nodes"][node_id]["video_meta"] = clean_meta
                if prompt_override:
                    cur_story["nodes"][node_id]["video_prompt"] = prompt_override
                self.save_story(cur_story)
                res_tag = clean_meta.get("resolution", "480P")
                dur_tag = clean_meta.get("duration", 10)
                eng_tag = f"商用 {clean_meta.get('model', 'MiniMax')}" if clean_meta.get("engine") == "minimax_cloud" else "本地 H3"
                self._update_job(
                    jid,
                    status="done",
                    stage="done",
                    progress=100,
                    message=f"{res_tag} · {dur_tag}s 有声剧情视频就绪 [{eng_tag}] ({meta['elapsed_s']}s)",
                    result={"video_url": vid_url, "last_frame_url": lf_url, "meta": clean_meta, "node_id": node_id},
                )
            except Exception as exc:
                self._update_job(jid, status="error", stage="error", message=str(exc), error=str(exc))

        threading.Thread(target=_worker, daemon=True).start()
        return self.get_job(jid) or {"id": jid, "status": "running"}

    def start_node_chained_media_job(
        self,
        story_id: str,
        node_id: str,
        quality: str = "fast",
        video_mode: str = "fl2va",
        engine_pref: str = "auto",
        cloud_model_override: str = "",
        comfy_url_override: str = "",
        image_comfy_url_override: str = "",
        use_prev_last_frame: bool = True,
        duration_override: int | None = None,
        resolution_override: str = "",
    ) -> dict[str, Any]:
        """单任务串联：先生成 9:16 分镜图，再以该分镜图作为首帧生成 480P·10秒 有声视频。"""
        story = self.get_story(story_id)
        node = (story.get("nodes") or {}).get(node_id)
        if not node:
            raise KeyError(f"节点不存在: {node_id}")
        jid = self._create_job("media_chain", story_id, node_id=node_id)

        def _worker() -> None:
            try:
                cur_story = self.get_story(story_id)
                cur_node = cur_story["nodes"][node_id]
                refs = self._collect_reference_cards(cur_story, cur_node, use_prev_last_frame=use_prev_last_frame)

                # Step 1: 生成分镜图（优先本地 4090 MiniMax H3 Image [8189]，也可走商用 MiniMax）
                eng = self.probe_engines(comfy_url_override, image_comfy_url_override)
                first_frame: Path | None = None
                can_step1_img = (
                    (engine_pref == "minimax_cloud" and eng.get("cloud_configured"))
                    or (engine_pref == "comfy_local" and eng.get("can_local_image"))
                    or (engine_pref == "auto" and (eng.get("can_local_image") or eng.get("cloud_configured")))
                )
                if can_step1_img:
                    self._update_job(jid, stage="imaging", progress=15, message="步骤 1/2：正在用 MiniMax H3 Image 绘制 9:16 分镜图...")
                    img_prompt = (cur_node.get("image_prompt") or cur_node.get("scene_summary") or "").strip()
                    img_fname = f"scene_{story_id[:12]}_{node_id}_{int(time.time())}.png"
                    img_dest = self.media_dir / img_fname
                    try:
                        img_meta = self.generate_image_sync(
                            prompt=img_prompt,
                            ref_paths=refs,
                            dest_path=img_dest,
                            quality=quality,
                            engine_pref=engine_pref,
                            comfy_url_override=comfy_url_override,
                            image_comfy_url_override=image_comfy_url_override,
                            progress_cb=lambda msg, stage=None, progress=None: self._update_job(
                                jid, stage="imaging", progress=25, message=f"步骤 1/2：{msg}"
                            ),
                        )
                        img_url = f"/assets/h3story/media/{img_fname}"
                        cur_story = self.get_story(story_id)
                        cur_story["nodes"][node_id]["image_url"] = img_url
                        cur_story["nodes"][node_id]["image_meta"] = {k: v for k, v in img_meta.items() if k != "path"}
                        self.save_story(cur_story)
                        first_frame = img_dest
                    except Exception as img_exc:
                        # 分镜图阶段异常时不阻断主线视频生成，回退到上一幕尾帧继续生成视频
                        self._update_job(jid, stage="video_rendering", progress=30, message=f"步骤 1 跳过（{img_exc}），直接进入视频渲染...")

                # Step 2: 生成 480P · 10秒 有声视频
                if not first_frame and cur_node.get("parent_id"):
                    parent = (cur_story.get("nodes") or {}).get(cur_node["parent_id"])
                    if parent:
                        first_frame = self._resolve_asset_path(parent.get("last_frame_url") or parent.get("image_url") or "")
                if not first_frame and refs:
                    first_frame = refs[0][1]

                vid_prompt = (cur_node.get("video_prompt") or cur_node.get("scene_summary") or "").strip()
                vid_fname = f"vid_{story_id[:12]}_{node_id}_{int(time.time())}.mp4"
                vid_dest = self.media_dir / vid_fname

                def _vcb(msg: str, stage: str | None = None, progress: int | None = None) -> None:
                    scaled = None if progress is None else int(35 + progress * 0.63)
                    self._update_job(jid, stage=stage or "video_rendering", progress=scaled, message=f"步骤 2/2：{msg}")

                vmeta = self.generate_video_sync(
                    prompt=vid_prompt,
                    first_frame_path=first_frame,
                    ref_paths=refs,
                    dest_path=vid_dest,
                    quality=quality,
                    video_mode=video_mode,
                    engine_pref=engine_pref,
                    cloud_model_override=cloud_model_override,
                    comfy_url_override=comfy_url_override,
                    duration_override=duration_override,
                    resolution_override=resolution_override,
                    progress_cb=_vcb,
                )
                vid_url = f"/assets/h3story/media/{vid_fname}"
                lf_path = vmeta.get("last_frame_path")
                lf_url = f"/assets/h3story/media/{lf_path.name}" if isinstance(lf_path, Path) and lf_path.exists() else ""

                cur_story = self.get_story(story_id)
                cur_story["nodes"][node_id]["video_url"] = vid_url
                if lf_url:
                    cur_story["nodes"][node_id]["last_frame_url"] = lf_url
                clean_meta = {k: v for k, v in vmeta.items() if k not in ("path", "last_frame_path")}
                cur_story["nodes"][node_id]["video_meta"] = clean_meta
                self.save_story(cur_story)
                res_tag = clean_meta.get("resolution", "480P")
                dur_tag = clean_meta.get("duration", 10)
                eng_tag = f"商用 {clean_meta.get('model', 'MiniMax')}" if clean_meta.get("engine") == "minimax_cloud" else "本地 H3"
                self._update_job(
                    jid,
                    status="done",
                    stage="done",
                    progress=100,
                    message=f"{res_tag} · {dur_tag}s 分镜与有声视频就绪 [{eng_tag}] ({vmeta['elapsed_s']}s)",
                    result={"video_url": vid_url, "last_frame_url": lf_url, "meta": clean_meta, "node_id": node_id},
                )
            except Exception as exc:
                self._update_job(jid, status="error", stage="error", message=str(exc), error=str(exc))

        threading.Thread(target=_worker, daemon=True).start()
        return self.get_job(jid) or {"id": jid, "status": "running"}

    def start_card_image_job(
        self,
        story_id: str,
        card_type: str,
        card_id: str,
        prompt: str,
        quality: str = "fast",
        engine_pref: str = "auto",
        comfy_url_override: str = "",
        image_comfy_url_override: str = "",
    ) -> dict[str, Any]:
        """调用本地 4090 MiniMax H3 Image [8189] 或商用 MiniMax 接口直接为角色卡/环境卡生成 9:16 卡面。"""
        jid = self._create_job("card", story_id, card_id=card_id)

        def _cb(msg: str, stage: str | None = None, progress: int | None = None) -> None:
            self._update_job(jid, message=msg, stage=stage or "imaging", progress=progress)

        def _worker() -> None:
            try:
                prefix = "char" if card_type == "character" else "env"
                fname = f"{prefix}_{card_id[:16]}_{int(time.time())}.png"
                dest = self.cards_dir / fname
                meta = self.generate_image_sync(
                    prompt=prompt,
                    ref_paths=[],
                    dest_path=dest,
                    quality=quality,
                    engine_pref=engine_pref,
                    comfy_url_override=comfy_url_override,
                    image_comfy_url_override=image_comfy_url_override,
                    progress_cb=_cb,
                )
                url = f"/assets/h3story/cards/{fname}"
                cur_story = self.get_story(story_id)
                bucket_key = "characters" if card_type == "character" else "environments"
                for c in cur_story.get("cards", {}).get(bucket_key, []):
                    if c.get("id") == card_id:
                        c["image_url"] = url
                        break
                self.save_story(cur_story)
                eng_tag = "商用 MiniMax" if meta.get("engine") == "minimax_cloud" else "本地 4090 H3 Image"
                self._update_job(
                    jid,
                    status="done",
                    stage="done",
                    progress=100,
                    message=f"9:16 卡面生成完成 [{eng_tag}] ({meta['elapsed_s']}s)",
                    result={"image_url": url, "card_id": card_id, "card_type": card_type, "meta": {k: v for k, v in meta.items() if k != "path"}},
                )
            except Exception as exc:
                self._update_job(jid, status="error", stage="error", message=str(exc), error=str(exc))

        threading.Thread(target=_worker, daemon=True).start()
        return self.get_job(jid) or {"id": jid, "status": "running"}

    # ---------- 小汐 3D 通用 MiniMax H3 Image 文生图 / 参考图编辑 ----------

    def save_free_ref_image(self, filename: str, raw: bytes) -> str:
        ext = Path(filename or "ref.png").suffix.lower()
        if ext not in (".png", ".jpg", ".jpeg", ".webp"):
            ext = ".png"
        fname = f"ref_{int(time.time())}_{uuid.uuid4().hex[:6]}{ext}"
        dest = self.free_refs_dir / fname
        dest.write_bytes(raw)
        return f"/assets/h3image/refs/{fname}"

    def list_free_images(self, limit: int = 24) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        if not self.free_images_dir.exists():
            return items
        files = sorted(
            (p for p in self.free_images_dir.iterdir() if p.is_file() and p.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp")),
            key=lambda x: x.stat().st_mtime,
            reverse=True,
        )
        for p in files[: max(1, limit)]:
            meta_file = p.with_suffix(".json")
            meta: dict[str, Any] = {}
            if meta_file.exists():
                try:
                    meta = json.loads(meta_file.read_text(encoding="utf-8"))
                except Exception:
                    meta = {}
            items.append(
                {
                    "filename": p.name,
                    "url": f"/assets/h3image/{p.name}",
                    "prompt": str(meta.get("prompt") or ""),
                    "width": meta.get("width"),
                    "height": meta.get("height"),
                    "steps": meta.get("steps"),
                    "model": str(meta.get("model") or ""),
                    "engine": str(meta.get("engine") or "comfy_local"),
                    "elapsed_s": meta.get("elapsed_s"),
                    "created_at": str(meta.get("created_at") or time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(p.stat().st_mtime))),
                }
            )
        return items

    def start_free_image_job(
        self,
        prompt: str,
        ref_urls: list[str] | None = None,
        aspect_ratio: str = "9:16",
        width: int | None = None,
        height: int | None = None,
        steps: int | None = 6,
        seed: int | None = None,
        engine_pref: str = "comfy_local",
        comfy_url_override: str = "",
        image_comfy_url_override: str = "",
        set_as_anchor: bool = False,
    ) -> dict[str, Any]:
        """通用 MiniMax H3 Image 异步文生图 / 参考图编辑任务（供小汐3D主界面与工具调用）。"""
        clean_prompt = (prompt or "").strip()
        if not clean_prompt:
            raise ValueError("请输入生图提示词")
        jid = self._create_job("h3image", "free")

        def _cb(msg: str, stage: str | None = None, progress: int | None = None) -> None:
            self._update_job(jid, message=msg, stage=stage or "imaging", progress=progress)

        def _worker() -> None:
            try:
                refs: list[tuple[str, Path]] = []
                for idx, u in enumerate((ref_urls or [])[:5], 1):
                    p = self._resolve_asset_path(u)
                    if p and p.exists():
                        refs.append((f"Reference Image {idx}", p))
                fname = f"h3img_{int(time.time())}_{uuid.uuid4().hex[:6]}.png"
                dest = self.free_images_dir / fname
                meta = self.generate_image_sync(
                    prompt=clean_prompt,
                    ref_paths=refs,
                    dest_path=dest,
                    quality="fast",
                    engine_pref=engine_pref or "comfy_local",
                    comfy_url_override=comfy_url_override,
                    image_comfy_url_override=image_comfy_url_override,
                    seed=seed,
                    width_override=width,
                    height_override=height,
                    steps_override=steps,
                    aspect_ratio=aspect_ratio,
                    progress_cb=_cb,
                )
                url = f"/assets/h3image/{fname}"
                clean_meta = {k: v for k, v in meta.items() if k != "path"}
                clean_meta["prompt"] = clean_prompt
                clean_meta["aspect_ratio"] = aspect_ratio
                clean_meta["created_at"] = _now_str()
                try:
                    dest.with_suffix(".json").write_text(json.dumps(clean_meta, ensure_ascii=False, indent=2), encoding="utf-8")
                except Exception:
                    pass
                if set_as_anchor and dest.exists():
                    try:
                        shutil.copy2(dest, self.assets_dir / "anchor.png")
                    except Exception:
                        pass
                eng_tag = "商用 MiniMax" if clean_meta.get("engine") == "minimax_cloud" else "本地 4090 H3 Image"
                self._update_job(
                    jid,
                    status="done",
                    stage="done",
                    progress=100,
                    message=f"MiniMax H3 生图完成 [{eng_tag}] {clean_meta.get('width')}×{clean_meta.get('height')} ({clean_meta.get('elapsed_s')}s)",
                    result={"image_url": url, "filename": fname, "meta": clean_meta, "set_as_anchor": bool(set_as_anchor)},
                )
            except Exception as exc:
                self._update_job(jid, status="error", stage="error", message=str(exc), error=str(exc))

        threading.Thread(target=_worker, daemon=True).start()
        return self.get_job(jid) or {"id": jid, "status": "running"}

    # ---------- LLM 剧情推进导演 ----------

    def _build_story_lineage(self, story: dict[str, Any], node_id: str, max_steps: int = 6) -> list[dict[str, Any]]:
        nodes = story.get("nodes") or {}
        chain: list[dict[str, Any]] = []
        cur = nodes.get(node_id)
        while cur and len(chain) < max_steps:
            chain.append(cur)
            pid = cur.get("parent_id")
            cur = nodes.get(pid) if pid else None
        chain.reverse()
        return chain

    def _fallback_advance_node(
        self,
        story: dict[str, Any],
        parent: dict[str, Any],
        choice_text: str,
    ) -> dict[str, Any]:
        """当本地 LLM 离线或响应格式异常时的沉浸式分支保底引擎，确保完整剧情+生图+视频流程永不中断。"""
        turn = int(parent.get("turn", 1)) + 1
        cards = story.get("cards") or {}
        chars = [c for c in (cards.get("characters") or []) if c.get("enabled", True)]
        envs = [e for e in (cards.get("environments") or []) if e.get("enabled", True)]
        char_name = chars[0]["name"] if chars else "林晚"
        char_app = chars[0].get("appearance", "East Asian woman in trench coat") if chars else "protagonist"
        env_name = envs[0]["name"] if envs else "雾港钟楼书房"
        env_desc = envs[0].get("visual_desc", "rainy neon noir clocktower study") if envs else "moody interior"

        prev_state = json.loads(json.dumps(parent.get("state") or {}, ensure_ascii=False))
        inv = list(prev_state.get("inventory") or [])
        aff = dict(prev_state.get("affinity") or {char_name: 55})
        flags = list(prev_state.get("flags") or [])

        low = choice_text.lower()
        if any(k in low for k in ("表", "机芯", "撬", "线索", "检查", "搜")):
            chapter = f"第{turn}幕 · 齿轮里的暗格"
            narration = (
                f"你顺着{choice_text}的动作细细摸索，怀表内盖咔哒一声弹开一道极细的黄铜暗槽。"
                "夹层里卷着半张沾有蓝色火漆印的船票存根，日期正是三年前雾港浓雾封港的那一夜。"
                f"窗外一道闪电劈开雨幕，{char_name}的指尖微微一顿。"
            )
            line = "原来你真的找到那张船票了……三年前沉船的名单里，本该有我们两个人的名字。"
            tone = "震惊中带着压抑已久的松动"
            scene_desc = f"close-up over-the-shoulder vertical 9:16 shot, {char_name} staring in shock at an opened antique brass pocket watch revealing a tiny folded blue wax-sealed ticket stub under warm amber lamp light"
            if "蓝色火漆船票存根" not in inv:
                inv.append("蓝色火漆船票存根")
            aff[char_name] = min(100, int(aff.get(char_name, 55)) + 6)
            choices = [
                {"id": "c1", "label": "将船票对准台灯透光查看隐藏水印", "hint": "深挖证据", "mood": "mystery"},
                {"id": "c2", "label": f"握住{char_name}的手：三年前到底发生了什么？", "hint": "情感突破", "mood": "romance"},
                {"id": "c3", "label": "听见楼下铁门异响，立刻熄灭台灯隐蔽", "hint": "危机潜行", "mood": "action"},
            ]
        elif any(k in low for k in ("问", "林晚", "名字", "缩写", "试探", "真相", "对话")):
            chapter = f"第{turn}幕 · 镜面之外的旧约"
            narration = (
                f"你的追问落在雨声之间，钟楼内一瞬间静得只剩雨水滑落玻璃的轻响。"
                f"{char_name}没有立刻回答，而是轻轻转动桌上的老式黄铜座钟，将一张折痕极深的黑白合影推到灯下——"
                "照片里站在雾港码头的两个人，正戴着同一对怀表。"
            )
            line = "因为这块表本来就是你托我修的。你在失去那段记忆前告诉我，如果钟楼在23点47分停摆，就一定要把你叫醒。"
            tone = "眼神微颤，温柔却坚定"
            scene_desc = f"intimate medium close-up vertical 9:16 film shot, {char_name} leaning closer across the warm lamp-lit desk holding an aged black-and-white photograph, raindrops glowing blue on window glass behind her"
            if "雾港码头黑白合影" not in inv:
                inv.append("雾港码头黑白合影")
            aff[char_name] = min(100, int(aff.get(char_name, 55)) + 10)
            choices = [
                {"id": "c1", "label": "翻看照片背面是否有暗语或地址", "hint": "线索追踪", "mood": "mystery"},
                {"id": "c2", "label": "追问零点敲门的人究竟是谁", "hint": "锁定反派", "mood": "tension"},
                {"id": "c3", "label": "重新上紧怀表发条，尝试重启停摆的钟楼", "hint": "触发机关", "mood": "action"},
            ]
        else:
            chapter = f"第{turn}幕 · 阶梯尽头的脚步"
            narration = (
                f"你果断执行了「{choice_text}」。厚重橡木门闩刚刚合拢，螺旋石梯下方果然传来缓慢而规律的皮鞋叩击声——"
                "一步、两步，精准得像节拍器。门缝下悄无声息滑进一封滴着雨水的黑色信笺。"
                f"{char_name}迅速吹熄一半灯芯，拉着你的衣袖退到巨大钟摆阴影后。"
            )
            line = "嘘，别出声……他提前到了。先看地上的黑信，还是趁现在从钟楼暗梯撤离？"
            tone = "贴近耳畔压低气声，紧张急促"
            scene_desc = f"dramatic low-angle vertical 9:16 thriller shot, {char_name} pulling the viewer behind towering shadowed brass clock gears as a wet black envelope slides under the wooden door illuminated by cold cyan hallway light"
            if "滴雨的黑色信笺" not in inv:
                inv.append("滴雨的黑色信笺")
            aff[char_name] = min(100, int(aff.get(char_name, 55)) + 5)
            choices = [
                {"id": "c1", "label": "俯身捡起门缝滑进来的黑色信笺拆阅", "hint": "直面警告", "mood": "mystery"},
                {"id": "c2", "label": f"跟着{char_name}打开钟摆后的维修暗梯撤离", "hint": "密道脱身", "mood": "action"},
                {"id": "c3", "label": "隔着门扉冷声试探门外来客的身份", "hint": "正面心理战", "mood": "tension"},
            ]

        mins = 47 + min(12, turn * 2)
        time_str = f"23:{mins:02d}" if mins < 60 else f"00:{mins - 60:02d}"
        flags = (flags + [chapter])[-6:]

        image_prompt = (
            "Vertical 9:16 cinematic film still, photorealistic interactive movie frame. "
            f"The character from <Picture 1> ({char_app[:140]}) inside the environment from <Picture 2> ({env_desc[:140]}). "
            f"Scene action: {scene_desc}. "
            "Warm amber key light contrasting with cool cyan rainy night bokeh, 35mm cinematic lens, rich texture, no text, no watermark."
        )
        video_prompt = (
            "Vertical 9:16 cinematic 10-second live-action interactive movie shot, smoothly continuing from the previous moment with steady handheld cinema movement. "
            f"{scene_desc}. "
            f"The character ({char_app[:110]}) reacts expressively over 10 seconds with natural eye contact, subtle gestures, and speaks clearly in Mandarin with natural lip sync: '{line}' "
            "Ends on a suspenseful lingering gaze waiting for the viewer's next decision. "
            "Audio: steady heavy rain against arched glass windows, muffled antique clockwork gears, subtle suspense ambience, clear expressive Mandarin dialogue."
        )

        return {
            "id": _safe_id("node"),
            "parent_id": parent["id"],
            "turn": turn,
            "chapter": chapter,
            "choice_taken": choice_text,
            "narration": narration,
            "dialogue": [{"speaker": char_name, "line": line, "tone": tone}],
            "scene_summary": f"{env_name}中，你选择「{choice_text}」，触发{chapter}。",
            "image_prompt": image_prompt,
            "video_prompt": video_prompt,
            "active_char_ids": [c["id"] for c in chars[:2]],
            "active_env_id": envs[0]["id"] if envs else "",
            "choices": choices,
            "state": {
                "location": prev_state.get("location") or env_name,
                "time": time_str,
                "affinity": aff,
                "inventory": inv[-8:],
                "flags": flags,
            },
            "image_url": "",
            "video_url": "",
            "last_frame_url": "",
            "image_meta": {},
            "video_meta": {},
            "created_at": _now_str(),
        }

    async def advance_story(
        self,
        story_id: str,
        choice_text: str,
        parent_node_id: str | None,
        llm_url: str,
        llm_model: str,
        api_key: str = "",
        disable_reasoning: bool = True,
    ) -> tuple[dict[str, Any], dict[str, Any], str]:
        """调用对话 LLM 推进一幕剧情并生成 9:16 分镜图/视频提示词与下轮选项。返回 (story, new_node, source_tag)"""
        story = self.get_story(story_id)
        pid = parent_node_id or story.get("current_node_id") or "node_0"
        parent = (story.get("nodes") or {}).get(pid)
        if not parent:
            raise KeyError(f"父节点不存在: {pid}")

        choice_clean = (choice_text or "").strip()
        if not choice_clean:
            raise ValueError("请选择一个剧情分支或输入你的行动")

        cards = story.get("cards") or {}
        chars = [c for c in (cards.get("characters") or []) if c.get("enabled", True)]
        envs = [e for e in (cards.get("environments") or []) if e.get("enabled", True)]
        lineage = self._build_story_lineage(story, pid, max_steps=5)

        char_desc_lines = []
        for idx, c in enumerate(chars[:2], 1):
            char_desc_lines.append(
                f"- <Picture {idx}> 角色卡「{c.get('name')}」({c.get('role','')})：外貌={c.get('appearance','')}; 性格={c.get('personality','')}; 声线={c.get('voice_desc','')}"
            )
        env_idx = len(chars[:2]) + 1
        env_desc_lines = []
        for e in envs[:1]:
            env_desc_lines.append(
                f"- <Picture {env_idx}> 环境卡「{e.get('name')}」({e.get('location_tag','')})：视觉={e.get('visual_desc','')}; 氛围={e.get('mood','')}"
            )

        history_lines = []
        for n in lineage:
            dlg = " / ".join(f"{d.get('speaker')}: {d.get('line')}" for d in (n.get("dialogue") or []))
            history_lines.append(
                f"[第{n.get('turn')}幕 {n.get('chapter')}] 玩家行动={n.get('choice_taken')} | 旁白={n.get('narration','')[:120]} | 对白={dlg[:120]}"
            )

        sys_prompt = (
            "你是一位顶级互动影游导演与编剧，正在执导一部 9:16 竖屏电影级互动影游（每一幕都会自动渲染为约 10 秒、480P 的有声连续剧情视频）。\n"
            "请根据角色卡、环境卡、前情提要和玩家刚刚的选择，无缝衔接上一幕画面推进下一幕剧情，并**严格只输出一个合法 JSON 对象**（不要输出任何解释或 Markdown 围栏）：\n"
            "{\n"
            '  "chapter": "第N幕 · 4~8字精炼幕名",\n'
            '  "narration": "70~140字富有镜头感与悬念的中文旁白描写",\n'
            '  "dialogue": [{"speaker": "角色名", "line": "22~45字自然有张力的中文台词（恰好匹配10秒视频表演节奏）", "tone": "神态与语气"}],\n'
            '  "scene_summary": "30字以内的本幕核心画面概括",\n'
            '  "image_prompt": "英文 9:16 竖屏电影分镜生图提示词，必须用 <Picture 1> 指代角色卡、用 <Picture 2> 指代环境卡（若只有1张卡则用 <Picture 1>），描述构图、光影、表情、动作、景深，禁止出现文字水印",\n'
            '  "video_prompt": "英文 9:16 竖屏 10 秒有声视频导演提示词：明确衔接上一幕画面展开动作与镜头运动（持续10秒的完整表演节拍，结尾留出悬念停顿等待玩家选择），并在 Audio: 后写清环境音效与角色用普通话清晰说出的完整一句台词（22~45字）",\n'
            '  "choices": [\n'
            '    {"id": "c1", "label": "12~24字具体行动选项1", "hint": "4~8字方向提示", "mood": "mystery"},\n'
            '    {"id": "c2", "label": "12~24字具体行动选项2", "hint": "4~8字方向提示", "mood": "tension"},\n'
            '    {"id": "c3", "label": "12~24字具体行动选项3", "hint": "4~8字方向提示", "mood": "action"}\n'
            "  ],\n"
            '  "state": {\n'
            '    "location": "当前地点",\n'
            '    "time": "当前时间（如 23:50）",\n'
            '    "affinity": {"角色名": 60},\n'
            '    "inventory": ["物品1", "物品2"],\n'
            '    "flags": ["关键进度标记"]\n'
            "  }\n"
            "}"
        )

        user_prompt = (
            f"【剧名】{story.get('title')}（{story.get('genre')}）\n"
            f"【世界观与开场设定】{story.get('premise')}\n"
            f"【当前参考卡（供 image_prompt 的 <Picture n> 使用）】\n"
            + ("\n".join(char_desc_lines + env_desc_lines) or "无参考图")
            + "\n【当前状态】"
            + json.dumps(parent.get("state") or {}, ensure_ascii=False)
            + "\n【前情脉络】\n"
            + "\n".join(history_lines)
            + f"\n【玩家刚刚的选择 / 行动】{choice_clean}\n"
            f"请输出第 {int(parent.get('turn', 1)) + 1} 幕的完整 JSON："
        )

        parsed: dict[str, Any] | None = None
        source_tag = "llm"
        headers = {"Content-Type": "application/json"}
        if api_key.strip():
            headers["Authorization"] = f"Bearer {api_key.strip()}"

        body: dict[str, Any] = {
            "model": llm_model,
            "messages": [
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": 0.78,
            "max_tokens": 1400,
            "stream": False,
        }
        if disable_reasoning:
            body["reasoning_effort"] = "none"
            body["think"] = False

        try:
            is_local = "127.0.0.1" in llm_url or "localhost" in llm_url
            async with httpx.AsyncClient(timeout=90.0, trust_env=not is_local) as client:
                r = await client.post(llm_url, headers=headers, json=body)
                if r.status_code == 200:
                    data = r.json()
                    msg = ((data.get("choices") or [{}])[0].get("message") or {})
                    raw_text = str(msg.get("content") or msg.get("reasoning") or "")
                    parsed = _extract_json_object(raw_text)
        except Exception as exc:
            print(f"[H3Story LLM] fallback due to error: {exc}", flush=True)

        if not parsed or not parsed.get("narration") or not isinstance(parsed.get("choices"), list) or len(parsed["choices"]) < 2:
            new_node = self._fallback_advance_node(story, parent, choice_clean)
            source_tag = "fallback"
        else:
            turn = int(parent.get("turn", 1)) + 1
            raw_choices = parsed.get("choices") or []
            norm_choices = []
            for idx, ch in enumerate(raw_choices[:4], 1):
                if isinstance(ch, str):
                    norm_choices.append({"id": f"c{idx}", "label": ch[:40], "hint": "推进剧情", "mood": "mystery"})
                elif isinstance(ch, dict) and ch.get("label"):
                    norm_choices.append(
                        {
                            "id": str(ch.get("id") or f"c{idx}"),
                            "label": str(ch.get("label")).strip()[:44],
                            "hint": str(ch.get("hint") or "分支选择").strip()[:16],
                            "mood": str(ch.get("mood") or "mystery").strip()[:16],
                        }
                    )
            if len(norm_choices) < 2:
                norm_choices = self._fallback_advance_node(story, parent, choice_clean)["choices"]

            raw_dlg = parsed.get("dialogue") or []
            norm_dlg = []
            if isinstance(raw_dlg, list):
                for d in raw_dlg[:3]:
                    if isinstance(d, dict) and d.get("line"):
                        norm_dlg.append(
                            {
                                "speaker": str(d.get("speaker") or (chars[0]["name"] if chars else "角色")).strip()[:20],
                                "line": str(d.get("line")).strip()[:160],
                                "tone": str(d.get("tone") or "").strip()[:30],
                            }
                        )

            st_in = parsed.get("state") if isinstance(parsed.get("state"), dict) else {}
            prev_st = parent.get("state") or {}
            merged_state = {
                "location": str(st_in.get("location") or prev_st.get("location") or (envs[0]["name"] if envs else "")),
                "time": str(st_in.get("time") or prev_st.get("time") or f"第{turn}幕"),
                "affinity": st_in.get("affinity") if isinstance(st_in.get("affinity"), dict) else (prev_st.get("affinity") or {}),
                "inventory": list(st_in.get("inventory") or prev_st.get("inventory") or [])[:10],
                "flags": list(st_in.get("flags") or prev_st.get("flags") or [])[-8:],
            }

            img_p = str(parsed.get("image_prompt") or "").strip()
            if not img_p:
                img_p = (
                    "Vertical 9:16 cinematic film still, photorealistic. "
                    "Character from <Picture 1> inside the environment from <Picture 2>, "
                    f"{parsed.get('scene_summary') or parsed.get('narration','')[:120]}, dramatic lighting, no text."
                )
            vid_p = str(parsed.get("video_prompt") or "").strip()
            if not vid_p:
                spoken = norm_dlg[0]["line"] if norm_dlg else ""
                vid_p = (
                    f"Vertical 9:16 cinematic live-action shot, gentle camera push-in. {img_p} "
                    f"Natural expressive acting and lip movement speaking Mandarin: '{spoken}'. "
                    "Audio: atmospheric ambient sound and clear natural dialogue."
                )

            new_node = {
                "id": _safe_id("node"),
                "parent_id": pid,
                "turn": turn,
                "chapter": str(parsed.get("chapter") or f"第{turn}幕 · 命运分支").strip()[:36],
                "choice_taken": choice_clean,
                "narration": str(parsed.get("narration") or "").strip()[:480],
                "dialogue": norm_dlg,
                "scene_summary": str(parsed.get("scene_summary") or "").strip()[:120],
                "image_prompt": img_p,
                "video_prompt": vid_p,
                "active_char_ids": [c["id"] for c in chars[:2]],
                "active_env_id": envs[0]["id"] if envs else "",
                "choices": norm_choices,
                "state": merged_state,
                "image_url": "",
                "video_url": "",
                "last_frame_url": "",
                "image_meta": {},
                "video_meta": {},
                "created_at": _now_str(),
            }

        story.setdefault("nodes", {})[new_node["id"]] = new_node
        story["current_node_id"] = new_node["id"]
        self.save_story(story)
        return story, new_node, source_tag
