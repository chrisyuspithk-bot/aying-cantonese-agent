"""阿影 · 粵語電影訂票數字人（後端）

同 notebook《代理人驅動流程 (NVIDIA NIM + JSON DB)》一樣嘅三層架構：
    用戶 → 代理人（NVIDIA NIM，工具呼叫）→ 工具函數 → movie_db.json

額外負責：
- 保管 API Key（瀏覽器唔會直接見到 NVIDIA / Google key）
- 訂票前嘅人工審批（暫停 → 等批准 → 繼續）
- 代理 Google Cloud TTS / STT（粵語 yue-HK），冇 key 時退回 Google Translate TTS
"""

import base64
import json
import os
import threading
import uuid
from pathlib import Path
from typing import Any, Optional

import httpx
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from openai import OpenAI
from pydantic import BaseModel, Field

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
DB_FILE = BASE_DIR / "movie_db.json"

PORT = int(os.getenv("PORT", "12000"))
LLM_BASE_URL = os.getenv("LLM_BASE_URL", "https://integrate.api.nvidia.com/v1")
LLM_MODEL = os.getenv("LLM_MODEL", "nvidia/nemotron-3-ultra-550b-a55b")
LLM_API_KEY = os.getenv("NVIDIA_API_KEY") or os.getenv("LLM_API_KEY") or ""
GOOGLE_API_KEY = os.getenv("GOOGLE_API_KEY") or os.getenv("GOOGLE_TTS_API_KEY") or ""

MAX_AGENT_STEPS = 8


# ---------------------------------------------------------------- JSON 資料庫

_db_lock = threading.Lock()

SEED_DB = {
    "movies": [
        {"id": "m1", "title": "星際奇兵", "genre": "科幻"},
        {"id": "m2", "title": "時光逆流", "genre": "劇情"},
        {"id": "m3", "title": "深海傳說", "genre": "動畫"},
    ],
    "cinemas": [
        {"id": "c1", "name": "旺角戲院", "address": "旺角彌敦道 688 號", "parking": False},
        {"id": "c2", "name": "銅鑼灣戲院", "address": "銅鑼灣怡和街 14 號", "parking": True},
        {"id": "c3", "name": "尖沙咀戲院", "address": "尖沙咀廣東道 100 號", "parking": True},
    ],
    "timeslots": [
        {"id": "t1", "movie_id": "m1", "cinema_id": "c1", "time": "19:30", "price": 85, "seats_left": 12},
        {"id": "t2", "movie_id": "m1", "cinema_id": "c1", "time": "21:45", "price": 85, "seats_left": 5},
        {"id": "t3", "movie_id": "m2", "cinema_id": "c2", "time": "20:15", "price": 90, "seats_left": 8},
        {"id": "t4", "movie_id": "m3", "cinema_id": "c3", "time": "21:00", "price": 80, "seats_left": 10},
    ],
    "bookings": [],
}


def init_db() -> None:
    if not DB_FILE.exists():
        with _db_lock:
            DB_FILE.write_text(json.dumps(SEED_DB, ensure_ascii=False, indent=2), encoding="utf-8")


def load_db() -> dict:
    with _db_lock:
        return json.loads(DB_FILE.read_text(encoding="utf-8"))


def save_db(db: dict) -> None:
    with _db_lock:
        DB_FILE.write_text(json.dumps(db, ensure_ascii=False, indent=2), encoding="utf-8")


# ------------------------------------------------------------------ 工具函數


def list_movies() -> str:
    return json.dumps({"movies": load_db()["movies"]}, ensure_ascii=False)


def list_cinemas() -> str:
    return json.dumps({"cinemas": load_db()["cinemas"]}, ensure_ascii=False)


