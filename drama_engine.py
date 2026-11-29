"""
3D 情景短剧 & 沉浸式剧本杀编剧与导演流式引擎（drama_engine.py）

核心能力：
1. 深度剧本杀（Jubensha）引擎：支持 DM 主持旁白、案件卷宗、角色公开身份/不在场证明/隐藏秘密、
   贯穿全剧的一致性真相（secret_truth）、逐幕搜证线索卡（clue）、互相盘问指认（accuse_id）与终幕复盘揭晓。
2. 全风格情景短剧 + 自推进模式（Auto-Advance）：按幕次阶段（act_round / total_rounds）自动推进剧情起承转合，
   支持玩家随时插话、追问线索、指认凶手或下达导演加戏指令无缝接管。
3. 高鲁棒流式 NDJSON 解析器：支持逐行自愈、多行 JSON 兼容、非法内嵌引号自动修复与正则保底提取；
   严格区分「本地大模型真正离线」与「模型在线但输出格式异常」，绝不误报模型离线。
"""

from __future__ import annotations

import json
import re
import time
from typing import Any, AsyncIterator, Callable

import httpx

from group_chat import VALID_EMOTIONS, VALID_GESTURES, _strip_speaker_prefix
from minimax_cloud import BGM_MOOD_PRESETS, choose_bgm_mood

NARRATOR_VOICE = "zh-CN-YunjianNeural"
NARRATOR_RATE = "-3%"
NARRATOR_PITCH = "-3Hz"
NARRATOR_COLOR = "#fbbf24"

DRAMA_STYLES: dict[str, dict[str, str]] = {
    "jubensha": {
        "label": "🔍 剧本杀推理",
        "guide": (
            "沉浸式本格剧本杀：全员各有剧中身份、不在场证明、利益动机与不可告人的小秘密，且在场恰好有一位真凶（终幕前绝不直接自爆）。"
            "对话充满试探、隐瞒、质证时间线漏洞、曝光物证线索、甩锅拉盟友与高能反转，宛如一场真实的桌游剧本杀现场！"
        ),
    },
    "suspense": {
        "label": "🕵️ 悬疑反转",
        "guide": "层层递进、互相试探与怀疑，留足悬念与误导线索，最后来一记令人拍案叫绝的脑洞反转。",
    },
    "comedy": {
        "label": "😂 轻松喜剧",
        "guide": "节奏明快、反转好笑、人物性格反差大，抖包袱自然接地气，结局出人意料又温暖好笑。",
    },
    "workplace": {
        "label": "💼 职场吐槽",
        "guide": "贴近真实职场日常（加班、甩锅、改需求、突发汇报），金句密集、吐槽犀利又带点默契反杀。",
    },
    "warm": {
        "label": "💛 温暖治愈",
        "guide": "从生活里的小误会或小委屈切入，细腻真挚、层层破冰，最后收束到戳心窝的暖意和解。",
    },
    "romance": {
        "label": "💘 心动情感",
        "guide": "暗戳戳的拉扯、嘴硬心软、助攻神补刀与甜度爆表的反转瞬间，既有心跳感又有喜剧火花。",
    },
    "scifi": {
        "label": "🚀 科幻脑洞",
        "guide": "把离谱科幻设定（穿越、时间循环、AI觉醒、外星来客）塞进日常客厅，一本正经地胡说八道又逻辑自洽。",
    },
}

DRAMA_LENGTH_BEATS: dict[str, tuple[int, int]] = {
    "short": (6, 8),
    "medium": (8, 11),
    "long": (11, 14),
}

# 允许导演为单角色按剧情触发的 3D .vrma 全身动作（均与 assets/vrma 下文件一一对应）
DRAMA_MOTION_MAP: dict[str, dict[str, str]] = {
    "Greeting": {"file": "Greeting.vrma", "label": "热情挥手"},
    "Bow": {"file": "Bow.vrma", "label": "郑重鞠躬"},
    "Clapping": {"file": "Clapping.vrma", "label": "鼓掌喝彩"},
    "Surprised": {"file": "Surprised.vrma", "label": "惊吓后仰"},
    "Thinking": {"file": "Thinking.vrma", "label": "沉思踱步"},
    "Blush": {"file": "Blush.vrma", "label": "害羞脸红"},
    "Jump": {"file": "Jump.vrma", "label": "兴奋跳起"},
    "PeaceSign": {"file": "PeaceSign.vrma", "label": "得意比耶"},
    "Drink_Tea": {"file": "Drink_Tea.vrma", "label": "淡定喝茶"},
    "Stretch": {"file": "Stretch.vrma", "label": "伸懒腰"},
    "LookAround": {"file": "LookAround.vrma", "label": "四处张望"},
    "Spin": {"file": "Spin.vrma", "label": "华丽转身"},
    "Dance": {"file": "Dance.vrma", "label": "开心起舞"},
    "Goodbye": {"file": "Goodbye.vrma", "label": "挥手告别"},
    "Relax": {"file": "Relax.vrma", "label": "放松摊手"},
    "Sleepy": {"file": "Sleepy.vrma", "label": "困倦打哈欠"},
    "ModelPose": {"file": "ModelPose.vrma", "label": "摆酷造型"},
}

DRAMA_MOTION_LOOKUP: dict[str, str] = {}
for _k, _meta in DRAMA_MOTION_MAP.items():
    DRAMA_MOTION_LOOKUP[_k.lower()] = _k
    DRAMA_MOTION_LOOKUP[_meta["file"].lower()] = _k
    DRAMA_MOTION_LOOKUP[_meta["label"]] = _k

VALID_CAMERAS = {"wide", "closeup", "two_shot", "reaction"}
VALID_SCENES = {"living_day", "living_evening", "studio"}
VALID_PHASES = {"intro", "search", "interrogate", "confront", "vote", "reveal"}

DRAMA_PRESETS: list[dict[str, str]] = [
    {
        "id": "castle_murder",
        "icon": "🏰",
        "label": "雾夜古堡密室案",
        "style": "jubensha",
        "scene_preset": "living_evening",
        "posture": "sofa",
        "topic": "暴雨夜与外界失联的古堡庄园里，老爵士在反锁的书房内离奇昏迷，桌上遗嘱不翼而飞，壁炉边只剩半张烧焦信纸与停在23点15分的怀表，在场众人各怀鬼胎，全员展开剧本杀推理查出真凶。",
    },
    {
        "id": "midnight_train",
        "icon": "🚂",
        "label": "午夜列车失窃案",
        "style": "jubensha",
        "scene_preset": "living_evening",
        "posture": "sofa",
        "topic": "开往雪山的午夜特快突然停电十分钟，复电后价值连城的蓝钻项链在众人眼前离奇失踪，车厢门从内侧反锁，地毯上留有一枚刻字袖扣与半杯加料红茶，全员互相盘问寻找真凶。",
    },
    {
        "id": "will_mystery",
        "icon": "🕯️",
        "label": "豪门遗嘱迷局",
        "style": "jubensha",
        "scene_preset": "living_evening",
        "posture": "stand",
        "topic": "豪门家主生前临时修改遗嘱，原定今晚在客厅当众宣读唯一继承人，却在开箱前夕突发毒茶风波，在场每个人都有完美不在场证明，也各自藏着不敢公开的致命秘密。",
    },
    {
        "id": "cake_mystery",
        "icon": "🍰",
        "label": "客厅蛋糕失踪案(欢乐本)",
        "style": "jubensha",
        "scene_preset": "living_evening",
        "posture": "sofa",
        "topic": "合租客厅冰箱里那块写着绝对不许吃的限量草莓蛋糕离奇消失，桌上只留下一把沾着奶油的银勺和半张外卖小票，全员用硬核剧本杀的方式一本正经互相盘问推理真凶。",
    },
    {
        "id": "ppt_midnight",
        "icon": "💼",
        "label": "深夜改PPT乌龙",
        "style": "workplace",
        "scene_preset": "living_evening",
        "posture": "stand",
        "topic": "距离明天大客户提案只剩三小时，大家突然发现最终版PPT被覆盖成了三个月前的草稿，而唯一记得密码的人好像睡着了。",
    },
    {
        "id": "time_phone",
        "icon": "🚀",
        "label": "穿越推销智能手机",
        "style": "scifi",
        "scene_preset": "studio",
        "posture": "stand",
        "topic": "一位来自2099年的时间旅人误闯今天这间客厅，试图说服大家交出一部普通旧手机来拯救未来世界，却被当成了推销员。",
    },
    {
        "id": "surprise_birthday",
        "icon": "🎂",
        "label": "差点穿帮的惊喜派对",
        "style": "warm",
        "scene_preset": "living_day",
        "posture": "stand",
        "topic": "大家偷偷在客厅策划惊喜生日派对，寿星却提前半小时推门回家，众人手忙脚乱圆谎，最后误打误撞变成最暖心的告白。",
    },
    {
        "id": "lottery_split",
        "icon": "😂",
        "label": "中奖一千万怎么分",
        "style": "comedy",
        "scene_preset": "living_day",
        "posture": "sofa",
        "topic": "大家合买的一张彩票似乎中了一千万，还没兑奖就已经在客厅争论起辞职、环游世界和怎么分钱，结果最后仔细一看开奖号码……",
    },
]


def _normalize_motion(raw_motion: Any) -> tuple[str, str, str]:
    """返回 (motion_key, motion_url, motion_label)，不合法则返回空三元组。"""
    s = str(raw_motion or "").strip()
    if not s or s.lower() in ("none", "null", "无", "-"):
        return "", "", ""
    key = DRAMA_MOTION_LOOKUP.get(s.lower()) or DRAMA_MOTION_LOOKUP.get(s)
    if not key:
        stem = s.split("/")[-1].replace(".vrma", "").strip().lower()
        key = DRAMA_MOTION_LOOKUP.get(stem)
    if not key:
        return "", "", ""
    meta = DRAMA_MOTION_MAP[key]
    return key, f"/assets/vrma/{meta['file']}", meta["label"]


def _repair_unescaped_quotes(raw: str) -> str:
    """修复大模型在 JSON 字符串值内部误写未转义英文双引号的问题（例如 "line":"他说"不可能""）。"""
    out: list[str] = []
    in_str = False
    esc = False
    n = len(raw)
    for i, ch in enumerate(raw):
        if not in_str:
            out.append(ch)
            if ch == '"':
                in_str = True
            continue

        if esc:
            out.append(ch)
            esc = False
            continue
        if ch == "\\":
            out.append(ch)
            esc = True
            continue
        if ch == '"':
            # 查看后面第一个非空白字符：若不是 JSON 结构分隔符（: , } ]），说明这是值内部未转义引号
            j = i + 1
            while j < n and raw[j] in " \t\r\n":
                j += 1
            nxt = raw[j] if j < n else ""
            if nxt in (",", "}", "]", ":", ""):
                out.append('"')
                in_str = False
            else:
                out.append("「")
            continue
        out.append(ch)
    return "".join(out)


