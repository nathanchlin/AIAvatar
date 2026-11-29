"""
MiniMax 云端高速视频生成（MiniMax-H3-Highspeed / H3-Lite / H3）与剧本杀氛围 BGM 生成模块

核心能力：
1. 云端配置持久化（assets/minimax_config.json + 环境变量 MINIMAX_API_KEY / MINIMAX_BASE_URL），对外脱敏展示。
2. MiniMax V2 高速音画同步视频生成（POST /v2/video_generation）：
   - 自动上传并缓存 anchor.png（按 SHA256 去重，不重复上传）
   - 自动上传 TTS 语音音频（purpose=video_generation_input），以 reference_image + reference_audio 驱动对口型视频
   - 支持并发云端渲染（突破单卡串行瓶颈）
3. 剧本杀 / 情景短剧氛围 BGM 系统：
   - 内置 5 套 MiniMax AI 预制无损立体声氛围 BGM（开演秒响、支持平滑淡入淡出与对话自动闪避）
   - 支持按当前剧本杀主题/案情/场景在线 AI 定制专属氛围 BGM（优先尝试 /v1/music_generation；若账号未开通 Music API 则无缝切换 MiniMax-H3-Lite/Highspeed 原生立体声配乐生成，有 ffmpeg 时自动提取纯音频 .m4a，无 ffmpeg 时直接返回浏览器原生可播的轻量 .mp4，并按内容哈希本地持久化缓存）
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import httpx

DEFAULT_MINIMAX_BASE_URL = "https://api.minimaxi.com"

# 云端高速对口型视频预设（对应 /v2/video_generation）
CLOUD_LIPSYNC_PRESETS: dict[str, dict[str, Any]] = {
    "api_highspeed_480p": {
        "model": "MiniMax-H3-Highspeed",
        "resolution": "480P",
        "ratio": "16:9",
        "label": "MiniMax-H3-Highspeed 480P (极速云端)",
    },
    "api_highspeed_768p": {
        "model": "MiniMax-H3-Highspeed",
        "resolution": "768P",
        "ratio": "16:9",
        "label": "MiniMax-H3-Highspeed 768P (高清高速)",
    },
    "api_lite_480p": {
        "model": "MiniMax-H3-Lite",
        "resolution": "480P",
        "ratio": "16:9",
        "label": "MiniMax-H3-Lite 480P (轻量高速)",
    },
    "api_h3_768p": {
        "model": "MiniMax-H3",
        "resolution": "768P",
        "ratio": "16:9",
        "label": "MiniMax-H3 768P (旗舰画质)",
    },
}

# 剧本杀与短剧氛围 BGM 预设目录
BGM_MOOD_PRESETS: dict[str, dict[str, str]] = {
    "jubensha_gothic": {
        "id": "jubensha_gothic",
        "label": "🏰 雾夜古堡 · 暗黑推理",
        "file": "jubensha_gothic.m4a",
        "desc": "阴郁钢琴、低沉大提琴、细雨与古钟滴答",
        "prompt": (
            "Static atmospheric dark gothic castle study at night, flickering fireplace, rain on window, no people, no talking. "
            "Audio: Pure instrumental cinematic murder mystery background music (BGM), eerie slow solo piano melody, deep moody cello drone, "
            "subtle distant rain and antique clock ticking softly, atmospheric suspense soundtrack suitable for looping, strictly no speech, no voices, no singing."
        ),
    },
    "jubensha_suspense": {
        "id": "jubensha_suspense",
        "label": "🕵️ 午夜追踪 · 紧张盘问",
        "file": "jubensha_suspense.m4a",
        "desc": "紧张拨弦、低音脉冲、推理对质氛围",
        "prompt": (
            "Static dimly lit luxury vintage train cabin at midnight, soft shadows, no people, no talking. "
            "Audio: Pure instrumental detective suspense background music (BGM), taut pizzicato strings, deep subtle bass pulse, "
            "mysterious minor piano arpeggios, cinematic investigation atmosphere suitable for looping, strictly no speech, no voices, no singing."
        ),
    },
    "comedy_playful": {
        "id": "comedy_playful",
        "label": "😂 欢乐推理 · 轻松俏皮",
        "file": "comedy_playful.m4a",
        "desc": "俏皮轻快爵士钢琴、拨弦律动",
        "prompt": (
            "Static bright cozy sunny modern living room table with coffee cups, no people, no talking. "
            "Audio: Pure instrumental lighthearted playful comedy background music (BGM), cheerful bouncy pizzicato strings, "
            "quirky jazzy upright piano, light brush snare groove, fun tabletop game mood suitable for looping, strictly no speech, no voices, no singing."
        ),
    },
    "warm_romance": {
        "id": "warm_romance",
        "label": "💛 暖阳治愈 · 细腻情感",
        "file": "warm_romance.m4a",
        "desc": "温柔原声吉他、柔和钢琴、治愈氛围",
        "prompt": (
            "Static warm golden sunset sunlight streaming into a cozy modern living room window, no people, no talking. "
            "Audio: Pure instrumental warm healing emotional background music (BGM), gentle acoustic guitar fingerpicking, "
            "soft warm felt piano melody, delicate ambient pad, heartfelt tender mood suitable for looping, strictly no speech, no voices, no singing."
        ),
    },
    "scifi_mystery": {
        "id": "scifi_mystery",
        "label": "🚀 科幻迷雾 · 太空电子",
        "file": "scifi_mystery.m4a",
        "desc": "深邃合成器脉冲、星际悬疑氛围",
        "prompt": (
            "Static sleek futuristic dark blue sci-fi observatory room with soft glowing holographic starlight, no people, no talking. "
            "Audio: Pure instrumental sci-fi mystery ambient background music (BGM), ethereal analog synth pads, "
            "subtle pulsing arpeggio, dreamy cosmic soundscape suitable for looping, strictly no speech, no voices, no singing."
        ),
    },
}


def mask_api_key(key: str) -> str:
    s = (key or "").strip()
    if not s:
        return ""
    if len(s) <= 14:
        return s[:4] + "..." + s[-2:]
    return s[:11] + "..." + s[-6:]


def choose_bgm_mood(style: str = "jubensha", topic: str = "", title: str = "", scene_preset: str = "") -> str:
    """根据剧本杀/短剧风格、主题关键词与场景，智能匹配最贴合的氛围 BGM 预设。"""
    text = f"{title} {topic}".lower()
    st = (style or "jubensha").strip().lower()

    if any(k in text for k in ("欢乐本", "蛋糕", "零食", "彩票", "搞笑", "乌龙", "爆笑", "沙雕")):
        return "comedy_playful"
    if any(k in text for k in ("古堡", "庄园", "暴雨", "密室", "墓", "幽灵", "鬼", "教堂", "遗嘱", "豪门", "毒", "诅咒", "阴森")):
        return "jubensha_gothic"
    if any(k in text for k in ("列车", "雪山", "失窃", "潜伏", "卧底", "间谍", "警", "侦探", "凶手", "谋杀", "推理", "暗杀", "悬疑")):
        return "jubensha_suspense"
    if any(k in text for k in ("穿越", "2099", "未来", "外星", "飞船", "赛博", "ai觉醒", "时间循环", "星际", "科幻")):
        return "scifi_mystery"
    if any(k in text for k in ("生日", "派对", "告白", "暗恋", "心动", "婚礼", "治愈", "温暖", "初恋", "分手")):
        return "warm_romance"

    if st == "jubensha":
        return "jubensha_gothic" if scene_preset != "living_day" else "jubensha_suspense"
    if st == "suspense":
        return "jubensha_suspense"
    if st in ("comedy", "workplace"):
        return "comedy_playful"
    if st in ("warm", "romance"):
        return "warm_romance"
    if st == "scifi":
        return "scifi_mystery"
    return "jubensha_gothic"


def build_custom_bgm_prompt(
    topic: str = "",
    style: str = "jubensha",
    title: str = "",
    mood_hint: str = "",
    scene_preset: str = "",
) -> tuple[str, str]:
    """为任意剧本杀主题构建适合 MiniMax 原生立体声配乐生成的英文提示词。返回 (mood_id, prompt)。"""
    mood_id = choose_bgm_mood(style=style, topic=topic, title=title, scene_preset=scene_preset)
    base_mood = BGM_MOOD_PRESETS[mood_id]

    mood_style_desc = {
        "jubensha_gothic": "dark gothic murder mystery atmosphere, slow haunting solo piano, low trembling cello, subtle rain and antique clock ambience",
        "jubensha_suspense": "tense detective investigation atmosphere, sneaky pizzicato strings, dark pulsing bass, mysterious minor piano chords, subtle heartbeat tension",
        "comedy_playful": "lighthearted playful mystery comedy atmosphere, bouncy pizzicato strings, cheeky upright jazz piano, soft playful percussion",
        "warm_romance": "warm emotional healing atmosphere, delicate fingerpicked acoustic guitar, tender felt piano, cozy nostalgic pad",
        "scifi_mystery": "mysterious futuristic sci-fi atmosphere, ethereal deep analog synthesizer pads, subtle glowing arpeggio, cosmic mystery tone",
    }.get(mood_id, "cinematic atmospheric instrumental soundtrack")

    extra = " ".join(x.strip() for x in (title, topic[:140], mood_hint[:120]) if x and x.strip())
    scene_desc = {
        "living_day": "bright cozy afternoon room ambiance",
        "living_evening": "warm dimly lit evening room ambiance",
        "studio": "dramatic dark studio spotlight ambiance",
    }.get(scene_preset, "cinematic atmospheric room ambiance")

    prompt = (
        f"Static minimal atmospheric scene ({scene_desc}), subtle gentle light shift, no people, no characters, no talking. "
        f"Audio: Pure instrumental looping background music (BGM) tailored for the story theme '{extra or base_mood['label']}'. "
        f"Musical style: {mood_style_desc}. Smooth steady low-to-medium energy suitable to play quietly behind spoken dialogue, "
        "seamless loopable cinematic stereo mix, strictly instrumental, NO vocals, NO singing, NO speech, NO dialogue, NO sudden loud jumpscares."
    )
    return mood_id, prompt


class MiniMaxCloudManager:
    """管理 MiniMax API 配置、锚点文件上传缓存、云端 H3-Highspeed 音画同步与剧本杀 BGM 生成。"""

    def __init__(self, assets_dir: Path, clips_dir: Path, config_dir: Path | None = None) -> None:
        self.assets_dir = assets_dir
        self.clips_dir = clips_dir
        self.config_path = (config_dir or assets_dir.parent) / ".minimax_config.json"
        self.bgm_dir = assets_dir / "bgm"
        self.bgm_presets_dir = self.bgm_dir / "presets"
        self.bgm_custom_dir = self.bgm_dir / "custom"
        self.bgm_presets_dir.mkdir(parents=True, exist_ok=True)
        self.bgm_custom_dir.mkdir(parents=True, exist_ok=True)

        self._lock = threading.Lock()
        self._anchor_cache_lock = threading.Lock()
        self._music_api_unsupported_keys: set[str] = set()
        self._config: dict[str, Any] = self._load_config()

    def _load_config(self) -> dict[str, Any]:
        cfg: dict[str, Any] = {
            "api_key": "",
            "base_url": DEFAULT_MINIMAX_BASE_URL,
            "default_video_model": "MiniMax-H3-Highspeed",
            "default_bgm_model": "MiniMax-H3-Lite",
            "anchor_file_id": "",
            "anchor_sha256": "",
            "anchor_key_hash": "",
        }
        if self.config_path.exists():
            try:
                saved = json.loads(self.config_path.read_text(encoding="utf-8"))
                if isinstance(saved, dict):
                    cfg.update(saved)
            except Exception:
                pass
        env_key = os.environ.get("MINIMAX_API_KEY", "").strip()
        env_base = os.environ.get("MINIMAX_BASE_URL", "").strip()
        if env_key:
            cfg["api_key"] = env_key
        if env_base:
            cfg["base_url"] = env_base.rstrip("/")
        if not cfg.get("base_url"):
            cfg["base_url"] = DEFAULT_MINIMAX_BASE_URL
        return cfg

    def _save_config(self) -> None:
        try:
            self.config_path.write_text(
                json.dumps(self._config, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        except Exception as exc:
            print(f"[MiniMaxCloud] save config failed: {exc}", flush=True)

    def get_api_key(self, override_key: str = "") -> str:
        k = (override_key or "").strip()
        if k:
            return k
        with self._lock:
            return str(self._config.get("api_key") or "").strip()

    def get_base_url(self, override_url: str = "") -> str:
        u = (override_url or "").strip().rstrip("/")
        if u:
            return u
        with self._lock:
            return str(self._config.get("base_url") or DEFAULT_MINIMAX_BASE_URL).rstrip("/")

    def is_configured(self, override_key: str = "") -> bool:
        return bool(self.get_api_key(override_key))

    def get_public_status(self) -> dict[str, Any]:
        with self._lock:
            key = str(self._config.get("api_key") or "").strip()
            base_url = str(self._config.get("base_url") or DEFAULT_MINIMAX_BASE_URL)
            default_video_model = str(self._config.get("default_video_model") or "MiniMax-H3-Highspeed")
            default_bgm_model = str(self._config.get("default_bgm_model") or "MiniMax-H3-Lite")
        preset_count = sum(
            1
            for meta in BGM_MOOD_PRESETS.values()
            if (self.bgm_presets_dir / meta["file"]).exists()
        )
        return {
            "configured": bool(key),
            "api_key_masked": mask_api_key(key),
            "base_url": base_url,
            "default_video_model": default_video_model,
            "default_bgm_model": default_bgm_model,
            "bgm_presets_ready": preset_count,
            "bgm_presets_total": len(BGM_MOOD_PRESETS),
        }

    def update_config(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        default_video_model: str | None = None,
        default_bgm_model: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            if api_key is not None:
                clean_key = api_key.strip()
                if clean_key != self._config.get("api_key"):
                    self._config["api_key"] = clean_key
                    self._config["anchor_file_id"] = ""
                    self._config["anchor_key_hash"] = ""
            if base_url is not None and base_url.strip():
                self._config["base_url"] = base_url.strip().rstrip("/")
            if default_video_model is not None and default_video_model.strip():
                self._config["default_video_model"] = default_video_model.strip()
            if default_bgm_model is not None and default_bgm_model.strip():
                self._config["default_bgm_model"] = default_bgm_model.strip()
            self._save_config()
        return self.get_public_status()

    def test_connection(self, override_key: str = "", override_base_url: str = "") -> dict[str, Any]:
        key = self.get_api_key(override_key)
        base = self.get_base_url(override_base_url)
        if not key:
            return {"ok": False, "detail": "尚未配置 MiniMax API Key"}
        headers = {"Authorization": f"Bearer {key}"}
        try:
            with httpx.Client(timeout=15.0) as client:
                r = client.get(f"{base}/v1/files/list?purpose=video_generation_input", headers=headers)
                if r.status_code == 200:
                    data = r.json()
                    sc = data.get("base_resp", {}).get("status_code")
                    if sc == 0:
                        return {
                            "ok": True,
                            "base_url": base,
                            "api_key_masked": mask_api_key(key),
                            "message": "MiniMax 云端高速接口连接正常（支持 MiniMax-H3-Highspeed / H3-Lite 视频与立体声配乐）",
                        }
                    return {"ok": False, "detail": data.get("base_resp", {}).get("status_msg") or f"API 返回错误码 {sc}"}
                return {"ok": False, "detail": f"HTTP {r.status_code}: {r.text[:200]}"}
        except Exception as exc:
            return {"ok": False, "detail": f"连接失败: {exc}"}

    def _upload_video_input(
        self,
        client: httpx.Client,
        base: str,
        key: str,
        filename: str,
        content: bytes,
        mime: str,
    ) -> str:
        r = client.post(
            f"{base}/v1/files/upload",
            headers={"Authorization": f"Bearer {key}"},
            data={"purpose": "video_generation_input"},
            files={"file": (filename, content, mime)},
        )
        if r.status_code != 200:
            raise RuntimeError(f"MiniMax 文件上传失败 ({r.status_code}): {r.text[:300]}")
        data = r.json()
        br = data.get("base_resp", {})
        if br.get("status_code") not in (0, None):
            raise RuntimeError(f"MiniMax 文件上传报错 ({br.get('status_code')}): {br.get('status_msg')}")
        fid = str((data.get("file") or {}).get("file_id") or "")
        if not fid:
            raise RuntimeError(f"MiniMax 文件上传未返回 file_id: {r.text[:240]}")
        return fid

    def _ensure_anchor_file_id(self, client: httpx.Client, base: str, key: str) -> str:
        anchor = self.assets_dir / "anchor.png"
        if not anchor.exists():
            raise RuntimeError("未找到角色锚点图 assets/anchor.png")
        raw = anchor.read_bytes()
        sha = hashlib.sha256(raw).hexdigest()
        key_hash = hashlib.sha256(f"{base}|{key}".encode("utf-8")).hexdigest()[:16]

        with self._anchor_cache_lock:
            with self._lock:
                cached_fid = str(self._config.get("anchor_file_id") or "")
                cached_sha = str(self._config.get("anchor_sha256") or "")
                cached_kh = str(self._config.get("anchor_key_hash") or "")
            if cached_fid and cached_sha == sha and cached_kh == key_hash:
                return cached_fid

            fid = self._upload_video_input(client, base, key, "avatar_anchor.png", raw, "image/png")
            with self._lock:
                # 仅在使用的 key 与当前已保存 key 一致时落盘缓存
                if key == str(self._config.get("api_key") or "").strip():
                    self._config["anchor_file_id"] = fid
                    self._config["anchor_sha256"] = sha
                    self._config["anchor_key_hash"] = key_hash
                    self._save_config()
            return fid

    def _poll_v2_video_task(
        self,
        client: httpx.Client,
        base: str,
        key: str,
        task_id: str,
        timeout_s: float = 240.0,
    ) -> dict[str, Any]:
        headers = {"Authorization": f"Bearer {key}"}
        t0 = time.time()
        while True:
            if time.time() - t0 > timeout_s:
                raise TimeoutError(f"MiniMax 云端视频生成超时 ({int(timeout_s)}s)")
            time.sleep(1.5)
            r = client.get(
                f"{base}/v2/query/video_generation",
                headers=headers,
                params={"task_id": task_id, "limit": 20},
            )
            if r.status_code == 200:
                data = r.json()
                items = data.get("items") or []
                matched = next((it for it in items if str(it.get("id")) == str(task_id)), None)
                if matched:
                    st = str(matched.get("status") or "").lower()
                    if st in ("succeeded", "success", "completed"):
                        url = (matched.get("content") or {}).get("url") or matched.get("video_url") or ""
                        if not url:
                            raise RuntimeError(f"MiniMax 任务成功但未返回视频 URL: {json.dumps(matched, ensure_ascii=False)[:300]}")
                        return {"url": url, "item": matched}
                    if st in ("failed", "fail", "error", "canceled"):
                        err_msg = matched.get("error") or matched.get("message") or matched
                        raise RuntimeError(f"MiniMax 云端生成失败: {err_msg}")
                    continue

            # 兜底：若任务不在 v2 最近 20 条列表中，查询 v1 接口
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
                            return {"url": dl_url, "item": d1}
                elif st1 in ("fail", "failed"):
                    raise RuntimeError(f"MiniMax 云端生成失败: {d1}")

    def generate_lipsync_video(
        self,
        audio_bytes: bytes,
        is_wav: bool,
        duration_s: float,
        quality: str = "api_highspeed_480p",
        emotion: str = "neutral",
        override_key: str = "",
    ) -> tuple[Path, float, str]:
        """使用 MiniMax 云端 H3-Highspeed API 实时生成音画同步写实视频。"""
        key = self.get_api_key(override_key)
        base = self.get_base_url()
        if not key:
            raise RuntimeError("未配置 MiniMax API Key，请在设置中填写后重试")

        preset = CLOUD_LIPSYNC_PRESETS.get(quality) or CLOUD_LIPSYNC_PRESETS["api_highspeed_480p"]
        model = preset["model"]
        resolution = preset["resolution"]
        ratio = preset["ratio"]
        # MiniMax H3 V2 支持 4 ~ 15 秒整数时长
        target_dur = int(min(15, max(4, math.ceil(duration_s + 0.35))))

        emotion_cue = {
            "happy": "bright warm smile, lively eyes, gentle cheerful head nods",
            "focused": "attentive thoughtful expression, clear explanatory cadence, slight purposeful nods",
            "surprised": "mildly raised eyebrows, bright curious eyes, engaged expression",
            "sad": "soft empathetic expression, calm gentle gaze, subtle reassuring nod",
            "relaxed": "warm relaxed smile, friendly natural eye contact, effortless poise",
        }.get(emotion, "warm natural smile, gentle eye contact, subtle relaxed head nods")

        clip_id = f"mm_{int(time.time())}_{uuid.uuid4().hex[:6]}"
        aud_ext = "wav" if is_wav else "mp3"
        aud_mime = "audio/wav" if is_wav else "audio/mpeg"

        t0 = time.time()
        with httpx.Client(timeout=180.0) as client:
            anchor_fid = self._ensure_anchor_file_id(client, base, key)
            audio_fid = self._upload_video_input(client, base, key, f"{clip_id}.{aud_ext}", audio_bytes, aud_mime)

            prompt_text = (
                "Static tripod camera, exact same cozy study room and warm lighting as Image 1. "
                f"The young woman in Image 1 speaks warmly, clearly, and naturally directly to the camera with {emotion_cue}, "
                "in exact lip synchronization with Audio 1, natural expressive mouth articulation and gentle eye blinking, "
                "smoothly settling into her calm resting pose at the end."
            )
            payload = {
                "model": model,
                "resolution": resolution,
                "duration": target_dur,
                "ratio": ratio,
                "generate_audio": True,
                "content": [
                    {"type": "text", "text": prompt_text},
                    {"type": "image_url", "image_url": {"url": f"mm_file://{anchor_fid}"}, "role": "reference_image"},
                    {"type": "audio_url", "audio_url": {"url": f"mm_file://{audio_fid}"}, "role": "reference_audio"},
                ],
            }
            r = client.post(
                f"{base}/v2/video_generation",
                headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                json=payload,
            )
            if r.status_code != 200:
                raise RuntimeError(f"MiniMax 视频任务提交失败 ({r.status_code}): {r.text[:350]}")
            resp_json = r.json()
            task_id = str(resp_json.get("task_id") or resp_json.get("id") or "")
            if not task_id:
                raise RuntimeError(f"MiniMax 未返回 task_id: {r.text[:300]}")

            res = self._poll_v2_video_task(client, base, key, task_id, timeout_s=240.0)
            dest = self.clips_dir / f"{clip_id}.mp4"
            with client.stream("GET", res["url"]) as dl:
                dl.raise_for_status()
                with dest.open("wb") as f:
                    for chunk in dl.iter_bytes(65536):
                        f.write(chunk)

        return dest, round(time.time() - t0, 1), f"{model} ({resolution})"

    def list_bgm_tracks(self) -> dict[str, Any]:
        presets: list[dict[str, Any]] = []
        for mood_id, meta in BGM_MOOD_PRESETS.items():
            fp = self.bgm_presets_dir / meta["file"]
            presets.append(
                {
                    "id": mood_id,
                    "label": meta["label"],
                    "desc": meta["desc"],
                    "ready": fp.exists() and fp.stat().st_size > 4096,
                    "url": f"/assets/bgm/presets/{meta['file']}" if fp.exists() else "",
                }
            )

        customs: list[dict[str, Any]] = []
        meta_file = self.bgm_custom_dir / "index.json"
        if meta_file.exists():
            try:
                raw_list = json.loads(meta_file.read_text(encoding="utf-8"))
                if isinstance(raw_list, list):
                    for item in raw_list:
                        fn = item.get("filename") or ""
                        fp = self.bgm_custom_dir / fn
                        if fn and fp.exists():
                            customs.append(
                                {
                                    "id": item.get("id") or fp.stem,
                                    "label": item.get("label") or fp.stem,
                                    "mood": item.get("mood") or "jubensha_gothic",
                                    "engine": item.get("engine") or "MiniMax-H3",
                                    "url": f"/assets/bgm/custom/{fn}",
                                    "created_at": item.get("created_at") or "",
                                }
                            )
            except Exception:
                pass

        return {"presets": presets, "custom": customs[-16:][::-1]}

    def _record_custom_bgm(self, entry: dict[str, Any]) -> None:
        meta_file = self.bgm_custom_dir / "index.json"
        items: list[dict[str, Any]] = []
        if meta_file.exists():
            try:
                old = json.loads(meta_file.read_text(encoding="utf-8"))
                if isinstance(old, list):
                    items = old
            except Exception:
                items = []
        items = [x for x in items if x.get("id") != entry.get("id")]
        items.append(entry)
        items = items[-24:]
        meta_file.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")

    def _try_extract_m4a(self, mp4_path: Path, m4a_path: Path) -> bool:
        ffmpeg_bin = shutil.which("ffmpeg")
        if not ffmpeg_bin:
            return False
        try:
            subprocess.run(
                [ffmpeg_bin, "-y", "-i", str(mp4_path), "-vn", "-c:a", "copy", str(m4a_path)],
                check=True,
                capture_output=True,
                timeout=30,
            )
            return m4a_path.exists() and m4a_path.stat().st_size > 2048
        except Exception:
            return False

    def generate_drama_bgm(
        self,
        topic: str = "",
        style: str = "jubensha",
        title: str = "",
        mood_hint: str = "",
        scene_preset: str = "",
        duration: int = 12,
        force_regenerate: bool = False,
        override_key: str = "",
    ) -> dict[str, Any]:
        """为当前剧本杀/情景短剧在线生成专属立体声氛围 BGM（自动缓存复用）。"""
        mood_id, prompt = build_custom_bgm_prompt(
            topic=topic,
            style=style,
            title=title,
            mood_hint=mood_hint,
            scene_preset=scene_preset,
        )
        cache_seed = f"{style}|{title.strip()}|{topic.strip()[:120]}|{mood_hint.strip()[:80]}|{scene_preset}"
        cache_id = "bgm_" + hashlib.sha1(cache_seed.encode("utf-8")).hexdigest()[:12]

        # 检查本地缓存
        if not force_regenerate:
            for ext in (".mp3", ".m4a", ".mp4"):
                fp = self.bgm_custom_dir / f"{cache_id}{ext}"
                if fp.exists() and fp.stat().st_size > 4096:
                    label = f"🎵 {(title or topic or BGM_MOOD_PRESETS[mood_id]['label'])[:18]} 专属配乐"
                    return {
                        "ok": True,
                        "audio_url": f"/assets/bgm/custom/{fp.name}",
                        "mood": mood_id,
                        "label": label,
                        "engine": "MiniMax AI 缓存",
                        "cached": True,
                        "elapsed_s": 0.0,
                    }

        key = self.get_api_key(override_key)
        base = self.get_base_url()
        if not key:
            preset_meta = BGM_MOOD_PRESETS[mood_id]
            preset_fp = self.bgm_presets_dir / preset_meta["file"]
            if preset_fp.exists():
                return {
                    "ok": True,
                    "audio_url": f"/assets/bgm/presets/{preset_meta['file']}",
                    "mood": mood_id,
                    "label": preset_meta["label"],
                    "engine": "内置 MiniMax 预制氛围",
                    "cached": True,
                    "elapsed_s": 0.0,
                }
            raise RuntimeError("尚未配置 MiniMax API Key")

        t0 = time.time()
        key_fp = hashlib.sha256(key.encode("utf-8")).hexdigest()[:12]
        label = f"🎵 {(title or topic or BGM_MOOD_PRESETS[mood_id]['label'])[:18]} 专属BGM"

        with httpx.Client(timeout=180.0) as client:
            # 1) 优先尝试 MiniMax Music API（兼容老付费音乐权限账号；若返回 2153 则记住并立即走 H3 原生立体声配乐）
            if key_fp not in self._music_api_unsupported_keys:
                try:
                    rm = client.post(
                        f"{base}/v1/music_generation",
                        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                        json={
                            "model": "music-3.0",
                            "prompt": prompt[:1200],
                            "is_instrumental": True,
                            "output_format": "url",
                            "audio_setting": {"sample_rate": 44100, "bitrate": 128000, "format": "mp3"},
                        },
                    )
                    if rm.status_code == 200:
                        mj = rm.json()
                        if mj.get("base_resp", {}).get("status_code") == 0:
                            audio_url = (mj.get("data") or {}).get("audio") or ""
                            if audio_url.startswith("http"):
                                dest = self.bgm_custom_dir / f"{cache_id}.mp3"
                                with client.stream("GET", audio_url) as dl:
                                    dl.raise_for_status()
                                    with dest.open("wb") as f:
                                        for chunk in dl.iter_bytes(65536):
                                            f.write(chunk)
                                self._record_custom_bgm(
                                    {
                                        "id": cache_id,
                                        "filename": dest.name,
                                        "label": label,
                                        "mood": mood_id,
                                        "engine": "MiniMax Music-3.0",
                                        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                                    }
                                )
                                return {
                                    "ok": True,
                                    "audio_url": f"/assets/bgm/custom/{dest.name}",
                                    "mood": mood_id,
                                    "label": label,
                                    "engine": "MiniMax Music-3.0",
                                    "cached": False,
                                    "elapsed_s": round(time.time() - t0, 1),
                                }
                    elif rm.status_code == 410 or "2153" in rm.text:
                        self._music_api_unsupported_keys.add(key_fp)
                except Exception:
                    pass

            # 2) 使用 MiniMax-H3-Lite / H3-Highspeed 生成原生 48kHz/32kHz 立体声电影感氛围配乐
            bgm_model = str(self._config.get("default_bgm_model") or "MiniMax-H3-Lite")
            dur = int(min(15, max(8, duration)))
            payload = {
                "model": bgm_model,
                "resolution": "480P",
                "duration": dur,
                "ratio": "16:9",
                "generate_audio": True,
                "content": [{"type": "text", "text": prompt}],
            }
            rv = client.post(
                f"{base}/v2/video_generation",
                headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                json=payload,
            )
            if rv.status_code != 200:
                raise RuntimeError(f"MiniMax 氛围配乐提交失败 ({rv.status_code}): {rv.text[:300]}")
            task_id = str(rv.json().get("task_id") or rv.json().get("id") or "")
            if not task_id:
                raise RuntimeError("MiniMax 氛围配乐未返回 task_id")

            res = self._poll_v2_video_task(client, base, key, task_id, timeout_s=240.0)
            tmp_mp4 = self.bgm_custom_dir / f"{cache_id}.mp4"
            with client.stream("GET", res["url"]) as dl:
                dl.raise_for_status()
                with tmp_mp4.open("wb") as f:
                    for chunk in dl.iter_bytes(65536):
                        f.write(chunk)

            out_m4a = self.bgm_custom_dir / f"{cache_id}.m4a"
            if self._try_extract_m4a(tmp_mp4, out_m4a):
                try:
                    tmp_mp4.unlink(missing_ok=True)
                except Exception:
                    pass
                final_file = out_m4a
            else:
                final_file = tmp_mp4

            engine_label = f"{bgm_model} 原生立体声配乐"
            self._record_custom_bgm(
                {
                    "id": cache_id,
                    "filename": final_file.name,
                    "label": label,
                    "mood": mood_id,
                    "engine": engine_label,
                    "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                }
            )
            return {
                "ok": True,
                "audio_url": f"/assets/bgm/custom/{final_file.name}",
                "mood": mood_id,
                "label": label,
                "engine": engine_label,
                "cached": False,
                "elapsed_s": round(time.time() - t0, 1),
            }