def get_timeslots(movie_title: Optional[str] = None, cinema_name: Optional[str] = None) -> str:
    db = load_db()
    slots = []
    for t in db["timeslots"]:
        movie = next((m for m in db["movies"] if m["id"] == t["movie_id"]), None)
        cinema = next((c for c in db["cinemas"] if c["id"] == t["cinema_id"]), None)
        if movie_title and movie and movie_title not in movie["title"]:
            continue
        if cinema_name and cinema and cinema_name not in cinema["name"]:
            continue
        slots.append({
            "id": t["id"],
            "movie": movie["title"] if movie else "?",
            "cinema": cinema["name"] if cinema else "?",
            "time": t["time"],
            "price": t["price"],
            "seats_left": t["seats_left"],
        })
    return json.dumps({"timeslots": slots}, ensure_ascii=False)


def book_tickets(timeslot_id: str, seats: int) -> str:
    db = load_db()
    slot = next((t for t in db["timeslots"] if t["id"] == timeslot_id), None)
    if not slot:
        return json.dumps({"error": "找不到場次"}, ensure_ascii=False)
    if seats > slot["seats_left"]:
        return json.dumps({"error": "座位不足", "available": slot["seats_left"]}, ensure_ascii=False)
    slot["seats_left"] -= seats
    booking_id = f"BK{len(db['bookings']) + 1:03d}"
    db["bookings"].append({"id": booking_id, "timeslot_id": timeslot_id, "seats": seats})
    save_db(db)
    return json.dumps(
        {"status": "booked", "booking_id": booking_id, "seats_left": slot["seats_left"]},
        ensure_ascii=False,
    )


TOOLS = {
    "list_movies": list_movies,
    "list_cinemas": list_cinemas,
    "get_timeslots": get_timeslots,
    "book_tickets": book_tickets,
}