def _regex_extract_beat_dict(raw_obj: str) -> dict[str, Any] | None:
    """当某一行 JSON 仍有语法残缺但明显包含台词字段时，用正则兜底抢救该拍，绝不轻易丢戏。"""
    if '"line"' not in raw_obj and '"text"' not in raw_obj:
        return None

    def _grab_str(key: str) -> str:
        m = re.search(rf'"{key}"\s*:\s*"((?:\\.|[^"\\])*)"', raw_obj)
        if m:
            try:
                return json.loads(f'"{m.group(1)}"')
            except Exception:
                return m.group(1)
        # 容忍内部引号导致的截断：匹配到下一个 ,"key":
        m2 = re.search(rf'"{key}"\s*:\s*"(.*?)"\s*(?:,\s*"[a-zA-Z_]+"|\}})', raw_obj, flags=re.S)
        return m2.group(1).strip() if m2 else ""

    line = _grab_str("line") or _grab_str("text")
    if not line:
        return None

    obj: dict[str, Any] = {
        "kind": "beat",
        "act": _grab_str("act"),
        "phase": _grab_str("phase"),
        "type": _grab_str("type") or "dialogue",
        "speaker_id": _grab_str("speaker_id"),
        "target_id": _grab_str("target_id") or _grab_str("target"),
        "line": line,
        "direction": _grab_str("direction") or _grab_str("stage_direction"),
        "emotion": _grab_str("emotion"),
        "gesture": _grab_str("gesture"),
        "motion": _grab_str("motion"),
        "camera": _grab_str("camera"),
        "accuse_id": _grab_str("accuse_id"),
    }
    m_clue = re.search(r'"clue"\s*:\s*(\{[^{}]*\})', raw_obj)
    if m_clue:
        try:
            obj["clue"] = json.loads(re.sub(r",\s*([}\]])", r"\1", _repair_unescaped_quotes(m_clue.group(1))))
        except Exception:
            pass
    return obj


def _robust_parse_json_dict(raw_obj: str) -> dict[str, Any] | None:
    s = (raw_obj or "").strip()
    if not s:
        return None
    s = re.sub(r"^```(?:json|ndjson)?\s*", "", s, flags=re.I)
    s = re.sub(r"\s*```$", "", s)
    s = s.strip().rstrip(",")
    if not s.startswith("{"):
        first = s.find("{")
        if first == -1:
            return None
        s = s[first:]

    candidates = [s]
    no_trail = re.sub(r",\s*([}\]])", r"\1", s)
    if no_trail != s:
        candidates.append(no_trail)

    repaired = re.sub(r",\s*([}\]])", r"\1", _repair_unescaped_quotes(s))
    if repaired not in candidates:
        candidates.append(repaired)

    # 尝试自动补全末尾缺失的 }
    for base in list(candidates):
        diff = base.count("{") - base.count("}")
        if 0 < diff <= 3:
            candidates.append(base + ("}" * diff))

    for cand in candidates:
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict):
                return obj
        except Exception:
            continue

    return _regex_extract_beat_dict(s)


class _IncrementalJsonExtractor:
    """
    面向本地大模型的超强流式 NDJSON 提取器：
    1. 自动忽略 <think>...</think> 块、Markdown 代码围栏与行首编号。
    2. 优先逐行解析 NDJSON，单行损坏绝不污染后续行！
    3. 同时兼容多行格式化 JSON 对象与单一大 JSON，损坏行自动调用引号修复与正则抢救。
    """

    _NEW_OBJ_HEAD_RE = re.compile(
        r'^\s*(?:[-*]\s+|\d+\.\s+)?\{\s*"(?:kind|act|type|speaker_id|title|beats|meta|phase|line)"\s*:'
    )

    def __init__(self) -> None:
        self._in_think = False
        self._think_buf = ""
        self._line_buf = ""
        self._multi_buf = ""

    def feed(self, chunk: str) -> list[dict[str, Any]]:
        visible = self._strip_think(chunk)
        found: list[dict[str, Any]] = []
        self._line_buf += visible
        while "\n" in self._line_buf:
            line, self._line_buf = self._line_buf.split("\n", 1)
            found.extend(self._process_line(line))
        return found

    def flush(self) -> list[dict[str, Any]]:
        found: list[dict[str, Any]] = []
        if self._think_buf and not self._in_think:
            rem = self._think_buf
            self._think_buf = ""
            found.extend(self.feed(rem))
        if self._line_buf.strip():
            rem_line = self._line_buf
            self._line_buf = ""
            found.extend(self._process_line(rem_line))
        if self._multi_buf.strip():
            obj = _robust_parse_json_dict(self._multi_buf)
            self._multi_buf = ""
            if isinstance(obj, dict):
                found.append(obj)
        return found

    def _process_line(self, raw_line: str) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        line = raw_line.strip()
        if not line or line.startswith("```"):
            return out
        # 去除列表前缀如 "1. {" 或 "- {"
        line = re.sub(r"^(?:[-*•]\s+|\d+[.)、]\s+)", "", line).strip()
        if not line:
            return out

        # 场景 1：单行完整 JSON 对象（最常见 NDJSON 路径）
        if not self._multi_buf:
            if line.startswith("{") and line.rstrip(",").endswith("}"):
                obj = _robust_parse_json_dict(line)
                if isinstance(obj, dict):
                    out.append(obj)
                    return out
            # 可能是单行但漏写了末尾 }，或者开始了一个多行 JSON
            if "{" in line:
                self._multi_buf = line[line.find("{") :]
                if self._multi_buf.count("{") <= self._multi_buf.count("}"):
                    obj = _robust_parse_json_dict(self._multi_buf)
                    if isinstance(obj, dict):
                        self._multi_buf = ""
                        out.append(obj)
            return out

        # 场景 2：已有未闭合多行缓存，但当前新行明显是一个全新的 NDJSON 对象 -> 立即自愈冲刷旧缓存！
        if self._NEW_OBJ_HEAD_RE.match(line):
            prev_obj = _robust_parse_json_dict(self._multi_buf)
            if isinstance(prev_obj, dict):
                out.append(prev_obj)
            self._multi_buf = ""
            return out + self._process_line(line)

        self._multi_buf += "\n" + line
        if self._multi_buf.count("{") <= self._multi_buf.count("}"):
            obj = _robust_parse_json_dict(self._multi_buf)
            if isinstance(obj, dict):
                self._multi_buf = ""
                out.append(obj)
            elif len(self._multi_buf) > 4000:
                self._multi_buf = ""
        elif len(self._multi_buf) > 4000:
            prev_obj = _robust_parse_json_dict(self._multi_buf)
            if isinstance(prev_obj, dict):
                out.append(prev_obj)
            self._multi_buf = ""
        return out

    def _strip_think(self, delta: str) -> str:
        chunk_text = self._think_buf + delta
        self._think_buf = ""
        out_parts: list[str] = []
        while chunk_text:
            if self._in_think:
                end_idx = chunk_text.find("</think>")
                if end_idx != -1:
                    self._in_think = False
                    chunk_text = chunk_text[end_idx + len("</think>") :]
                else:
                    keep = 0
                    for k in range(1, min(len("</think>"), len(chunk_text)) + 1):
                        if "</think>".startswith(chunk_text[-k:]):
                            keep = k
                    self._think_buf = chunk_text[-keep:] if keep else ""
                    chunk_text = ""
            else:
                start_idx = chunk_text.find("<think>")
                if start_idx != -1:
                    if start_idx > 0:
                        out_parts.append(chunk_text[:start_idx])
                    self._in_think = True
                    chunk_text = chunk_text[start_idx + len("<think>") :]
                else:
                    keep = 0
                    for k in range(1, min(len("<think>"), len(chunk_text)) + 1):
                        if "<think>".startswith(chunk_text[-k:]):
                            keep = k
                    if keep:
                        if len(chunk_text) > keep:
                            out_parts.append(chunk_text[:-keep])
                        self._think_buf = chunk_text[-keep:]
                    else:
                        out_parts.append(chunk_text)
                    chunk_text = ""
        return "".join(out_parts)


def _recover_objects_from_raw_text(raw_text: str) -> list[dict[str, Any]]:
    """当流式提取不足时，对完整原始文本做一次暴力对象切片与逐行抢救。"""
    cleaned = re.sub(r"<think>[\s\S]*?</think>", "", raw_text or "").strip()
    if not cleaned:
        return []
    found: list[dict[str, Any]] = []
    # 1. 尝试整体当作 JSON 对象或数组解析
    try:
        whole = json.loads(re.sub(r"^```(?:json)?\s*|\s*```$", "", cleaned, flags=re.I))
        if isinstance(whole, dict):
            return [whole]
        if isinstance(whole, list):
            return [x for x in whole if isinstance(x, dict)]
    except Exception:
        pass
    # 2. 按包含 "kind" 或 "line" 的行逐行抢救
    for ln in cleaned.splitlines():
        ln = ln.strip()
        if "{" in ln and ('"line"' in ln or '"text"' in ln or '"title"' in ln or '"kind"' in ln):
            obj = _robust_parse_json_dict(ln)
            if isinstance(obj, dict):
                found.append(obj)
    return found


def _pick_default_scene(topic: str, style: str, requested_scene: str) -> str:
    if requested_scene in VALID_SCENES:
        return requested_scene
    t = topic or ""
    if style in ("jubensha", "suspense", "romance"):
        return "living_evening"
    if any(k in t for k in ("深夜", "夜晚", "晚上", "凌晨", "烛光", "古堡", "密室", "凶手", "悬疑", "失踪", "表白", "心动", "遗嘱", "列车")):
        return "living_evening"
    if style == "scifi" or any(k in t for k in ("舞台", "发布会", "脱口秀", "太空", "穿越", "辩论", "演播")):
        return "studio"
    return "living_day"


def _resolve_stage_blueprint(
    *,
    is_jubensha: bool,
    act_round: int,
    total_rounds: int,
    accused_id: str,
    force_reveal: bool,
    is_solo_actor: bool = False,
) -> dict[str, Any]:
    """根据当前幕次与剧本杀阶段生成导演推进指令，支持 1~30 幕长本、无限自推进与终幕后动态加幕。"""
    r = max(1, int(act_round or 1))
    tot = max(0, int(total_rounds or 0))
    is_post_finale_extra = bool(tot > 0 and r > tot and not force_reveal and not accused_id)
    is_finale = bool(force_reveal or accused_id or (tot > 0 and r == tot))

    if not is_jubensha:
        if r == 1:
            return {
                "phase": "intro",
                "stage_label": "第一幕 · 开场入戏",
                "is_finale": False,
                "instruction": "迅速建立情景冲突与人物反差，抛出悬念或包袱，埋下后续可续演的钩子。",
            }
        if is_finale:
            return {
                "phase": "reveal",
                "stage_label": f"第{r}幕(终幕) · 高潮收场",
                "is_finale": True,
                "instruction": "把前文所有伏笔与冲突推向最高潮，来一记出人意料的精彩反转并圆满收束全剧！",
            }
        if is_post_finale_extra:
            return {
                "phase": "confront",
                "stage_label": f"第{r}幕 · 番外加演",
                "is_finale": False,
                "instruction": "承接正片结局开启精彩番外篇！抛出一个意想不到的新彩蛋、新来客或后续风波，把笑点或悬念再度拉满！",
            }
        non_jb_cycle = [
            ("confront", "冲突升级", "承接上一幕悬念，激化人物分歧与立场碰撞，制造出人意料的戏剧小转折！"),
            ("interrogate", "秘密暴露", "抖出一个让人措手不及的隐藏信息或反转真相，让角色们手忙脚乱互相接梗！"),
            ("confront", "意外插曲", "引入新的突发状况或意外访客/物品，把局面推向更热闹更离谱的新高度！"),
            ("vote", "终极博弈", "把前文所有伏笔与矛盾集中摊牌，让角色做出关键选择，为终幕大高潮蓄力！"),
        ]
        ph, title_tag, desc = non_jb_cycle[(r - 2) % len(non_jb_cycle)]
        return {
            "phase": ph,
            "stage_label": f"第{r}幕 · {title_tag}",
            "is_finale": False,
            "instruction": desc,
        }

    # --- 沉浸式剧本杀分幕引擎（兼容单人独角戏与多人大本、1~30 幕与无限推进） ---
    solo_hint = (
        "（当前为单人 1v1 沉浸模式：由 DM 与这位唯一登场角色直接向侦探玩家飙戏、步步博弈，不要凭空编造其他未上台说话人。）"
        if is_solo_actor
        else ""
    )

    if force_reveal or accused_id:
        return {
            "phase": "reveal",
            "stage_label": f"第{r}幕(终幕) · 真相大白与复盘",
            "is_finale": True,
            "instruction": (
                "现在进入【终幕·指认与真相揭晓】！DM（旁白）先回应侦探（玩家）的指认或总结全场投票，"
                "然后抛出决定性铁证锁定唯一真凶；真凶从最后狡辩到彻底破防自白完整作案动机与手法；"
                "其余角色依次揭晓自己一直隐瞒的小秘密，DM 给出精彩复盘结案陈词！" + solo_hint
            ),
        }

    if is_post_finale_extra:
        return {
            "phase": "confront",
            "stage_label": f"第{r}幕 · 隐藏番外与幕后反转",
            "is_finale": False,
            "instruction": (
                "正片虽已结案，但现场突然发现一封新的密信/隐藏暗格！进入【加幕番外·幕后黑手篇】，"
                "抛出 1~2 条颠覆性的新物证（带 clue 字段），揭开案中案或幕后推手的新悬念！" + solo_hint
            ),
        }

    if tot == 1:
        return {
            "phase": "reveal",
            "stage_label": "全本 · 案件到真相",
            "is_finale": True,
            "instruction": "在一幕内紧凑演完「案发介绍 → 搜证曝光2条线索 → 互相质证 → 真凶破防与真相揭晓」完整剧本杀闭环！" + solo_hint,
        }

    if tot == 2:
        if r == 1:
            return {
                "phase": "search",
                "stage_label": "第一幕 · 案发与搜证",
                "is_finale": False,
                "instruction": "DM 还原案发现场，角色交代身份与不在场证明，随后曝光 2 条关键物证线索（附带 clue 字段）并展开第一轮质疑，暂不揭晓真凶！" + solo_hint,
            }
        return {
            "phase": "reveal",
            "stage_label": "第二幕(终幕) · 对质与揭晓",
            "is_finale": True,
            "instruction": "抛出最后一条决定性铁证（clue），激烈对质拆穿真凶不在场证明，最终真凶自白、秘密曝光、DM 复盘结案！" + solo_hint,
        }

    if tot == 3:
        if r == 1:
            return {
                "phase": "intro",
                "stage_label": "第一幕 · 案发现场与亮明身份",
                "is_finale": False,
                "instruction": "DM 营造悬疑氛围交代案发现场，角色依次亮出剧中身份与不在场证明，并抛出 1~2 条初始现场物证（clue 字段），互相试探但暂不揭晓真凶！" + solo_hint,
            }
        if r == 2:
            return {
                "phase": "interrogate",
                "stage_label": "第二幕 · 深入搜证与秘密撕破",
                "is_finale": False,
                "instruction": "曝光 2 条劲爆新线索（clue 字段），当场撕破隐藏秘密、推翻看似完美的不在场证明，让嫌疑重心发生大反转，并在幕尾引导指认（accuse_id）！" + solo_hint,
            }
        return {
            "phase": "reveal",
            "stage_label": "第三幕(终幕) · 终极指认与真相复盘",
            "is_finale": True,
            "instruction": "抛出致命决定性铁证（clue 字段），全员投票指认，随后真凶情绪崩溃自白完整作案手法与动机，其余角色坦白秘密，DM 做出精彩结案复盘！" + solo_hint,
        }

    # 4 ~ 30 幕中长篇标准/硬核/史诗剧本杀（及 tot==0 无限自推进）
    if r == 1:
        return {
            "phase": "intro",
            "stage_label": "第一幕 · 案发现场与亮明身份",
            "is_finale": False,
            "instruction": "DM（旁白）渲染沉浸式案发现场与死因/失窃细节；角色依次亮出剧中身份、与案件关系和不在场证明；同步抛出 1~2 条现场初步物证（clue 字段），埋下猜疑火种！绝对不要揭晓真凶！" + solo_hint,
        }
    if r == 2:
        return {
            "phase": "search",
            "stage_label": "第二幕 · 首轮搜证与线索曝光",
            "is_finale": False,
            "instruction": "进入【首轮搜证环节】！抛出 2 条全新的房间/随身物证线索（必须带 clue 字段），矛头先引向最具迷惑性的嫌疑方向，围绕时间线细节激烈盘问与辩解！绝不提前揭晓真凶！" + solo_hint,
        }
    if r == 3:
        return {
            "phase": "interrogate",
            "stage_label": "第三幕 · 秘密曝光与嫌疑反转",
            "is_finale": False,
            "instruction": "进入【深挖盘问环节】！曝光 1~2 条颠覆认知的新物证（带 clue 字段），当场撕破某位角色不敢说的秘密，推翻之前的错误推理，让嫌疑重心出现大反转！" + solo_hint,
        }
    if is_finale:
        return {
            "phase": "reveal",
            "stage_label": f"第{r}幕(终幕) · 真相大白与全员复盘",
            "is_finale": True,
            "instruction": "进入【终幕·真相揭晓与复盘】！抛出最后一块拼图锁定唯一真凶（严格与设定真凶一致），真凶先狡辩再彻底破防自白动机与作案手法，其余角色也坦白隐藏秘密，DM 给出电影感结案复盘！" + solo_hint,
        }
    if tot > 0 and r == tot - 1:
        return {
            "phase": "vote",
            "stage_label": f"第{r}幕 · 终极对质与全员投凶",
            "is_finale": False,
            "instruction": "进入【终极对质与投票环节】！抛出最致命的决定性新线索（带 clue 字段），真凶与众人激烈舌战甩锅，每位角色明确表态自己指认谁是真凶（填写 accuse_id）并陈述理由，把悬念推至顶点等待终幕揭晓！" + solo_hint,
        }

    # 第 4 幕起至倒数第 2 幕（支持 6/7/8/10/12/20+ 幕长本循环升级，每一幕都有全新节奏与钩子）
    mid_milestones = [
        (
            "search",
            "二次深度搜证与密室勘查",
            "进入【二次深度搜证】！发现此前遗漏的暗格/夹层/电子记录，抛出 2 条高含金量新物证（带 clue 字段），直指作案机关或时间差盲区，暂不揭晓终极真凶！",
        ),
        (
            "confront",
            "人物关系网与暗中结盟曝光",
            "进入【关系网撕裂环节】！曝光一段隐藏的利益交易、旧日恩怨或秘密同盟（带 1~2 条 clue），让原本互相维护的人当场反目甩锅、互相指认（填写 accuse_id）！",
        ),
        (
            "interrogate",
            "突发变故与第二现场疑云",
            "进入【突发变故环节】！现场突然出现新的异常动静、失踪物件或匿名纸条（带 1~2 条 clue），打破原有推理平衡，逼出角色更多真实心理破绽！",
        ),
        (
            "search",
            "物证交叉比对与手法推演",
            "进入【手法还原推演】！串联已曝光的多条线索做交叉比对，抛出 1~2 条验证作案手法的关键细节线索（带 clue），排除误导性红鲱鱼，逐步逼近核心真相！",
        ),
        (
            "confront",
            "关键证词翻供与连环反转",
            "进入【连环反转对质】！有人迫于证据压力当场推翻先前口供、爆出案发当晚真正的目击画面（带 1~2 条 clue），引发激烈辩论与嫌疑大洗牌（填写 accuse_id）！",
        ),
        (
            "interrogate",
            "心理防线逼问与动机深挖",
            "进入【心理攻防环节】！针对每个人的致命动机与时间线空白发起连续追问，抛出 1~2 条直击要害的新证据（带 clue），让真凶开始露出细微慌乱但仍顽强伪装！",
        ),
    ]
    m_phase, m_title, m_desc = mid_milestones[(r - 4) % len(mid_milestones)]
    return {
        "phase": m_phase,
        "stage_label": f"第{r}幕 · {m_title}",
        "is_finale": False,
        "instruction": m_desc + solo_hint,
    }


def _normalize_players(raw_players: list[dict[str, Any]] | None) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    if not isinstance(raw_players, list):
        return out
    seen: set[str] = set()
    for idx, item in enumerate(raw_players[:8]):
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()[:16]
        if not name:
            continue
        key = name.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append({
            "id": str(item.get("id") or f"player_{idx + 1}").strip()[:24],
            "name": name,
            "role": str(item.get("role") or "特邀侦探").strip()[:18],
        })
    return out