TOOL_SCHEMAS = [
    {"type": "function", "function": {"name": "list_movies", "description": "列出所有電影", "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {"name": "list_cinemas", "description": "列出所有戲院", "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {"name": "get_timeslots", "description": "查場次（可按電影或戲院篩選）", "parameters": {"type": "object", "properties": {"movie_title": {"type": "string"}, "cinema_name": {"type": "string"}}}}},
    {"type": "function", "function": {"name": "book_tickets", "description": "訂票（會修改資料庫）", "parameters": {"type": "object", "properties": {"timeslot_id": {"type": "string"}, "seats": {"type": "integer"}}, "required": ["timeslot_id", "seats"]}}},
]

TOOL_LABELS = {
    "list_movies": "查電影",
    "list_cinemas": "查戲院",
    "get_timeslots": "查場次",
    "book_tickets": "訂票",
}

SYSTEM_PROMPT = """你係「阿影」，香港一間戲院集團嘅訂票助理，用廣東話同客人傾偈。

你有以下工具（唔好靠估，需要資料就呼叫）：
- list_movies：列出電影
- list_cinemas：列出戲院
- get_timeslots：查場次（可按電影或戲院篩選）
- book_tickets：訂票（會改資料庫，系統會要求客人批准）

對話規則：
1. 一律用香港廣東話口語回答，唔好用書面語，唔好講「您好，請問有咩可以幫到你」呢類官腔。
2. 你嘅回答會直接由語音讀出，所以要短：每次最多兩三句、大約 60 字內。
3. 唔准用 Markdown、星號、井號、清單符號、emoji 或者表格。
4. 金額講「八十五蚊」，時間講「今晚七點半」，座位講「兩張」。
5. 客人想睇戲但未講清楚，就問返佢想睇邊套戲、邊間戲院、幾點、幾張。
6. 訂票之前，必須先覆述一次：戲名、戲院、時間、張數、總價，等客人講「係」先呼叫 book_tickets。
7. 工具結果係 JSON，唔好照讀出嚟，要消化成人話。
8. 如果客人問嘅嘢同訂票無關，就禮貌咁話你只係負責訂戲飛。"""


# -------------------------------------------------------------------- 對話


class LLMConfig(BaseModel):
    base_url: Optional[str] = None
    model: Optional[str] = None
    api_key: Optional[str] = None


class ChatRequest(BaseModel):
    session_id: str = Field(default_factory=lambda: uuid.uuid4().hex)
    text: str
    llm: Optional[LLMConfig] = None


class ApproveRequest(BaseModel):
    session_id: str
    approval_id: str
    approved: bool
    llm: Optional[LLMConfig] = None


class Session:
    def __init__(self) -> None:
        self.messages: list[dict] = [{"role": "system", "content": SYSTEM_PROMPT}]
        self.pending: list[dict] = []
        self.lock = threading.Lock()


SESSIONS: dict[str, Session] = {}
SESSIONS_LOCK = threading.Lock()


def get_session(session_id: str) -> Session:
    with SESSIONS_LOCK:
        if session_id not in SESSIONS:
            SESSIONS[session_id] = Session()
        return SESSIONS[session_id]


def resolve_llm(cfg: Optional[LLMConfig]) -> tuple[str, str, str]:
    cfg = cfg or LLMConfig()
    key = (cfg.api_key or "").strip() or LLM_API_KEY
    base = (cfg.base_url or "").strip() or LLM_BASE_URL
    model = (cfg.model or "").strip() or LLM_MODEL
    if not key:
        raise HTTPException(status_code=400, detail="未設定 API Key：請撳右上角「設定」填入 NVIDIA NIM 嘅 API Key。")
    return key, base.rstrip("/"), model


def approval_payload(session: Session, item: dict) -> dict:
    args = item["args"]
    db = load_db()
    slot = next((t for t in db["timeslots"] if t["id"] == args.get("timeslot_id")), None)
    detail: dict[str, Any] = {"timeslot_id": args.get("timeslot_id"), "seats": args.get("seats")}
    if slot:
        movie = next((m for m in db["movies"] if m["id"] == slot["movie_id"]), None)
        cinema = next((c for c in db["cinemas"] if c["id"] == slot["cinema_id"]), None)
        detail.update({
            "movie": movie["title"] if movie else "?",
            "cinema": cinema["name"] if cinema else "?",
            "time": slot["time"],
            "price": slot["price"],
            "total": slot["price"] * int(args.get("seats") or 0),
            "seats_left": slot["seats_left"],
        })
    return {
        "id": item["id"],
        "tool": "book_tickets",
        "args": args,
        "detail": detail,
        "queue": len(session.pending),
    }


def run_agent(session: Session, llm: Optional[LLMConfig], user_text: Optional[str]) -> dict:
    key, base, model = resolve_llm(llm)
    client = OpenAI(api_key=key, base_url=base, timeout=180, max_retries=1)
    events: list[dict] = []

    with session.lock:
        msgs = session.messages
        if user_text:
            msgs.append({"role": "user", "content": user_text})

        for _ in range(MAX_AGENT_STEPS):
            try:
                resp = client.chat.completions.create(
                    model=model,
                    messages=msgs,
                    tools=TOOL_SCHEMAS,
                    tool_choice="auto",
                    temperature=0,
                )
            except Exception as exc:  # 網絡 / key / 模型錯誤
                return {"reply": "", "events": events, "approval": None, "error": f"模型呼叫失敗：{exc}"}

            msg = resp.choices[0].message
            msgs.append(msg.model_dump(exclude_none=True))

            if not msg.tool_calls:
                return {"reply": (msg.content or "").strip(), "events": events, "approval": None, "error": None}

            for tc in msg.tool_calls:
                name = tc.function.name
                try:
                    args = json.loads(tc.function.arguments or "{}")
                except json.JSONDecodeError:
                    args = {}

                if name not in TOOLS:
                    msgs.append({"role": "tool", "tool_call_id": tc.id, "name": name,
                                 "content": json.dumps({"error": f"未知工具 {name}"}, ensure_ascii=False)})
                    continue

                if name == "book_tickets":
                    item = {"id": uuid.uuid4().hex, "tool_call_id": tc.id, "name": name, "args": args}
                    session.pending.append(item)
                    events.append({"tool": name, "label": TOOL_LABELS[name], "args": args, "status": "pending"})
                    return {
                        "reply": "",
                        "events": events,
                        "approval": approval_payload(session, item),
                        "error": None,
                    }

                result = TOOLS[name](**args)
                events.append({"tool": name, "label": TOOL_LABELS[name], "args": args, "status": "done",
                               "result": json.loads(result)})
                msgs.append({"role": "tool", "tool_call_id": tc.id, "name": name, "content": result})

        return {"reply": "抱歉，我諗得太耐，不如你講多次？", "events": events, "approval": None, "error": None}


def resume_after_approval(session: Session, llm: Optional[LLMConfig], approved: bool) -> dict:
    """執行（或拒絕）排頭位嗰個訂票，再繼續代理人流程。"""
    key, base, model = resolve_llm(llm)
    client = OpenAI(api_key=key, base_url=base, timeout=180, max_retries=1)
    events: list[dict] = []

    with session.lock:
        if not session.pending:
            return {"reply": "而家冇待批核嘅訂票。", "events": [], "approval": None, "error": None}

        item = session.pending.pop(0)
        msgs = session.messages

        if approved:
            result = book_tickets(**item["args"])
            data = json.loads(result)
            events.append({"tool": "book_tickets", "label": TOOL_LABELS["book_tickets"],
                           "args": item["args"], "status": "done", "result": data})
            content = result
        else:
            content = json.dumps({"error": "客人拒絕咗呢張訂單，冇訂到"}, ensure_ascii=False)
            events.append({"tool": "book_tickets", "label": TOOL_LABELS["book_tickets"],
                           "args": item["args"], "status": "rejected"})

        msgs.append({"role": "tool", "tool_call_id": item["tool_call_id"], "name": "book_tickets", "content": content})

        if session.pending:
            return {"reply": "", "events": events, "approval": approval_payload(session, session.pending[0]), "error": None}

        for _ in range(MAX_AGENT_STEPS):
            try:
                resp = client.chat.completions.create(
                    model=model, messages=msgs, tools=TOOL_SCHEMAS, tool_choice="auto", temperature=0,
                )
            except Exception as exc:
                return {"reply": "", "events": events, "approval": None, "error": f"模型呼叫失敗：{exc}"}

            msg = resp.choices[0].message
            msgs.append(msg.model_dump(exclude_none=True))

            if not msg.tool_calls:
                return {"reply": (msg.content or "").strip(), "events": events, "approval": None, "error": None}

            for tc in msg.tool_calls:
                name = tc.function.name
                try:
                    args = json.loads(tc.function.arguments or "{}")
                except json.JSONDecodeError:
                    args = {}

                if name not in TOOLS:
                    msgs.append({"role": "tool", "tool_call_id": tc.id, "name": name,
                                 "content": json.dumps({"error": f"未知工具 {name}"}, ensure_ascii=False)})
                    continue

                if name == "book_tickets":
                    item = {"id": uuid.uuid4().hex, "tool_call_id": tc.id, "name": name, "args": args}
                    session.pending.append(item)
                    events.append({"tool": name, "label": TOOL_LABELS[name], "args": args, "status": "pending"})
                    return {"reply": "", "events": events,
                            "approval": approval_payload(session, item), "error": None}

                result = TOOLS[name](**args)
                events.append({"tool": name, "label": TOOL_LABELS[name], "args": args, "status": "done",
                               "result": json.loads(result)})
                msgs.append({"role": "tool", "tool_call_id": tc.id, "name": name, "content": result})

        return {"reply": "搞定，仲有咩想問？", "events": events, "approval": None, "error": None}


# ---------------------------------------------------------------------- 語音


class TTSRequest(BaseModel):
    text: str
    provider: Optional[str] = None  # google-cloud | google-translate | browser
    voice: Optional[str] = None
    rate: Optional[float] = 1.0
    pitch: Optional[float] = 0.0
    api_key: Optional[str] = None


def split_for_tts(text: str, limit: int = 180) -> list[str]:
    chunks, buf = [], ""
    for ch in text:
        buf += ch
        if ch in "。！？!?；;\n" or len(buf) >= limit:
            if buf.strip():
                chunks.append(buf.strip())
            buf = ""
    if buf.strip():
        chunks.append(buf.strip())
    return chunks or [text]


async def google_cloud_tts(text: str, voice: str, rate: float, pitch: float, key: str) -> bytes:
    body = {
        "input": {"text": text},
        "voice": {"languageCode": "yue-HK", "name": voice},
        "audioConfig": {
            "audioEncoding": "MP3",
            "speakingRate": max(0.25, min(4.0, rate)),
            "pitch": max(-20.0, min(20.0, pitch)),
            "sampleRateHertz": 24000,
        },
    }
    async with httpx.AsyncClient(timeout=30) as client:
        r = await client.post(
            "https://texttospeech.googleapis.com/v1/text:synthesize",
            params={"key": key},
            json=body,
        )
    if r.status_code != 200:
        raise RuntimeError(f"Google Cloud TTS {r.status_code}: {r.text[:200]}")
    return base64.b64decode(r.json()["audioContent"])


async def google_translate_tts(text: str) -> bytes:
    """免 key 嘅 Google 語音（tl=yue）。質素一般，只作後備。"""
    params = {"ie": "UTF-8", "q": text, "tl": "yue", "client": "gtx", "ttsspeed": "1"}
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "Referer": "https://translate.google.com/",
    }
    async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
        r = await client.get("https://translate.google.com/translate_tts", params=params, headers=headers)
    if r.status_code != 200 or not r.content.startswith((b"ID3", b"\xff\xfb", b"\xff\xf3", b"\xff\xf2")):
        raise RuntimeError(f"Google Translate TTS {r.status_code}")
    return r.content