def _normalize_meta(
    raw_meta: dict[str, Any],
    *,
    topic: str,
    style: str,
    requested_scene: str,
    requested_posture: str,
    active_chars: list[dict[str, Any]],
    previous_meta: dict[str, Any] | None = None,
    stage_info: dict[str, Any] | None = None,
    act_round: int = 1,
    total_rounds: int = 0,
    players: list[dict[str, str]] | None = None,
) -> dict[str, Any]:
    prev = previous_meta or {}
    is_jubensha = style == "jubensha" or bool(prev.get("is_jubensha"))

    title = str(raw_meta.get("title") or prev.get("title") or "").strip()[:28]
    if not title:
        short_topic = re.sub(r"[，。！？,.!?\s]+", "", topic)[:12] or ("雾夜迷案" if is_jubensha else "客厅奇遇")
        title = f"《{short_topic}》"
    elif not (title.startswith("《") and title.endswith("》")):
        title = f"《{title.strip('《》')}》"

    logline = (
        str(raw_meta.get("logline") or prev.get("logline") or "").strip()[:100]
        or f"围绕「{topic[:42]}」展开的实时 3D 互动演出。"
    )
    case_brief = str(raw_meta.get("case_brief") or prev.get("case_brief") or "").strip()[:180]
    if is_jubensha and not case_brief:
        case_brief = topic[:140]

    scene = str(raw_meta.get("scene_preset") or prev.get("scene_preset") or "").strip()
    if requested_scene in VALID_SCENES:
        scene = requested_scene
    elif scene not in VALID_SCENES:
        scene = _pick_default_scene(topic, style, "auto")

    posture = str(raw_meta.get("posture") or prev.get("posture") or "").strip().lower()
    if requested_posture in ("stand", "sofa"):
        posture = requested_posture
    elif posture not in ("stand", "sofa"):
        posture = "sofa" if scene != "studio" and style in ("jubensha", "warm", "romance", "suspense") else "stand"

    raw_cast = raw_meta.get("cast") if isinstance(raw_meta.get("cast"), dict) else {}
    prev_cast = prev.get("cast") if isinstance(prev.get("cast"), dict) else {}
    by_id = {c["id"]: c for c in active_chars}
    by_name = {c["name"]: c["id"] for c in active_chars}

    cast: dict[str, dict[str, str]] = {}
    for ch in active_chars:
        cid = ch["id"]
        rc = raw_cast.get(cid) if isinstance(raw_cast.get(cid), dict) else {}
        pc = prev_cast.get(cid) if isinstance(prev_cast.get(cid), dict) else {}
        cast[cid] = {
            "id": cid,
            "name": ch["name"],
            "color": ch["color"],
            "drama_role": str(rc.get("drama_role") or pc.get("drama_role") or ch.get("role") or "主演").strip()[:16],
            "motivation": str(rc.get("motivation") or pc.get("motivation") or "").strip()[:48],
            "alibi": str(rc.get("alibi") or pc.get("alibi") or "").strip()[:48],
            "secret": str(rc.get("secret") or pc.get("secret") or "").strip()[:60],
            "badge": str(rc.get("badge") or pc.get("badge") or rc.get("drama_role") or "就位").strip()[:8],
        }

    # 剧本杀隐藏真相（保持跨幕一致性：一旦首幕锁定真凶，后续各幕绝不改凶手！）
    secret_truth: dict[str, str] | None = None
    if is_jubensha:
        prev_st = prev.get("secret_truth") if isinstance(prev.get("secret_truth"), dict) else None
        raw_st = raw_meta.get("secret_truth") if isinstance(raw_meta.get("secret_truth"), dict) else {}
        src_st = prev_st if (prev_st and prev_st.get("culprit_id") in by_id) else raw_st
        culprit_id = str(src_st.get("culprit_id") or "").strip()
        if culprit_id in by_name:
            culprit_id = by_name[culprit_id]
        if culprit_id not in by_id:
            culprit_id = active_chars[min(1, len(active_chars) - 1)]["id"]
        secret_truth = {
            "culprit_id": culprit_id,
            "culprit_name": by_id[culprit_id]["name"],
            "culprit_role": cast[culprit_id]["drama_role"],
            "motive": str(src_st.get("motive") or raw_st.get("motive") or "隐藏的利益纠葛与旧怨").strip()[:80],
            "method": str(src_st.get("method") or raw_st.get("method") or "利用时间差与机关制造不在场证明").strip()[:100],
            "twist": str(src_st.get("twist") or raw_st.get("twist") or "看似最清白的人其实早就调换了关键证物").strip()[:90],
        }

    st_info = stage_info or {}
    bgm_mood = choose_bgm_mood(style=style, topic=topic, title=title, scene_preset=scene)
    bgm_meta = BGM_MOOD_PRESETS.get(bgm_mood) or BGM_MOOD_PRESETS["jubensha_gothic"]
    return {
        "title": title,
        "logline": logline,
        "case_brief": case_brief,
        "is_jubensha": is_jubensha,
        "style": style,
        "style_label": DRAMA_STYLES.get(style, DRAMA_STYLES["comedy"])["label"],
        "scene_preset": scene,
        "posture": posture,
        "bgm_mood": bgm_mood,
        "bgm_label": bgm_meta["label"],
        "bgm_url": f"/assets/bgm/presets/{bgm_meta['file']}",
        "cast": cast,
        "players": players or [],
        "cast_mode": "solo" if len(active_chars) == 1 else "multi",
        "actor_count": len(active_chars),
        "secret_truth": secret_truth,
        "stage_label": str(st_info.get("stage_label") or ""),
        "phase": str(st_info.get("phase") or ""),
        "act_round": act_round,
        "total_rounds": total_rounds,
        "is_finale": bool(st_info.get("is_finale", False)),
    }


def _normalize_clue(
    raw_clue: Any,
    *,
    beat_index: int,
    by_id: dict[str, dict[str, Any]],
    by_name: dict[str, str],
) -> dict[str, str] | None:
    if not isinstance(raw_clue, dict):
        return None
    title = str(raw_clue.get("title") or raw_clue.get("name") or "").strip()[:24]
    detail = str(raw_clue.get("detail") or raw_clue.get("desc") or raw_clue.get("content") or "").strip()[:90]
    if not title and not detail:
        return None
    if not title:
        title = detail[:12]
    sid = str(raw_clue.get("suspect_id") or "").strip()
    if sid in by_name:
        sid = by_name[sid]
    if sid not in by_id:
        sid = ""
    return {
        "id": f"clue_{beat_index}_{abs(hash(title)) % 10000}",
        "title": title,
        "detail": detail or title,
        "suspect_id": sid,
        "suspect_name": by_id[sid]["name"] if sid else "",
    }


def _normalize_beat(
    raw_beat: dict[str, Any],
    *,
    beat_index: int,
    active_chars: list[dict[str, Any]],
    cast_map: dict[str, dict[str, str]],
    include_narrator: bool,
    last_act: str,
    default_phase: str,
    is_jubensha: bool,
    sanitize_fn: Callable[[str], str],
    clean_fn: Callable[[str], str],
    detect_emo_fn: Callable[[str, str, int], tuple[str, str]],
) -> dict[str, Any] | None:
    by_id = {c["id"]: c for c in active_chars}
    by_name = {c["name"]: c["id"] for c in active_chars}

    raw_type = str(raw_beat.get("type") or "dialogue").strip().lower()
    raw_sid = str(raw_beat.get("speaker_id") or "").strip()

    is_narrator = raw_type in ("narrator", "dm") or raw_sid.lower() in ("narrator", "dm", "旁白", "主持人")
    if is_narrator and not include_narrator:
        return None

    if not is_narrator:
        if raw_sid not in by_id:
            if raw_sid in by_name:
                raw_sid = by_name[raw_sid]
            else:
                raw_sid = active_chars[beat_index % len(active_chars)]["id"]

    raw_line = str(raw_beat.get("line") or raw_beat.get("text") or "").strip()
    if not raw_line:
        return None

    if not is_narrator:
        char = by_id[raw_sid]
        raw_line = _strip_speaker_prefix(raw_line, char["name"])
    else:
        raw_line = re.sub(r"^(?:旁白|画外音|DM|主持人)\s*[:：\-—]\s*", "", raw_line, flags=re.I).strip()

    extracted_dir = ""
    m_paren = re.search(r"[（(]([^）)]{2,24})[）)]", raw_line)
    if m_paren:
        extracted_dir = m_paren.group(1).strip()
        raw_line = re.sub(r"[（(][^）)]*[）)]", "", raw_line).strip()

    spoken = sanitize_fn(clean_fn(raw_line))
    if not spoken:
        return None

    direction = str(raw_beat.get("direction") or raw_beat.get("stage_direction") or extracted_dir or "").strip()[:44]
    act = str(raw_beat.get("act") or last_act or "第一幕 · 开场").strip()[:28]
    phase = str(raw_beat.get("phase") or default_phase or "").strip().lower()
    if phase not in VALID_PHASES:
        phase = default_phase if default_phase in VALID_PHASES else ""

    clue_obj = _normalize_clue(raw_beat.get("clue"), beat_index=beat_index, by_id=by_id, by_name=by_name)

    accuse_id = str(raw_beat.get("accuse_id") or "").strip()
    if accuse_id in by_name:
        accuse_id = by_name[accuse_id]
    if accuse_id not in by_id or (not is_narrator and accuse_id == raw_sid):
        accuse_id = ""
    accuse_name = by_id[accuse_id]["name"] if accuse_id else ""

    if is_narrator:
        return {
            "beat_index": beat_index,
            "act": act,
            "phase": phase,
            "beat_type": "narrator",
            "speaker_id": "narrator",
            "speaker_name": "DM 主持" if is_jubensha else "旁白",
            "drama_role": "案件主持" if is_jubensha else "画外音",
            "speaker_color": NARRATOR_COLOR,
            "voice": NARRATOR_VOICE,
            "rate": NARRATOR_RATE,
            "pitch": NARRATOR_PITCH,
            "target_id": "all",
            "target_name": "全场",
            "line": spoken,
            "direction": direction or ("灯光压暗，DM 宣读卷宗" if is_jubensha else "镜头缓缓扫过舞台"),
            "emotion": "focused" if is_jubensha else "relaxed",
            "gesture": "explain_open",
            "motion_key": "",
            "motion_url": "",
            "motion_label": "",
            "camera": "wide",
            "pause_ms": min(900, max(220, int(raw_beat.get("pause_ms") or 380))),
            "reactions": {},
            "clue": clue_obj,
            "accuse_id": accuse_id,
            "accuse_name": accuse_name,
        }

    char = by_id[raw_sid]
    raw_tgt = str(raw_beat.get("target_id") or raw_beat.get("target") or "").strip()
    if raw_tgt in by_name:
        raw_tgt = by_name[raw_tgt]
    if raw_tgt not in by_id and raw_tgt not in ("all", "user"):
        others = [c["id"] for c in active_chars if c["id"] != raw_sid]
        raw_tgt = accuse_id if accuse_id in by_id else (others[beat_index % len(others)] if others else "user")
    if raw_tgt == raw_sid:
        others = [c["id"] for c in active_chars if c["id"] != raw_sid]
        raw_tgt = others[0] if others else "user"

    target_name = (
        "全场" if raw_tgt == "all" else ("侦探" if (raw_tgt == "user" and is_jubensha) else ("观众" if raw_tgt == "user" else by_id[raw_tgt]["name"]))
    )

    auto_emo, auto_gest = detect_emo_fn(spoken, "", beat_index)
    emo = str(raw_beat.get("emotion") or "").strip().lower()
    if emo not in VALID_EMOTIONS:
        emo = auto_emo
    gest = str(raw_beat.get("gesture") or "").strip()
    if gest not in VALID_GESTURES:
        gest = auto_gest

    motion_key, motion_url, motion_label = _normalize_motion(raw_beat.get("motion"))

    cam = str(raw_beat.get("camera") or "").strip().lower()
    if cam not in VALID_CAMERAS:
        if beat_index == 0:
            cam = "wide"
        elif accuse_id or (raw_tgt in by_id and beat_index % 2 == 1):
            cam = "two_shot"
        else:
            cam = "closeup"

    raw_reacts = raw_beat.get("reactions") if isinstance(raw_beat.get("reactions"), dict) else {}
    reactions: dict[str, dict[str, str]] = {}
    for oc in active_chars:
        oid = oc["id"]
        if oid == raw_sid:
            continue
        robj = raw_reacts.get(oid)
        if isinstance(robj, dict):
            r_emo = str(robj.get("emotion") or "").strip().lower()
            r_gest = str(robj.get("gesture") or "").strip()
            r_badge = re.sub(r"\s+", "", str(robj.get("badge") or "")).strip()[:8]
            reactions[oid] = {
                "emotion": r_emo if r_emo in VALID_EMOTIONS else "relaxed",
                "gesture": r_gest if r_gest in VALID_GESTURES else "nod_agree",
                "badge": r_badge,
            }
        elif oid == accuse_id:
            reactions[oid] = {"emotion": "surprised", "gesture": "surprise_soft", "badge": "血口喷人！"}
        elif oid == raw_tgt:
            if emo == "surprised":
                reactions[oid] = {"emotion": "surprised", "gesture": "surprise_soft", "badge": "诶？"}
            elif emo == "sad":
                reactions[oid] = {"emotion": "sad", "gesture": "empathy_soft", "badge": "别急…"}
            else:
                reactions[oid] = {"emotion": "focused", "gesture": "nod_agree", "badge": ""}

    try:
        pause_ms = int(raw_beat.get("pause_ms") or 300)
    except Exception:
        pause_ms = 300
    pause_ms = min(900, max(150, pause_ms))

    drama_role = cast_map.get(raw_sid, {}).get("drama_role") or char.get("role") or "主演"

    return {
        "beat_index": beat_index,
        "act": act,
        "phase": phase,
        "beat_type": "dialogue",
        "speaker_id": raw_sid,
        "speaker_name": char["name"],
        "drama_role": drama_role,
        "speaker_color": char["color"],
        "voice": char["voice"],
        "rate": char["rate"],
        "pitch": char["pitch"],
        "target_id": raw_tgt,
        "target_name": target_name,
        "line": spoken,
        "direction": direction,
        "emotion": emo,
        "gesture": gest,
        "motion_key": motion_key,
        "motion_url": motion_url,
        "motion_label": motion_label,
        "camera": cam,
        "pause_ms": pause_ms,
        "reactions": reactions,
        "clue": clue_obj,
        "accuse_id": accuse_id,
        "accuse_name": accuse_name,
    }