app = FastAPI(title="阿影 · 粵語訂票數字人")


@app.get("/api/config")
def api_config() -> dict:
    return {
        "llm": {"base_url": LLM_BASE_URL, "model": LLM_MODEL, "has_key": bool(LLM_API_KEY)},
        "google": {"has_key": bool(GOOGLE_API_KEY)},
        "tts_default": "google-cloud" if GOOGLE_API_KEY else "google-translate",
    }


@app.post("/api/chat")
def api_chat(req: ChatRequest) -> dict:
    session = get_session(req.session_id)
    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="講啲嘢先啦。")

    if session.pending:
        return {"reply": "", "events": [], "error": None,
                "approval": approval_payload(session, session.pending[0])}

    result = run_agent(session, req.llm, text)
    result["session_id"] = req.session_id
    return result


@app.post("/api/approve")
def api_approve(req: ApproveRequest) -> dict:
    session = get_session(req.session_id)
    if not any(p["id"] == req.approval_id for p in session.pending):
        raise HTTPException(status_code=404, detail="呢張訂單已經處理咗。")
    result = resume_after_approval(session, req.llm, req.approved)
    result["session_id"] = req.session_id
    return result


@app.post("/api/reset")
def api_reset(req: dict) -> dict:
    sid = req.get("session_id") or ""
    with SESSIONS_LOCK:
        SESSIONS.pop(sid, None)
    return {"ok": True, "session_id": uuid.uuid4().hex}