def _build_drama_prompt(
    *,
    topic: str,
    style: str,
    length: str,
    scene_preset: str,
    posture: str,
    include_narrator: bool,
    active_chars: list[dict[str, Any]],
    players: list[dict[str, str]],
    active_player: str,
    act_summaries: list[str],
    docs_context: str,
    previous_beats: list[dict[str, Any]],
    director_note: str,
    previous_meta: dict[str, Any] | None,
    stage_info: dict[str, Any],
    discovered_clues: list[dict[str, Any]],
    accused_id: str,
    strict_retry: bool = False,
) -> list[dict[str, str]]:
    style_info = DRAMA_STYLES.get(style, DRAMA_STYLES["jubensha"])
    is_jubensha = style == "jubensha" or bool((previous_meta or {}).get("is_jubensha"))
    is_solo_actor = len(active_chars) == 1
    min_b, max_b = DRAMA_LENGTH_BEATS.get(length, DRAMA_LENGTH_BEATS["medium"])
    is_continue = bool(previous_beats)
    if is_continue:
        min_b, max_b = (6, 9) if is_jubensha else (5, 8)
    if strict_retry:
        min_b, max_b = 5, 7

    roster_lines = [
        f"- id={c['id']} | 演员={c['name']}({c.get('gender', 'female')}) | 原本气质={c['role']} | 性格参考={c['personality'][:75]}"
        for c in active_chars
    ]
    motion_list = "、".join(f"{k}({v['label']})" for k, v in DRAMA_MOTION_MAP.items())
    by_id = {c["id"]: c for c in active_chars}

    if is_jubensha:
        meta_schema = (
            '{"kind":"meta","title":"四到十字剧本杀名","logline":"28字内悬疑看点","case_brief":"55字内案发现场时间地点与异常细节",'
            '"scene_preset":"living_evening","posture":"sofa或stand",'
            '"cast":{"角色id":{"drama_role":"剧中身份(2-8字)","alibi":"案发时声称在哪(15字内)","motivation":"表面动机或利益关系","secret":"隐藏秘密(20字内)","badge":"2-5字开场神态"}},'
            '"secret_truth":{"culprit_id":"在场真凶的角色id","motive":"真实作案动机","method":"作案手法与时间差","twist":"核心反转"}}'
        )
        beat_schema = (
            '{"kind":"beat","act":"幕名","phase":"intro|search|interrogate|confront|vote|reveal","type":"narrator或dialogue",'
            '"speaker_id":"角色id或narrator","target_id":"对戏角色id或all或user",'
            '"line":"纯口语台词，20到68汉字，绝对禁止出现英文双引号、括号、角色名前缀或星号",'
            '"direction":"15字内舞台神态提示","emotion":"happy|relaxed|focused|surprised|sad|neutral",'
            '"gesture":"wave|self_chest|ask_user|point_list|explain_open|explain_both|weigh_contrast|beat_emphasis|think_chin|empathy_soft|surprise_soft|nod_agree",'
            '"motion":"可选全身动作名或空字符串","camera":"wide|closeup|two_shot|reaction","pause_ms":300,'
            '"accuse_id":"若正在怀疑或指认某人填其角色id否则空字符串",'
            '"clue":null或{"title":"线索名(2-10字)","detail":"28字内物证内容与疑点","suspect_id":"关联角色id或空"},'
            '"reactions":{"其他角色id":{"emotion":"...","gesture":"...","badge":"2-5字内心OS"}}}'
        )
        sys_prompt = (
            "你是王牌 3D 实时沉浸式剧本杀 DM 兼推理编剧导演，擅长把任何主题写成扣人心弦、逻辑严密、线索咬合、全员飙戏的精品本格剧本杀。\n"
            "【严格 NDJSON 格式要求 —— 极其重要】：\n"
            "1. 每行必须是独立完整、合法的单行 JSON 对象！严禁输出 Markdown 代码块(```)、解释文字、序号或数组括号。\n"
            "2. 严禁在任何 JSON 字符串值内部使用英文双引号(\")！需要强调或引用时请用中文直角引号「」或直接省略引号！\n"
            f"第 1 行必须是案件卷宗元数据（kind=meta）：\n{meta_schema}\n"
            f"第 2 行起，每行输出一拍演出（kind=beat）：\n{beat_schema}\n"
            "【剧本杀编剧铁律】：\n"
            "1. 第一句立刻入戏！DM（type=narrator）用电影感嗓音交代案发现场或新搜证发现，演员直接以剧中人第一人称互相盘问、辩解、甩锅、质证。\n"
            "2. 必须产出硬核可推理的线索（clue 字段）：每幕在关键台词上附带 1~2 条具体可验证的物证线索（含时间、物品、矛盾点），不要空洞水台词！\n"
            "3. 真凶在终幕（phase=reveal）之前必须极力伪装、巧妙转移视线或反咬他人，绝不提前自爆；其他好人也有各自想隐瞒的小秘密，制造真实剧本杀的互相猜疑感！\n"
            "4. 善用 accuse_id 标出指认目标，并在 reactions 中为被怀疑者/吃瓜者写上生动的内心 OS 气泡（2~5字，如「糟了暴露了」「你在栽赃」「时间不对！」）。\n"
            f"5. 善用 3D 全身动捕动作（motion 字段，约 35% 拍点使用）：{motion_list}；镜头调度（camera）交替使用 wide / two_shot / closeup / reaction。"
        )
    else:
        meta_schema = (
            '{"kind":"meta","title":"四到十字精炼剧名","logline":"30字内一句话剧情看点",'
            '"scene_preset":"living_day或living_evening或studio","posture":"stand或sofa",'
            '"cast":{"角色id":{"drama_role":"剧中身份(2-8字)","motivation":"隐藏动机或目标","badge":"2-5字开场状态"}}}'
        )
        beat_schema = (
            '{"kind":"beat","act":"第一幕 · 幕名","type":"narrator或dialogue","speaker_id":"角色id或narrator","target_id":"对戏角色id或all或user",'
            '"line":"纯口语台词，20到65汉字，绝对不含英文双引号、括号、角色名前缀或星号","direction":"15字内舞台表演提示",'
            '"emotion":"happy|relaxed|focused|surprised|sad|neutral",'
            '"gesture":"wave|self_chest|ask_user|point_list|explain_open|explain_both|weigh_contrast|beat_emphasis|think_chin|empathy_soft|surprise_soft|nod_agree",'
            '"motion":"可选全身动作名或空字符串","camera":"wide|closeup|two_shot|reaction","pause_ms":300,'
            '"reactions":{"其他角色id":{"emotion":"...","gesture":"...","badge":"2-5字反应OS"}}}'
        )
        sys_prompt = (
            "你是顶尖的 3D 实时情景短剧编剧兼舞台导演，擅长把任何主题写成节奏紧凑、画面感极强、冲突与反转拉满、台词极具生活气息的精品情景短剧。\n"
            "【严格 NDJSON 格式要求 —— 极其重要】：\n"
            "1. 每行必须是独立完整、合法的单行 JSON 对象！严禁输出 Markdown 代码块(```)、解释文字、序号或数组括号。\n"
            "2. 严禁在任何 JSON 字符串值内部使用英文双引号(\")！需要引用时请用中文直角引号「」或直接省略！\n"
            f"第 1 行必须是片头元数据（kind=meta）：\n{meta_schema}\n"
            f"第 2 行起，每行输出一拍演出（kind=beat）：\n{beat_schema}\n"
            "【编剧与表演硬性要求】：\n"
            "1. 第一句就要入戏进入情境冲突！演员要直接作为剧中角色开口演戏。\n"
            "2. 台词自然带感、有接梗、有反问、有金句，全员演员都有戏份。\n"
            f"3. 善用 3D 全身动捕动作（motion 字段，约 35% 拍点使用）：{motion_list}；camera 交替使用 wide / two_shot / closeup / reaction。\n"
            "4. reactions 里为 1~2 位旁观/对戏角色写上生动简短的内心 OS 气泡（2~5字）。"
        )

    user_parts = [
        f"【剧本主题与案件设定】：{topic}",
        f"【剧目风格】：{style_info['label']} —— {style_info['guide']}",
        f"【当前推进阶段】：{stage_info['stage_label']}（phase={stage_info['phase']}）\n【本幕核心任务】：{stage_info['instruction']}",
        f"【演出 3D 演员阵容（共 {len(active_chars)} 位，所有在场演员都要上场飙戏）】：\n" + "\n".join(roster_lines),
        f"【期望拍数】：共输出 {min_b} 到 {max_b} 行 kind=beat 的单行 JSON 拍点。",
    ]

    if is_solo_actor:
        solo_c = active_chars[0]
        user_parts.append(
            f"【单人 1v1 个人剧本杀模式】：当前舞台只有 1 位 3D 角色「{solo_c['name']}（id={solo_c['id']}）」！"
            "请务必只使用该 speaker_id 与 DM 旁白（narrator）交替推进：将剧情写成紧张高能的 1v1 沉浸式审讯/密室独角戏/深度线索对谈，"
            "演员直接面向侦探玩家（target_id=\"user\"）陈述不在场证明、暗藏破绽、心理拉扯并引导玩家搜证追问！"
        )

    if players:
        p_mode_label = "个人真人玩家" if len(players) == 1 else f"多人真人玩家团队（共 {len(players)} 人）"
        p_lines = [f"- 玩家「{p['name']}」（剧中身份：{p['role']}）" for p in players]
        user_parts.append(
            f"【参演{p_mode_label}（真人用户，不作为 speaker_id 输出，但必须融入剧情！）】：\n"
            + "\n".join(p_lines)
            + "\n导演要求：DM 旁白与 3D 演员请在台词中自然点名与上述真人玩家互动（向他们展示线索、回应质疑、邀请他们搜证或投凶），让真人玩家拥有极强代入感！"
        )

    if scene_preset in VALID_SCENES:
        user_parts.append(f"【指定舞台场景】：scene_preset 必须设为 \"{scene_preset}\"。")
    if posture in ("stand", "sofa"):
        user_parts.append(f"【指定开场姿态】：posture 必须设为 \"{posture}\"。")
    if include_narrator:
        if is_jubensha:
            user_parts.append("【DM 旁白要求】：每幕开场和关键反转/结案可安排 1~2 句精炼磁性 DM 主持旁白（type=\"narrator\", speaker_id=\"narrator\"），每次不超过 38 字。")
        else:
            user_parts.append("【旁白要求】：开场与关键转场可安排 1~2 句简短电影感旁白（type=\"narrator\", speaker_id=\"narrator\"），每次不超过 32 字。")
    else:
        user_parts.append("【旁白要求】：关闭旁白，所有拍点必须为 type=\"dialogue\"，直接由角色台词推动剧情。")

    if docs_context:
        user_parts.append(
            "【可融入的参考资料背景】（可将资料里的概念/人物/情节巧妙化用进剧本与线索中）：\n" + docs_context[:1600]
        )

    if is_continue and previous_meta:
        prev_title = previous_meta.get("title") or "当前剧目"
        cast_summary = []
        for cid, cm in (previous_meta.get("cast") or {}).items():
            if not isinstance(cm, dict):
                continue
            alibi_txt = f" | 不在场证明:{cm.get('alibi')}" if cm.get("alibi") else ""
            sec_txt = f" | 隐藏秘密:{cm.get('secret')}" if cm.get("secret") else ""
            cast_summary.append(f"- {cid}({cm.get('name', cid)}) 饰 {cm.get('drama_role', '主演')}{alibi_txt}{sec_txt}")

        truth_block = ""
        st = previous_meta.get("secret_truth")
        if is_jubensha and isinstance(st, dict) and st.get("culprit_id"):
            truth_block = (
                f"\n【上帝视角绝对真相（严禁中途更换真凶！非终幕绝对禁止提前说破，终幕必须按此复盘）】：\n"
                f"唯一真凶={st.get('culprit_id')}({st.get('culprit_name', '')}) | 动机={st.get('motive', '')} | 手法={st.get('method', '')} | 反转={st.get('twist', '')}"
            )

        clue_block = ""
        if discovered_clues:
            clue_lines = [
                f"- {c.get('title', '')}：{c.get('detail', '')}" + (f"（指向:{c.get('suspect_name')}）" if c.get("suspect_name") else "")
                for c in discovered_clues[-16:]
            ]
            clue_block = "\n【已曝光的线索墙（请承接质证，并产出不重复的新线索）】：\n" + "\n".join(clue_lines)

        summary_block = ""
        if act_summaries:
            summary_lines = [f"- {s[:110]}" for s in act_summaries[-12:] if str(s or "").strip()]
            if summary_lines:
                summary_block = "\n【前几幕剧情脉络摘要（长剧本连贯记忆，请严格承接伏笔）】：\n" + "\n".join(summary_lines)

        prev_lines = []
        for b in previous_beats[-12:]:
            sp = b.get("speaker_name") or "角色"
            rl = b.get("drama_role") or ""
            ln = b.get("line") or ""
            prev_lines.append(f"[{b.get('act', '')}] {sp}({rl}): {ln}")

        accuse_block = ""
        if accused_id and accused_id in by_id:
            acc_name = by_id[accused_id]["name"]
            is_right = bool(isinstance(st, dict) and st.get("culprit_id") == accused_id)
            who_acc = f"玩家「{active_player}」" if active_player else "玩家侦探"
            accuse_block = (
                f"\n【{who_acc}终极指认】：{who_acc}当场指认「{acc_name}（id={accused_id}）」是真凶！"
                + ("指认完全正确！请让 DM 盛赞侦探眼力，真凶彻底破防自白并全员复盘！" if is_right
                   else f"指认错了！请先让被冤枉的{acc_name}松一口气洗清嫌疑，随后 DM 抛出最后铁证揪出真正的凶手并完成震撼反转复盘！")
            )

        note_prefix = f"玩家「{active_player}」介入指令" if active_player else "玩家/导演最新指令"
        user_parts.append(
            f"【前情提要（正在续演 {prev_title}）】：\n"
            + ("【既有演员设定（请严格沿用）】:\n" + "\n".join(cast_summary) if cast_summary else "")
            + truth_block
            + summary_block
            + clue_block
            + "\n【最近台词记录】：\n"
            + "\n".join(prev_lines)
            + accuse_block
            + (f"\n【{note_prefix}】：{director_note}" if director_note else "")
            + "\n注意：第 1 行仍输出紧凑的单行 kind=meta（沿用原剧名与角色身份），随后紧接输出本幕的新 kind=beat！"
        )

    if strict_retry:
        user_parts.append("【格式重申】：上一轮格式解析失败。请务必每一行只写一个简短干净的单行 JSON，字符串内绝不出现英文双引号 \" ！")

    user_parts.append('现在立刻直接输出单行 NDJSON，第 1 行必须以 {"kind":"meta" 开头：')

    return [
        {"role": "system", "content": sys_prompt},
        {"role": "user", "content": "\n\n".join(user_parts)},
    ]