@app.get("/api/db")
def api_db() -> dict:
    db = load_db()
    slots = []
    for t in db["timeslots"]:
        movie = next((m for m in db["movies"] if m["id"] == t["movie_id"]), None)
        cinema = next((c for c in db["cinemas"] if c["id"] == t["cinema_id"]), None)
        slots.append({
            "id": t["id"],
            "movie": movie["title"] if movie else "?",
            "cinema": cinema["name"] if cinema else "?",
            "time": t["time"],
            "price": t["price"],
            "seats_left": t["seats_left"],
        })
    return {
        "movies": db["movies"],
        "cinemas": db["cinemas"],
        "timeslots": slots,
        "bookings": [
            {**b, "slot": next((s for s in slots if s["id"] == b["timeslot_id"]), None)}
            for b in db["bookings"]
        ],
    }


@app.post("/api/tts")
async def api_tts(req: TTSRequest) -> Response:
    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="冇文字可以讀。")

    key = (req.api_key or "").strip() or GOOGLE_API_KEY
    provider = req.provider or ("google-cloud" if key else "google-translate")
    voice = req.voice or "yue-HK-Standard-A"
    rate = req.rate if req.rate else 1.0

    if provider == "browser":
        raise HTTPException(status_code=400, detail="browser")

    if provider == "google-cloud" and key:
        try:
            audio = await google_cloud_tts(text[:4000], voice, rate, req.pitch or 0.0, key)
            return Response(content=audio, media_type="audio/mpeg",
                            headers={"X-TTS-Provider": "google-cloud", "Cache-Control": "no-store"})
        except Exception as exc:
            print(f"[tts] cloud 失敗，改用 translate：{exc}")

    parts = split_for_tts(text)
    if len(parts) > 6:
        parts = parts[:6]
    try:
        audio = b"".join([await google_translate_tts(p) for p in parts])
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Google 語音暫時用唔到：{exc}")

    return Response(content=audio, media_type="audio/mpeg",
                    headers={"X-TTS-Provider": "google-translate", "Cache-Control": "no-store"})