def _build_fallback_drama(
    *,
    topic: str,
    style: str,
    scene_preset: str,
    posture: str,
    include_narrator: bool,
    active_chars: list[dict[str, Any]],
    director_note: str = "",
    fallback_reason: str = "offline",
    previous_meta: dict[str, Any] | None = None,
    stage_info: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """兜底剧本：严格区分「模型离线(offline)」与「模型在线但单次格式解析异常(parse_error)」，绝不误报离线。"""
    c0 = active_chars[0]
    c1 = active_chars[1 % len(active_chars)]
    c2 = active_chars[2 % len(active_chars)]
    is_jubensha = style == "jubensha" or bool((previous_meta or {}).get("is_jubensha"))
    short_topic = re.sub(r"\s+", " ", (director_note or topic or "一场突如其来的迷局")).strip()[:26]
    act_name = (stage_info or {}).get("stage_label") or ("第一幕 · 案发现场" if is_jubensha else "第一幕 · 风波乍起")
    phase = (stage_info or {}).get("phase") or "search"

    if fallback_reason == "offline":
        closing_line = "顺便提醒一下导演，当前本地大模型接口暂时未连通，检查一下模型服务状态后我们就能继续现场即兴飙戏哦！"
    else:
        closing_line = "刚才这一幕编剧手稿格式出了点小插曲，不过好戏不停，导演点击续演下一幕或者直接下新指令，我们立刻接着飙戏！"

    if len(active_chars) == 1:
        raw_meta = dict(previous_meta) if previous_meta else {
            "title": f"{short_topic[:10]}独角迷案" if is_jubensha else f"{short_topic[:10]}独白",
            "logline": f"围绕「{short_topic}」展开的 1v1 沉浸式单人{'剧本杀审讯' if is_jubensha else '情景独角戏'}。",
            "case_brief": f"围绕「{short_topic}」的密室现场，唯一关键当事人正与侦探展开心理博弈。",
            "scene_preset": _pick_default_scene(topic, style, scene_preset),
            "posture": posture if posture in ("stand", "sofa") else ("sofa" if is_jubensha else "stand"),
            "cast": {
                c0["id"]: {
                    "drama_role": "核心当事人" if is_jubensha else "主角",
                    "alibi": "案发时声称独自留在书房整理旧物",
                    "motivation": "守住一段不愿示人的往事秘密",
                    "secret": "其实亲眼见过真正的关键证物并悄悄藏了起来",
                    "badge": "神色微妙",
                },
            },
            "secret_truth": {
                "culprit_id": c0["id"],
                "motive": "为了掩盖一桩不为人知的旧日交易",
                "method": "利用时间差与密室反锁制造完美不在场证明",
                "twist": "看似坦诚的证词背后恰恰隐瞒了最关键的五分钟",
            } if is_jubensha else None,
        }
        raw_beats: list[dict[str, Any]] = []
        if include_narrator:
            raw_beats.append({
                "act": act_name,
                "phase": phase,
                "type": "narrator",
                "speaker_id": "narrator",
                "line": f"灯光悄然压暗，你与{c0['name']}面对面而坐，围绕{short_topic}的1v1深度盘问正式开始。",
                "direction": "镜头缓缓推进至单人审讯空间",
                "camera": "wide",
                "pause_ms": 400,
            })
        raw_beats.extend([
            {
                "act": act_name,
                "phase": phase,
                "type": "dialogue",
                "speaker_id": c0["id"],
                "target_id": "user",
                "clue": {
                    "title": "时间错位的便签",
                    "detail": "桌角留着一张写着23点15分的便签，与声称独自待在书房的时间线存在冲突",
                    "suspect_id": c0["id"],
                } if is_jubensha else None,
                "line": f"侦探，关于{short_topic}，我知道你一定第一个怀疑我，但我必须声明，案发时我根本没靠近过现场。",
                "direction": "直视侦探，微微摊手辩解",
                "emotion": "focused",
                "gesture": "explain_open",
                "motion": "Thinking",
                "camera": "closeup",
                "pause_ms": 340,
            },
            {
                "act": act_name,
                "phase": phase,
                "type": "dialogue",
                "speaker_id": c0["id"],
                "target_id": "user",
                "line": f"不过话说回来，如果你仔细检查过那张便签，也许会发现事情远没有表面那么简单。{closing_line}",
                "direction": "压低声音抛出一丝线索与试探",
                "emotion": "relaxed",
                "gesture": "ask_user",
                "motion": "LookAround",
                "camera": "wide",
                "pause_ms": 380,
            },
        ])
        return raw_meta, raw_beats

    raw_meta = dict(previous_meta) if previous_meta else {
        "title": f"{short_topic[:10]}迷案" if is_jubensha else f"{short_topic[:10]}风波",
        "logline": f"围绕「{short_topic}」展开的沉浸式 3D {'剧本杀推理' if is_jubensha else '情景短剧'}。",
        "case_brief": f"围绕「{short_topic}」的异常现场，全员各执一词，秘密正在浮出水面。",
        "scene_preset": _pick_default_scene(topic, style, scene_preset),
        "posture": posture if posture in ("stand", "sofa") else ("sofa" if is_jubensha else "stand"),
        "cast": {
            c0["id"]: {"drama_role": "首席调查员" if is_jubensha else "临危控场担当", "alibi": "案发时在客厅整理资料", "motivation": "查清真相稳住局面", "secret": "其实提前见过神秘信件", "badge": "冷静观察"},
            c1["id"]: {"drama_role": "头号嫌疑人" if is_jubensha else "头号怀疑对象", "alibi": "声称一直在露台吹风", "motivation": "洗清自己身上的嫌疑", "secret": "曾私下偷偷进入过现场", "badge": "欲言又止"},
            c2["id"]: {"drama_role": "关键目击者" if is_jubensha else "神助攻目击者", "alibi": "案发前刚路过走廊", "motivation": "揭开隐藏的秘密", "secret": "藏着半张撕碎的纸条", "badge": "发现线索！"},
        },
        "secret_truth": {
            "culprit_id": c1["id"],
            "motive": "为了掩盖一桩不为人知的旧日交易",
            "method": "趁停电和视角盲区伪造了时间线",
            "twist": "看似最无辜的目击证词其实正好暴露了时间差",
        } if is_jubensha else None,
    }

    raw_beats: list[dict[str, Any]] = []
    if include_narrator:
        raw_beats.append({
            "act": act_name,
            "phase": phase,
            "type": "narrator",
            "speaker_id": "narrator",
            "line": f"灯光悄然压暗，围绕{short_topic}的新一轮交锋正式拉开帷幕。",
            "direction": "镜头缓缓推进，悬疑气氛拉满",
            "camera": "wide",
            "pause_ms": 400,
        })

    raw_beats.extend([
        {
            "act": act_name,
            "phase": phase,
            "type": "dialogue",
            "speaker_id": c2["id"],
            "target_id": c1["id"],
            "accuse_id": c1["id"] if is_jubensha else "",
            "clue": {
                "title": "时间错位的便签",
                "detail": "角落发现一张写着23点15分的字条，与某人的不在场证明完全冲突",
                "suspect_id": c1["id"],
            } if is_jubensha else None,
            "line": f"等等大家先看这个！关于{short_topic}，我刚发现一条和刚才证词完全对不上的关键疑点！",
            "direction": "猛地举起线索，目光锁定对手",
            "emotion": "surprised",
            "gesture": "surprise_soft",
            "motion": "Surprised",
            "camera": "wide",
            "pause_ms": 300,
            "reactions": {
                c0["id"]: {"emotion": "focused", "gesture": "think_chin", "badge": "有破绽！"},
                c1["id"]: {"emotion": "surprised", "gesture": "weigh_contrast", "badge": "怎么看我"},
            },
        },
        {
            "act": act_name,
            "phase": phase,
            "type": "dialogue",
            "speaker_id": c1["id"],
            "target_id": c2["id"],
            "line": "先别急着把矛头全指向我，凡事讲究完整证据链，你刚才说的那几分钟里，你自己又在哪里呢？",
            "direction": "冷静摊手反将一军",
            "emotion": "focused",
            "gesture": "weigh_contrast",
            "motion": "Thinking",
            "camera": "two_shot",
            "pause_ms": 320,
            "reactions": {
                c2["id"]: {"emotion": "surprised", "gesture": "point_list", "badge": "竟然反咬！"},
            },
        },
        {
            "act": act_name,
            "phase": phase,
            "type": "dialogue",
            "speaker_id": c0["id"],
            "target_id": "all",
            "line": f"两位先别急着互咬，我把时间线重新梳理了一遍，真正的破绽就藏在细节里。{closing_line}",
            "direction": "环视全场从容控场",
            "emotion": "relaxed",
            "gesture": "explain_both",
            "motion": "LookAround",
            "camera": "closeup",
            "pause_ms": 380,
            "reactions": {
                c1["id"]: {"emotion": "focused", "gesture": "nod_agree", "badge": "继续推进"},
                c2["id"]: {"emotion": "happy", "gesture": "nod_agree", "badge": "真相在即"},
            },
        },
    ])
    return raw_meta, raw_beats


async def stream_drama_performance(
    *,
    topic: str,
    style: str,
    length: str,
    scene_preset: str,
    posture: str,
    include_narrator: bool,
    active_chars: list[dict[str, Any]],
    players: list[dict[str, Any]] | None = None,
    active_player: str = "",
    act_summaries: list[str] | None = None,
    previous_beats: list[dict[str, Any]] | None = None,
    previous_meta: dict[str, Any] | None = None,
    director_note: str = "",
    llm_url: str = "",
    llm_model: str = "",
    api_key: str = "",
    is_local: bool = True,
    disable_reasoning: bool = False,
    docs_context: str = "",
    used_docs: list[str] | None = None,
    sanitize_fn: Callable[[str], str] = lambda s: s,
    clean_fn: Callable[[str], str] = lambda s: s,
    detect_emo_fn: Callable[[str, str, int], tuple[str, str]] = lambda s, e, i: ("relaxed", "explain_open"),
    act_round: int = 1,
    total_rounds: int = 0,
    discovered_clues: list[dict[str, Any]] | None = None,
    accused_id: str = "",
    force_reveal: bool = False,
) -> AsyncIterator[str]:
    """
    核心 3D 情景短剧 / 剧本杀 SSE 生成器：
    - drama_status: 编剧筹备与阶段状态提示
    - drama_meta: 剧名、案件卷宗、场景/姿态、演员角色卡、隐藏真相（到达后立即切景亮片头）
    - drama_beat: 逐拍推送台词、对戏对象、舞台提示、动作、运镜、线索卡(clue)、指认对象(accuse_id)、听众反应气泡
    - drama_done: 整幕生成完成（带 fallback_reason / is_finale / act_round / total_rounds / discovered_clues）
    """
    t0 = time.time()
    style_key = style if style in DRAMA_STYLES else "jubensha"
    length_key = length if length in DRAMA_LENGTH_BEATS else "medium"
    is_jubensha = style_key == "jubensha" or bool((previous_meta or {}).get("is_jubensha"))
    is_solo_actor = len(active_chars) == 1
    norm_players = _normalize_players(players)
    prev_beats_list = list(previous_beats or [])
    act_summaries_list = [str(x).strip() for x in (act_summaries or []) if str(x or "").strip()]
    used_docs_list = list(used_docs or [])
    clues_list = list(discovered_clues or [])
    stage_info = _resolve_stage_blueprint(
        is_jubensha=is_jubensha,
        act_round=act_round,
        total_rounds=total_rounds,
        accused_id=accused_id,
        force_reveal=force_reveal,
        is_solo_actor=is_solo_actor,
    )

    headers = {"Content-Type": "application/json"}
    if api_key.strip():
        headers["Authorization"] = f"Bearer {api_key.strip()}"

    status_msg = (
        f"🔍 DM 正在编排【{stage_info['stage_label']}】、埋设线索与调度镜头..."
        if is_jubensha
        else f"🎬 导演正在编排【{stage_info['stage_label']}】与镜头调度..."
    )
    yield f"data: {json.dumps({'type': 'drama_status', 'message': status_msg, 'stage_label': stage_info['stage_label'], 'used_docs': used_docs_list}, ensure_ascii=False)}\n\n"

    max_tokens = 2800 if length_key == "long" else (2400 if length_key == "medium" else 2000)
    meta_emitted: dict[str, Any] | None = None
    emitted_beats: list[dict[str, Any]] = []
    emitted_clues: list[dict[str, Any]] = []
    last_act = stage_info["stage_label"] or "第一幕 · 开场"
    start_index = len(prev_beats_list)
    llm_error = ""
    raw_stream_text = ""

    def _handle_parsed_obj(obj: dict[str, Any]) -> list[tuple[str, dict[str, Any]]]:
        nonlocal meta_emitted, last_act
        events: list[tuple[str, dict[str, Any]]] = []
        kind = str(obj.get("kind") or "").strip().lower()

        if isinstance(obj.get("beats"), list):
            m_src = obj.get("meta") if isinstance(obj.get("meta"), dict) else obj
            if meta_emitted is None:
                meta_emitted = _normalize_meta(
                    m_src,
                    topic=topic,
                    style=style_key,
                    requested_scene=scene_preset,
                    requested_posture=posture,
                    active_chars=active_chars,
                    previous_meta=previous_meta,
                    stage_info=stage_info,
                    act_round=act_round,
                    total_rounds=total_rounds,
                    players=norm_players,
                )
                events.append(("drama_meta", meta_emitted))
            for item in obj["beats"]:
                if isinstance(item, dict):
                    b = _normalize_beat(
                        item,
                        beat_index=start_index + len(emitted_beats),
                        active_chars=active_chars,
                        cast_map=meta_emitted["cast"],
                        include_narrator=include_narrator,
                        last_act=last_act,
                        default_phase=stage_info["phase"],
                        is_jubensha=is_jubensha,
                        sanitize_fn=sanitize_fn,
                        clean_fn=clean_fn,
                        detect_emo_fn=detect_emo_fn,
                    )
                    if b:
                        last_act = b["act"]
                        emitted_beats.append(b)
                        if b.get("clue"):
                            emitted_clues.append(b["clue"])
                        events.append(("drama_beat", b))
            return events

        if kind == "meta" or ("title" in obj and "line" not in obj and "text" not in obj):
            if meta_emitted is None:
                meta_emitted = _normalize_meta(
                    obj,
                    topic=topic,
                    style=style_key,
                    requested_scene=scene_preset,
                    requested_posture=posture,
                    active_chars=active_chars,
                    previous_meta=previous_meta,
                    stage_info=stage_info,
                    act_round=act_round,
                    total_rounds=total_rounds,
                    players=norm_players,
                )
                events.append(("drama_meta", meta_emitted))
            return events

        if kind == "beat" or ("line" in obj or "text" in obj):
            if meta_emitted is None:
                meta_emitted = _normalize_meta(
                    previous_meta or {},
                    topic=topic,
                    style=style_key,
                    requested_scene=scene_preset,
                    requested_posture=posture,
                    active_chars=active_chars,
                    previous_meta=previous_meta,
                    stage_info=stage_info,
                    act_round=act_round,
                    total_rounds=total_rounds,
                    players=norm_players,
                )
                events.append(("drama_meta", meta_emitted))
            b = _normalize_beat(
                obj,
                beat_index=start_index + len(emitted_beats),
                active_chars=active_chars,
                cast_map=meta_emitted["cast"],
                include_narrator=include_narrator,
                last_act=last_act,
                default_phase=stage_info["phase"],
                is_jubensha=is_jubensha,
                sanitize_fn=sanitize_fn,
                clean_fn=clean_fn,
                detect_emo_fn=detect_emo_fn,
            )
            if b:
                last_act = b["act"]
                emitted_beats.append(b)
                if b.get("clue"):
                    emitted_clues.append(b["clue"])
                events.append(("drama_beat", b))
        return events

    async def _run_llm_once(*, strict_retry: bool) -> AsyncIterator[str]:
        nonlocal llm_error, raw_stream_text
        messages = _build_drama_prompt(
            topic=topic,
            style=style_key,
            length=length_key,
            scene_preset=scene_preset,
            posture=posture,
            include_narrator=include_narrator,
            active_chars=active_chars,
            players=norm_players,
            active_player=active_player,
            act_summaries=act_summaries_list,
            docs_context=docs_context,
            previous_beats=prev_beats_list,
            director_note=director_note,
            previous_meta=previous_meta,
            stage_info=stage_info,
            discovered_clues=clues_list,
            accused_id=accused_id,
            strict_retry=strict_retry,
        )
        payload: dict[str, Any] = {
            "model": llm_model,
            "messages": messages,
            "temperature": 0.48 if strict_retry else 0.72,
            "max_tokens": max_tokens,
            "stream": True,
        }
        if disable_reasoning:
            payload["reasoning_effort"] = "none"

        extractor = _IncrementalJsonExtractor()
        attempt_raw = ""
        try:
            async with httpx.AsyncClient(timeout=120.0, trust_env=not is_local) as client:
                tried_without_reasoning = False
                while True:
                    async with client.stream("POST", llm_url, json=payload, headers=headers) as resp:
                        if resp.status_code == 400 and "reasoning_effort" in payload and not tried_without_reasoning:
                            tried_without_reasoning = True
                            payload.pop("reasoning_effort", None)
                            continue
                        resp.raise_for_status()
                        async for line in resp.aiter_lines():
                            if not line or not line.startswith("data:"):
                                continue
                            data_str = line[5:].strip()
                            if data_str == "[DONE]":
                                break
                            try:
                                pkt = json.loads(data_str)
                                delta_obj = pkt["choices"][0].get("delta", {}) or {}
                                delta = delta_obj.get("content") or ""
                            except Exception:
                                continue
                            if not delta:
                                continue
                            attempt_raw += delta
                            objs = extractor.feed(delta)
                            for obj in objs:
                                for ev_type, ev_data in _handle_parsed_obj(obj):
                                    yield f"data: {json.dumps({'type': ev_type, **ev_data}, ensure_ascii=False)}\n\n"
                    break

                for obj in extractor.flush():
                    for ev_type, ev_data in _handle_parsed_obj(obj):
                        yield f"data: {json.dumps({'type': ev_type, **ev_data}, ensure_ascii=False)}\n\n"
            raw_stream_text = attempt_raw
            llm_error = ""
        except Exception as exc:
            llm_error = f"{type(exc).__name__}: {str(exc)[:140]}"
            print(f"[DramaEngine] LLM stream error: {llm_error}", flush=True)

        # 若流式解析不足 2 拍但模型实际返回了文本，做一次全文抢救解析
        if len(emitted_beats) < 2 and attempt_raw.strip():
            recovered_objs = _recover_objects_from_raw_text(attempt_raw)
            existing_lines = {b["line"] for b in emitted_beats}
            for obj in recovered_objs:
                for ev_type, ev_data in _handle_parsed_obj(obj):
                    if ev_type == "drama_beat" and ev_data.get("line") in existing_lines:
                        continue
                    if ev_type == "drama_beat":
                        existing_lines.add(ev_data["line"])
                    yield f"data: {json.dumps({'type': ev_type, **ev_data}, ensure_ascii=False)}\n\n"

    # 第 1 次正式调用
    async for chunk in _run_llm_once(strict_retry=False):
        yield chunk

    # 若模型在线（无网络/HTTP报错）但首次输出格式异常导致不足 2 拍，自动快速重试 1 次（绝不误报离线！）
    if len(emitted_beats) < 2 and not llm_error:
        sample = re.sub(r"\s+", " ", raw_stream_text)[:260]
        print(
            f"[DramaEngine] parse_error on pass1 (beats={len(emitted_beats)}, raw_chars={len(raw_stream_text)}), "
            f"retrying with strict JSON prompt. sample={sample}",
            flush=True,
        )
        yield f"data: {json.dumps({'type': 'drama_status', 'message': '🛠️ 剧本格式微调重排中，马上开演...'}, ensure_ascii=False)}\n\n"
        async for chunk in _run_llm_once(strict_retry=True):
            yield chunk

    # 兜底：区分真正离线 vs 格式异常
    used_fallback = False
    fallback_reason = ""
    if len(emitted_beats) < 2:
        used_fallback = True
        fallback_reason = "offline" if llm_error else "parse_error"
        if fallback_reason == "parse_error":
            sample = re.sub(r"\s+", " ", raw_stream_text)[:260]
            print(f"[DramaEngine] parse_error after retry (raw_chars={len(raw_stream_text)}): {sample}", flush=True)
        fb_meta_raw, fb_beats_raw = _build_fallback_drama(
            topic=topic,
            style=style_key,
            scene_preset=scene_preset,
            posture=posture,
            include_narrator=include_narrator,
            active_chars=active_chars,
            director_note=director_note,
            fallback_reason=fallback_reason,
            previous_meta=previous_meta,
            stage_info=stage_info,
        )
        if meta_emitted is None:
            meta_emitted = _normalize_meta(
                fb_meta_raw,
                topic=topic,
                style=style_key,
                requested_scene=scene_preset,
                requested_posture=posture,
                active_chars=active_chars,
                previous_meta=previous_meta,
                stage_info=stage_info,
                act_round=act_round,
                total_rounds=total_rounds,
                players=norm_players,
            )
            yield f"data: {json.dumps({'type': 'drama_meta', **meta_emitted}, ensure_ascii=False)}\n\n"
        for item in fb_beats_raw:
            b = _normalize_beat(
                item,
                beat_index=start_index + len(emitted_beats),
                active_chars=active_chars,
                cast_map=meta_emitted["cast"],
                include_narrator=include_narrator,
                last_act=last_act,
                default_phase=stage_info["phase"],
                is_jubensha=is_jubensha,
                sanitize_fn=sanitize_fn,
                clean_fn=clean_fn,
                detect_emo_fn=detect_emo_fn,
            )
            if b:
                last_act = b["act"]
                emitted_beats.append(b)
                if b.get("clue"):
                    emitted_clues.append(b["clue"])
                yield f"data: {json.dumps({'type': 'drama_beat', **b}, ensure_ascii=False)}\n\n"

    latency_ms = int((time.time() - t0) * 1000)
    print(
        f"[DramaEngine] done title={(meta_emitted or {}).get('title', '')} style={style_key} "
        f"round={act_round}/{total_rounds} beats={len(emitted_beats)} clues={len(emitted_clues)} "
        f"fallback={used_fallback}({fallback_reason}) latency={latency_ms}ms err={llm_error}",
        flush=True,
    )
    yield f"data: {json.dumps({'type': 'drama_done', 'meta': meta_emitted, 'beat_count': len(emitted_beats), 'latency_ms': latency_ms, 'used_docs': used_docs_list, 'fallback': used_fallback, 'fallback_reason': fallback_reason, 'error': llm_error, 'is_finale': bool(stage_info.get('is_finale')), 'act_round': act_round, 'total_rounds': total_rounds, 'stage_label': stage_info.get('stage_label', ''), 'discovered_clues': emitted_clues}, ensure_ascii=False)}\n\n"