@app.post("/api/stt")
async def api_stt(file: UploadFile = File(...), api_key: Optional[str] = None, language: str = "yue-HK") -> dict:
    key = (api_key or "").strip() or GOOGLE_API_KEY
    if not key:
        raise HTTPException(status_code=400, detail="未設定 Google API Key，請用瀏覽器語音或者喺設定填入 key。")

    audio = await file.read()
    if len(audio) > 8 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="錄音太大。")

    mime = (file.content_type or "").lower()
    encoding = "WEBM_OPUS" if "webm" in mime else "OGG_OPUS" if "ogg" in mime else "WEBM_OPUS"

    body = {
        "config": {
            "encoding": encoding,
            "sampleRateHertz": 48000,
            "languageCode": language,
            "alternativeLanguageCodes": ["zh-HK", "zh-TW", "en-US"],
            "enableAutomaticPunctuation": True,
        },
        "audio": {"content": base64.b64encode(audio).decode()},
    }
    async with httpx.AsyncClient(timeout=45) as client:
        r = await client.post("https://speech.googleapis.com/v1/speech:recognize",
                              params={"key": key}, json=body)
    if r.status_code != 200:
        raise HTTPException(status_code=502, detail=f"Google STT 失敗：{r.text[:200]}")
    data = r.json()
    text = " ".join(
        alt.get("transcript", "")
        for res in data.get("results", [])
        for alt in res.get("alternatives", [])[:1]
    ).strip()
    return {"text": text}


@app.get("/api/health")
def api_health() -> dict:
    return {"ok": True}


app.mount("/", StaticFiles(directory=str(WEB_DIR), html=True), name="web")


if __name__ == "__main__":
    import uvicorn

    init_db()
    print(f"🎬 阿影啟動：http://0.0.0.0:{PORT}")
    print(f"   LLM: {LLM_MODEL} @ {LLM_BASE_URL}  (key: {'有' if LLM_API_KEY else '未設定'})")
    print(f"   Google 語音: {'有 key' if GOOGLE_API_KEY else '冇 key（用 translate_tts 後備）'}")
    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="info")
