import os
import re
import unicodedata
import json
import time
import base64
import gzip
import asyncio
import logging
from typing import Any
from datetime import datetime, timezone

import httpx
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import HTMLResponse
from pathlib import Path
from pydantic import BaseModel, Field
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from telethon import TelegramClient, utils
from telethon.sessions import StringSession
from telethon.tl import functions, types
from telethon.errors import SessionPasswordNeededError, FloodWaitError, PhoneCodeInvalidError, PhoneCodeExpiredError, PhoneNumberInvalidError

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("kinocinema-importer")

ADMIN_ID = 2109569429
ADMIN_USERNAME = "omono_v"
API_ID_DEFAULT = 39117455
SOURCE_CHAT_ID = -1003863001827
TARGET_CHAT_ID = -1005854967072
BRIDGE_URL = "https://kinocinema-bot.omonovorg.workers.dev/import-bridge/state"
BRIDGE_SECRET = os.environ.get("IMPORT_BRIDGE_SECRET", "")
ENC_KEY_HEX = os.environ.get("IMPORT_ENCRYPTION_KEY", "")
BATCH_SIZE = 25
SEND_DELAY = 0.30

app = FastAPI(title="KinoCinema Telegram Importer", docs_url=None, redoc_url=None)
lock = asyncio.Lock()

def cipher() -> AESGCM:
    if len(ENC_KEY_HEX) != 64:
        raise RuntimeError("Encryption key is not configured")
    return AESGCM(bytes.fromhex(ENC_KEY_HEX))

def seal(value: dict[str, Any]) -> str:
    nonce = os.urandom(12)
    raw = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    compressed = gzip.compress(raw, compresslevel=6, mtime=0)
    payload = b"GZ1" + compressed if len(compressed) + 3 < len(raw) else b"JS1" + raw
    encrypted = cipher().encrypt(nonce, payload, b"kinocinema-import-v1")
    return base64.urlsafe_b64encode(nonce + encrypted).decode()

def unseal(value: str) -> dict[str, Any]:
    raw = base64.urlsafe_b64decode(value.encode())
    data = cipher().decrypt(raw[:12], raw[12:], b"kinocinema-import-v1")
    if data.startswith(b"GZ1"):
        data = gzip.decompress(data[3:])
    elif data.startswith(b"JS1"):
        data = data[3:]
    return json.loads(data.decode())

async def bridge_request(payload: dict[str, Any], token: str | None = None) -> dict[str, Any]:
    access_token = token or str(payload.get("token") or "")
    if not re.fullmatch(r"[A-Fa-f0-9-]{32,64}", access_token):
        raise RuntimeError("Import access token is missing or invalid")
    data = dict(payload)
    data["token"] = access_token

    last_error: Exception | None = None
    for attempt in range(3):
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=15.0)) as client:
                response = await client.post(
                    BRIDGE_URL,
                    json=data,
                    headers={"X-Import-Bridge-Key": access_token},
                )
            try:
                result = response.json()
            except Exception:
                result = {}
            if response.status_code in (408, 425, 429, 500, 502, 503, 504) and attempt < 2:
                await asyncio.sleep(1.5 * (attempt + 1))
                continue
            if response.status_code >= 500:
                log.error("Cloudflare bridge HTTP %s action=%s body=%s", response.status_code, payload.get("action"), (response.text or "")[:1200])
            if response.status_code >= 400 or not result.get("ok"):
                reason = str(result.get("reason") or "")
                if response.status_code == 403 and reason == "token_not_found_or_expired":
                    detail = "Import havolasi eskirgan yoki bekor qilingan. Botdan yangi import havolasini oling."
                elif response.status_code == 403 and reason == "admin_not_authorized":
                    detail = "Ushbu havola superadmin akkauntiga tegishli emas."
                elif response.status_code == 403:
                    detail = "Cloudflare import havolasini rad etdi. Botdan yangi havola oling."
                elif response.status_code == 401:
                    detail = "Import havolasining token formati noto‘g‘ri."
                else:
                    detail = "Cloudflare import xizmati javob bermadi (" + str(response.status_code) + ")."
                raise HTTPException(status_code=response.status_code if response.status_code >= 400 else 502, detail=detail)
            return result
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            last_error = exc
            log.warning("Cloudflare bridge request timed out or disconnected (attempt %s/3, action=%s)", attempt + 1, payload.get("action"))
            if attempt < 2:
                await asyncio.sleep(1.5 * (attempt + 1))
                continue
        except HTTPException:
            raise

    raise HTTPException(status_code=504, detail="Cloudflare bilan aloqa vaqtincha sekin. Holat saqlangan; keyingi avtomatik urinish davom ettiradi.") from last_error


async def read_state(token: str) -> dict[str, Any]:
    result = await bridge_request({"action": "get", "key": "runtime"}, token)
    value = result.get("value")
    return unseal(value) if value else {}

async def write_state(state: dict[str, Any], token: str) -> None:
    await bridge_request({"action": "set", "key": "runtime", "value": seal(state)}, token)

async def delete_state(token: str) -> None:
    await bridge_request({"action": "delete", "key": "runtime"}, token)

def require_bridge(token: str | None) -> str:
    if not token or not re.fullmatch(r"[A-Fa-f0-9-]{32,64}", token):
        raise HTTPException(status_code=401, detail="Himoyalangan import havolasi noto‘g‘ri yoki eskirgan.")
    return token

def clean_phone(value: str) -> str:
    phone = re.sub(r"[^\d+]", "", value.strip())
    if not re.fullmatch(r"\+?\d{7,15}", phone):
        raise HTTPException(status_code=400, detail="Telefon raqam formati noto‘g‘ri. Masalan: +998901234567")
    return phone if phone.startswith("+") else "+" + phone

async def make_client(state: dict[str, Any]) -> TelegramClient:
    if not state.get("session") or not state.get("api_hash"):
        raise HTTPException(status_code=409, detail="Telegram akkaunt sessiyasi yo‘q. Loginni qaytadan boshlang.")
    client = TelegramClient(
        StringSession(state["session"]),
        int(state.get("api_id") or API_ID_DEFAULT),
        state["api_hash"],
        connection_retries=5,
        request_retries=5,
        timeout=25,
        flood_sleep_threshold=0,
    )
    await client.connect()
    return client

async def check_admin_account(client: TelegramClient) -> dict[str, Any]:
    try:
        authorized = await client.is_user_authorized()
    except Exception as exc:
        log.warning("Telegram authorization check failed: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Telegram sessiyasini tekshirib bo‘lmadi. Internet aloqasini tekshirib qayta urinib ko‘ring.")
    if not authorized:
        raise HTTPException(status_code=401, detail="Telegram sessiyasi saqlangan, lekin akkaunt avtorizatsiyadan o‘tmagan. Telefon raqami va login kodini qayta kiriting.")
    me = await client.get_me()
    if me is None:
        raise HTTPException(status_code=401, detail="Telegram sessiyasida faol akkaunt topilmadi. Eski sessiyani yangilash uchun telefon raqami va login kodini qayta tasdiqlang.")
    username = (getattr(me, "username", None) or "").lower()
    if int(me.id) != ADMIN_ID or username != ADMIN_USERNAME:
        try:
            await client.log_out()
        except Exception:
            await client.disconnect()
        raise HTTPException(status_code=403, detail="Ulangan Telegram akkaunti ruxsat etilmagan. Faqat @omono_v.")
    return {"id": int(me.id), "username": username, "first_name": getattr(me, "first_name", "") or ""}
    
    
async def complete_emoji_login(client: TelegramClient, state: dict[str, Any], token: str) -> dict[str, Any]:
    account = await check_admin_account(client)
    session = client.session.save()
    if not session or len(session) < 40:
        raise HTTPException(status_code=502, detail="Telegram sessiyasi saqlanmadi. Qayta login qiling.")
    state["session"] = session
    state["status"] = "premium_emoji_ready"
    state["completed_at"] = datetime.now(timezone.utc).isoformat()
    state["account_verified"] = True
    await write_state(state, token)
    stored = await read_state(token)
    if stored.get("session") != session or stored.get("purpose") != "emoji":
        raise HTTPException(status_code=502, detail="Shifrlangan Telegram sessiyasi bazadan qayta tekshirilmadi. Loginni qaytadan bajaring.")
    return {"ok": True, "status": "premium_emoji_ready", "import_started": False, "account": account}


async def channel_entity(client: TelegramClient, marked_id: int):
    async for dialog in client.iter_dialogs(limit=1000):
        try:
            if int(utils.get_peer_id(dialog.entity)) == marked_id:
                return dialog.entity
        except Exception:
            continue
    raise HTTPException(status_code=400, detail=f"Telegram akkauntida {marked_id} kanali topilmadi. Avval ikkala kanalga ham a'zo bo‘ling.")

def is_video(message) -> bool:
    if getattr(message, "video", None):
        return True
    document = getattr(message, "document", None)
    if not document:
        return False
    mime = (getattr(document, "mime_type", None) or "").lower()
    if mime.startswith("video/"):
        return True
    for attr in getattr(document, "attributes", []) or []:
        if attr.__class__.__name__ == "DocumentAttributeVideo":
            return True
    return False

CODE_RE = re.compile(r"(?im)^\s*[\W_]*(?:kino\s*kodi|kino\s*kod|kod(?:i)?)\s*[:\-]\s*#?(\d{1,5})\s*$")
CODE_FALLBACK_RE = re.compile(r"(?<!\d)#(\d{1,5})(?!\d)")
CODE_PLAIN_RE = re.compile(r"(?m)^\s*(\d{1,5})\s*$")
TITLE_RE = re.compile(r"(?im)^\s*[\W_]*kino\s*nomi\s*:\s*(.+?)\s*$")
PART_RE = re.compile(r"(?im)^\s*[\W_]*(?:serial\s*)?(?:qismi|qism)\s*:\s*(\d+)\s*/\s*(\d+)\s*$")

def normalize_title(value: str) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).lower().strip()
    text = re.sub(r"^[\W_]*kino\s*nomi\s*[:：]?\s*", "", text, flags=re.I)
    text = re.sub(r"[🎬📺🎞️🍿]", " ", text)
    for apostrophe in ("’", "‘", "ʻ", "ʼ", "'"):
        text = text.replace(apostrophe, "")
    text = re.sub(r"[^\w]+", " ", text, flags=re.UNICODE)
    return re.sub(r"\s+", " ", text).strip()


def build_series_groups(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    buckets: dict[str, list[dict[str, Any]]] = {}
    for item in items:
        key = normalize_title(item.get("title"))
        if key:
            buckets.setdefault(key, []).append(item)

    def source_part(item: dict[str, Any]) -> tuple[int | None, int | None]:
        caption = str(item.get("source_caption") or "")
        match = PART_RE.search(caption)
        if not match:
            return None, None
        return int(match.group(1)), int(match.group(2)) if match.group(2) else None

    candidates: list[list[dict[str, Any]]] = []
    for bucket in buckets.values():
        ordered = sorted(bucket, key=lambda x: int(x["id"]))
        explicit = [x for x in ordered if source_part(x)[0] is not None]
        # Repeated exact normalized titles are one series across the whole
        # source history; message gaps must not split a long-running serial.
        if len(ordered) >= 3:
            candidates.append(ordered)
        elif len(ordered) >= 2 and len(explicit) == len(ordered):
            candidates.append(ordered)

    candidates.sort(key=lambda group: int(group[0]["id"]))
    groups: list[dict[str, Any]] = []
    claimed: set[int] = set()

    for candidate in candidates:
        ordered = [
            x for x in sorted(candidate, key=lambda x: int(x["id"]))
            if int(x["id"]) not in claimed
        ]
        if len(ordered) < 2:
            continue
        claimed.update(int(x["id"]) for x in ordered)

        parsed = {int(x["id"]): source_part(x)[0] for x in ordered}
        declared_totals = [
            source_part(x)[1] for x in ordered if source_part(x)[1] is not None
        ]
        explicit_parts = [p for p in parsed.values() if p is not None]
        unique_explicit = (
            len(explicit_parts) == len(ordered)
            and len(set(explicit_parts)) == len(ordered)
        )
        if unique_explicit:
            assigned = {source_id: int(part) for source_id, part in parsed.items()}
        else:
            # Chronological source message order is the stable fallback.
            assigned = {
                int(item["id"]): position
                for position, item in enumerate(ordered, start=1)
            }

        total = max([
            len(ordered),
            max(assigned.values(), default=0),
            *[int(x) for x in declared_totals],
        ])
        first = ordered[0]
        series_code = str(first.get("source_code") or first["code"])
        title = str(first["title"]).strip()[:180]
        group_items = []

        for item in ordered:
            source_id = int(item["id"])
            source_code = str(item.get("source_code") or item["code"])
            part_number = assigned[source_id]
            display_code = series_code if part_number == 1 else f"{series_code}/{part_number - 1}"

            item["source_code"] = source_code
            item["code"] = display_code
            item["is_series"] = True
            item["series_code"] = series_code
            item["part"] = part_number
            item["total"] = total
            item.setdefault("done", False)
            item.setdefault("attempts", 0)

            group_items.append({
                "source_id": source_id,
                "source_code": source_code,
                "code": display_code,
                "part": part_number,
                "total": total,
            })

        groups.append({
            "title": title,
            "series_code": series_code,
            "total": total,
            "items": group_items,
        })

    for item in items:
        if int(item["id"]) not in claimed:
            item["source_code"] = str(item.get("source_code") or item["code"])
            item["is_series"] = False
            item["series_code"] = None
            item["part"] = None
            item["total"] = None
            item.setdefault("done", False)
            item.setdefault("attempts", 0)

    return groups



def parse_video(message) -> dict[str, Any] | None:
    text = (getattr(message, "message", None) or "").strip()
    code_match = CODE_RE.search(text) or CODE_FALLBACK_RE.search(text) or CODE_PLAIN_RE.search(text)
    if not code_match:
        return None
    code = code_match.group(1)
    if not code or not code.isdigit():
        return None
    title_match = TITLE_RE.search(text)
    title = title_match.group(1).strip() if title_match else ""
    if not title:
        for line in text.splitlines():
            row = line.strip()
            if (
                not row
                or CODE_RE.match(row)
                or CODE_FALLBACK_RE.fullmatch(row)
                or CODE_PLAIN_RE.fullmatch(row)
                or PART_RE.match(row)
                or re.match(r"(?i)^import\s*post\s*id\s*:", row)
            ):
                continue
            title = row[:180]
            break
    if not title:
        title = f"Kino {code}"
    part_match = PART_RE.search(text)
    part = int(part_match.group(1)) if part_match else None
    total = int(part_match.group(2)) if part_match else None
    return {"id": int(message.id), "code": code, "title": title[:180], "part": part, "declared_total": total, "source_caption": text[:4000]}

async def scan_source(client: TelegramClient, token: str) -> dict[str, Any]:
    source = await channel_entity(client, SOURCE_CHAT_ID)
    target = await channel_entity(client, TARGET_CHAT_ID)
    index = await bridge_request({"action": "archive_index"}, token)
    archived_movies = {str(code) for code in index.get("movie_codes", [])}
    archived_movie_pairs = {
        (str(row.get("code") or ""), normalize_title(str(row.get("title") or "")))
        for row in index.get("movie_items", [])
        if row.get("code") is not None and normalize_title(str(row.get("title") or ""))
    }
    archived_episode_codes = {str(row["code"]) for row in index.get("series_episodes", [])}

    items: list[dict[str, Any]] = []
    missing_code = 0
    scanned = 0
    async for message in client.iter_messages(source, reverse=True, limit=10000):
        scanned += 1
        if not is_video(message):
            continue
        parsed = parse_video(message)
        if not parsed:
            missing_code += 1
            continue
        items.append(parsed)
    if not items:
        raise HTTPException(status_code=400, detail="Manba kanalda kodli video topilmadi.")

    for item in items:
        item["source_code"] = str(item["code"])
    series_groups = build_series_groups(items)
    target_import_ids: set[int] = set()
    target_movie_codes: set[str] = set()
    target_movie_pairs: set[tuple[str, str]] = set()
    target_episode_codes: set[str] = set()
    import_re = re.compile(r"(?im)^\s*import\s*post\s*id\s*:\s*(\d+)\s*$")
    async for message in client.iter_messages(target, limit=15000):
        caption = getattr(message, "message", "") or ""
        match = import_re.search(caption)
        if match:
            target_import_ids.add(int(match.group(1)))
        code_match = CODE_RE.search(caption) or CODE_FALLBACK_RE.search(caption)
        if code_match:
            if PART_RE.search(caption):
                target_episode_codes.add(str(code_match.group(1)))
            else:
                target_movie_codes.add(str(code_match.group(1)))
                title_match = TITLE_RE.search(caption)
                if title_match:
                    normalized = normalize_title(title_match.group(1))
                    if normalized:
                        target_movie_pairs.add((str(code_match.group(1)), normalized))

    already = 0
    for item in items:
        code = str(item.get("source_code") or item["code"])
        if item["is_series"]:
            # Episode identifiers are message-specific; codes can repeat across
            # a serial, so only the original source message ID is a safe skip key.
            exists = int(item["id"]) in target_import_ids
        else:
            title_key = normalize_title(str(item.get("title") or ""))
            exists = (
                (code, title_key) in archived_movie_pairs
                or (code, title_key) in target_movie_pairs
                or (code in archived_movies and not archived_movie_pairs)
                or (code in target_movie_codes and not target_movie_pairs)
            )
        if int(item["id"]) in target_import_ids or exists:
            item["done"] = True
            already += 1

    return {
        "items": items,
        "scanned": scanned,
        "video_count": len(items) + missing_code,
        "ready": len(items),
        "missing_code": missing_code,
        "already_imported": already,
        "copied": 0,
        "failed": 0,
        "groups": len(items) - sum(1 for x in items if x["is_series"]),
        "series": len(series_groups),
        "series_groups": series_groups,
        "remaining": sum(1 for item in items if not item["done"]),
    }

def build_caption(item: dict[str, Any]) -> str:
    source = str(item.get("source_caption") or "")
    description: list[str] = []
    for line in source.splitlines():
        row = line.strip()
        if not row:
            if description and description[-1] != "":
                description.append("")
            continue
        if TITLE_RE.match(row) or CODE_RE.match(row) or CODE_FALLBACK_RE.fullmatch(row) or CODE_PLAIN_RE.fullmatch(row) or PART_RE.match(row):
            continue
        if re.match(r"(?i)^serial\s*kodi\s*:", row) or re.match(r"(?i)^import\s*post\s*id\s*:", row):
            continue
        description.append(row)

    header = [
        f"Kino nomi: {item['title']}",
        f"Kino kodi: #{item['code']}",
    ]
    if item.get("is_series"):
        header.append(f"Serial kodi: #{item['series_code']}")
        header.append(f"Serial qismi: {item.get('part') or 1}/{item.get('total') or 1}")
    header_text = "\n".join(header)
    footer = f"Import post ID: {item['id']}"
    description_text = "\n".join(description).strip()
    separator = "\n\n" if description_text else "\n"
    available = max(0, 1024 - len(header_text) - len(separator) - len(footer))
    description_text = description_text[:available].rstrip()
    if description_text:
        return f"{header_text}\n\n{description_text}\n\n{footer}"
    return f"{header_text}\n{footer}"

async def start_import(client: TelegramClient, state: dict[str, Any], token: str) -> dict[str, Any]:
    if state.get("purpose", "import") != "import":
        raise HTTPException(status_code=403, detail="Bu Telegram sessiyasi faqat Premium emoji katalogi uchun. Kino importi bloklangan.")
    account = await check_admin_account(client)
    # Validate source membership and destination posting rights before queuing the scan.
    await channel_entity(client, SOURCE_CHAT_ID)
    target = await channel_entity(client, TARGET_CHAT_ID)
    rights = getattr(target, "admin_rights", None)
    can_post = bool(getattr(target, "creator", False) or getattr(rights, "post_messages", False))
    if not can_post:
        raise HTTPException(status_code=403, detail="@omono_v akkauntida KINO SERVER kanaliga post yuborish huquqi yo‘q. Avval ushbu akkauntga kanal administratori sifatida Post Messages ruxsatini bering.")
    state.update({
        "status": "scanning",
        "account": account,
        "started_at": datetime.now(timezone.utc).isoformat(),
        "last_tick_at": None,
        "pause_until": 0,
        "scan_error": None,
        "sync_run": int(state.get("sync_run") or 0) + 1,
    })
    state.pop("job", None)
    state.pop("summary", None)
    state["session"] = client.session.save()
    state["ui_token"] = token
    await write_state(state, token)
    return {"status": "scanning", "ready": 0, "missing_code": 0, "already_imported": 0, "series": 0}

@app.get("/")
async def home():
    return {"ok": True, "service": "kinocinema-importer"}

@app.get("/health")
async def health():
    return {"ok": True, "service": "kinocinema-importer", "version": "1.0.0"}

@app.post("/bridge/set-credentials")
async def set_credentials(payload: dict[str, Any], x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    api_hash = str(payload.get("api_hash", "")).strip()
    if not re.fullmatch(r"[0-9a-fA-F]{32}", api_hash):
        raise HTTPException(status_code=400, detail="API_HASH 32 ta hexadecimal belgidan iborat bo‘lishi kerak.")
    identity = await bridge_request({"action": "validate_token"}, token)
    purpose = str(identity.get("purpose") or "import")
    if purpose not in ("import", "emoji"):
        raise HTTPException(status_code=403, detail="Telegram sessiyasi uchun ruxsat turi noto‘g‘ri.")
    async with lock:
        state = await read_state(token)
        if state.get("status") in ("scanning", "importing"):
            raise HTTPException(status_code=409, detail="Import davom etmoqda.")
        state = {
            "api_id": API_ID_DEFAULT,
            "api_hash": api_hash,
            "ui_token": str(payload.get("ui_token") or token),
            "purpose": purpose,
            "status": "credentials_ready",
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        await write_state(state, token)
    return {"ok": True}

@app.post("/bridge/request-code")
async def request_code(payload: dict[str, Any], x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    phone = clean_phone(str(payload.get("phone", "")))
    async with lock:
        state = await read_state(token)
        if not state.get("api_hash"):
            raise HTTPException(status_code=409, detail="Avval API ma'lumotlarini kiriting.")
        client = TelegramClient(StringSession(), int(state.get("api_id") or API_ID_DEFAULT), state["api_hash"], connection_retries=5, request_retries=5, timeout=25)
        try:
            await client.connect()
            sent = await client.send_code_request(phone)
            state.update({
                "session": client.session.save(),
                "phone": phone,
                "phone_code_hash": sent.phone_code_hash,
                "status": "code_sent",
                "code_sent_at": datetime.now(timezone.utc).isoformat(),
            })
            await write_state(state, token)
        except PhoneNumberInvalidError:
            raise HTTPException(status_code=400, detail="Telegram telefon raqamini qabul qilmadi. Raqamni xalqaro formatda yuboring.")
        except Exception as exc:
            log.warning("Telegram code request failed: %s", type(exc).__name__)
            raise HTTPException(status_code=502, detail="Telegram kod yubora olmadi. Raqamni va API ma'lumotlarini tekshiring.")
        finally:
            await client.disconnect()
    return {"ok": True, "sent": True}

@app.post("/bridge/verify-code")
async def verify_code(payload: dict[str, Any], x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    code = re.sub(r"\D", "", str(payload.get("code", "")))
    if not re.fullmatch(r"\d{3,8}", code):
        raise HTTPException(status_code=400, detail="Telegram kodi formati noto‘g‘ri.")
    async with lock:
        state = await read_state(token)
        if state.get("status") != "code_sent":
            raise HTTPException(status_code=409, detail="Kod so‘rash bosqichi topilmadi. Telefon raqamini qayta yuboring.")
        client = await make_client(state)
        try:
            try:
                await client.sign_in(phone=state["phone"], code=code, phone_code_hash=state["phone_code_hash"])
            except SessionPasswordNeededError:
                state["session"] = client.session.save()
                state["status"] = "password_needed"
                await write_state(state, token)
                return {"ok": True, "status": "password_needed"}
            if state.get("purpose") == "emoji":
                return await complete_emoji_login(client, state, token)
            scan = await start_import(client, state, token)
            return {"ok": True, "status": scan.get("status", "scanning"), "ready": scan["ready"], "missing_code": scan["missing_code"], "already_imported": scan["already_imported"], "series": scan["series"]}
        except PhoneCodeInvalidError:
            raise HTTPException(status_code=400, detail="Telegram kodi noto‘g‘ri. Yangi kod so‘rang yoki qayta kiriting.")
        except PhoneCodeExpiredError:
            state["status"] = "credentials_ready"
            state.pop("phone_code_hash", None)
            await write_state(state, token)
            raise HTTPException(status_code=400, detail="Telegram kodi eskirgan. Telefon raqamini qayta yuboring.")
        except HTTPException:
            raise
        except Exception as exc:
            log.warning("Telegram code verification failed: %s", type(exc).__name__)
            raise HTTPException(status_code=502, detail="Telegram akkauntini tasdiqlab bo‘lmadi. Kod va raqamni tekshiring.")
        finally:
            await client.disconnect()

@app.post("/bridge/verify-password")
async def verify_password(payload: dict[str, Any], x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    password = str(payload.get("password", ""))
    if not password or len(password) > 256:
        raise HTTPException(status_code=400, detail="2FA parolini kiriting.")
    async with lock:
        state = await read_state(token)
        if state.get("status") != "password_needed":
            raise HTTPException(status_code=409, detail="2FA bosqichi faol emas.")
        client = await make_client(state)
        try:
            await client.sign_in(password=password)
            if state.get("purpose") == "emoji":
                return await complete_emoji_login(client, state, token)
            scan = await start_import(client, state, token)
            return {"ok": True, "status": scan.get("status", "scanning"), "ready": scan["ready"], "missing_code": scan["missing_code"], "already_imported": scan["already_imported"], "series": scan["series"]}
        except HTTPException:
            raise
        except Exception as exc:
            log.warning("Telegram 2FA verification failed: %s", type(exc).__name__)
            raise HTTPException(status_code=401, detail="2FA paroli noto‘g‘ri yoki Telegram kirishni rad etdi.")
        finally:
            await client.disconnect()

async def logout_and_clear(state: dict[str, Any], token: str) -> None:
    try:
        client = await make_client(state)
        try:
            await client.log_out()
        finally:
            await client.disconnect()
    except Exception:
        pass
    ui_token = str(state.get("ui_token") or token)
    for key in ("session", "api_hash", "phone", "phone_code_hash", "api_id", "pause_until"):
        state.pop(key, None)
    state.pop("ui_token", None)
    state["status"] = "completed"
    state["completed_at"] = datetime.now(timezone.utc).isoformat()
    await write_state(state, ui_token)

@app.post("/bridge/tick")
async def tick(x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    async with lock:
        state = await read_state(token)
        if state.get("status") not in ("scanning", "importing"):
            if state.get("status") == "ready":
                return {
                    "ok": True,
                    "active": False,
                    "status": "ready",
                    "sync_run": state.get("sync_run", 0),
                    **(state.get("summary") or {}),
                }
            return {"ok": True, "active": False, "status": state.get("status", "idle")}
        if float(state.get("pause_until") or 0) > time.time():
            return {"ok": True, "active": True, "paused": True, "status": "paused", "retry_at": int(state["pause_until"])}
        client = await make_client(state)
        copied_this_tick = 0
        if state.get("status") == "scanning":
            try:
                await check_admin_account(client)
                scan = await scan_source(client, token)
                state["job"] = scan
                state["status"] = "importing"
                state["scan_error"] = None
                state["session"] = client.session.save()
                await write_state(state, token)
                return {"ok": True, "active": True, "status": "importing", "copied": scan["copied"], "failed": scan["failed"], "total": scan["ready"], "remaining": scan["ready"] - scan["copied"], "copied_this_tick": 0, "series": scan["series"], "missing_code": scan["missing_code"]}
            except FloodWaitError as exc:
                state["pause_until"] = time.time() + int(exc.seconds) + 5
                state["scan_error"] = "Telegram vaqtinchalik cheklov qo‘ydi."
                await write_state(state, token)
                return {"ok": True, "active": True, "status": "scanning", "paused": True, "retry_after": int(exc.seconds)}
            except HTTPException as exc:
                state["status"] = "failed"
                state["scan_error"] = exc.detail
                await write_state(state, token)
                return {"ok": False, "active": False, "status": "failed", "error": str(exc.detail)}
            except Exception as exc:
                state["scan_error"] = type(exc).__name__
                await write_state(state, token)
                return {"ok": False, "active": True, "status": "scanning", "error": "Manba va maqsad kanal tarixini tekshirishda vaqtinchalik xato.", "error_type": type(exc).__name__}
            finally:
                await client.disconnect()
        try:
            await check_admin_account(client)
            source = await channel_entity(client, SOURCE_CHAT_ID)
            target = await channel_entity(client, TARGET_CHAT_ID)
            job = state["job"]
            items = job["items"]
            # Recover any copy which reached the target just before a process restart.
            recent_re = re.compile(r"(?im)^\s*import\s*post\s*id\s*:\s*(\d+)\s*$")
            recent_done: set[int] = set()
            async for recent in client.iter_messages(target, limit=60):
                match = recent_re.search(getattr(recent, "message", "") or "")
                if match:
                    recent_done.add(int(match.group(1)))
            for item in items:
                if item["id"] in recent_done and not item.get("done"):
                    item["done"] = True
                    job["copied"] += 1
            pending = [item for item in items if not item.get("done")][:BATCH_SIZE]
            for item in pending:
                messages = await client.get_messages(source, ids=item["id"])
                message = messages[0] if isinstance(messages, (list, tuple)) and messages else messages
                if not message or not getattr(message, "media", None) or not is_video(message):
                    item["done"] = True
                    item["failed"] = "source_media_missing"
                    job["failed"] += 1
                    job["copied"] += 0
                    await write_state(state, token)
                    continue
                try:
                    await client.send_file(target, message.media, caption=build_caption(item), force_document=False, supports_streaming=True)
                    item["done"] = True
                    item["attempts"] = int(item.get("attempts", 0)) + 1
                    job["copied"] += 1
                    copied_this_tick += 1
                    state["session"] = client.session.save()
                    await write_state(state, token)
                    await asyncio.sleep(SEND_DELAY)
                except FloodWaitError as exc:
                    state["pause_until"] = time.time() + int(exc.seconds) + 5
                    state["session"] = client.session.save()
                    await write_state(state, token)
                    return {"ok": True, "active": True, "paused": True, "retry_after": int(exc.seconds), "copied": job["copied"], "total": job["ready"]}
                except Exception as exc:
                    item["attempts"] = int(item.get("attempts", 0)) + 1
                    item["last_error"] = type(exc).__name__
                    if item["attempts"] >= 3:
                        item["done"] = True
                        item["failed"] = type(exc).__name__
                        job["failed"] += 1
                    state["session"] = client.session.save()
                    await write_state(state, token)
                    if not item["done"]:
                        break
            job["items"] = items
            job["updated_at"] = datetime.now(timezone.utc).isoformat()
            state["last_tick_at"] = job["updated_at"]
            await write_state(state, token)
            remaining = sum(1 for item in items if not item.get("done"))
            if remaining == 0:
                summary = {
                    "copied": job["copied"],
                    "failed": job["failed"],
                    "total": job["ready"],
                    "missing_code": job["missing_code"],
                    "already_imported": job["already_imported"],
                    "series": job["series"],
                }
                state["summary"] = summary
                state["status"] = "ready"
                state["ready_at"] = datetime.now(timezone.utc).isoformat()
                state.pop("job", None)
                await write_state(state, token)
                return {"ok": True, "active": False, "status": "ready", "sync_run": state.get("sync_run", 1), **summary}
            return {
                "ok": True,
                "active": True,
                "status": "importing",
                "copied": job["copied"],
                "failed": job["failed"],
                "total": job["ready"],
                "remaining": remaining,
                "copied_this_tick": copied_this_tick,
                "series": job["series"],
                "missing_code": job["missing_code"],
            }
        except FloodWaitError as exc:
            state["pause_until"] = time.time() + int(exc.seconds) + 5
            state["session"] = client.session.save()
            await write_state(state, token)
            return {"ok": True, "active": True, "paused": True, "retry_after": int(exc.seconds)}
        except HTTPException:
            raise
        except Exception as exc:
            log.warning("Import tick failed: %s", type(exc).__name__)
            state["last_error"] = type(exc).__name__
            state["session"] = client.session.save()
            await write_state(state, token)
            return {"ok": False, "active": True, "error": "Telegram kanaliga ulanish yoki ko‘chirishda vaqtinchalik xato.", "error_type": type(exc).__name__}
        finally:
            await client.disconnect()

@app.post("/bridge/start-sync")
async def start_sync(x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    async with lock:
        state = await read_state(token)
        if state.get("purpose", "import") != "import":
            raise HTTPException(status_code=403, detail="Bu sessiya faqat Premium emoji uchun; kino importi o‘chirilgan.")
        if not state.get("session") or not state.get("api_hash"):
            raise HTTPException(status_code=409, detail="Telegram akkaunt sessiyasi yo‘q. Avval himoyalangan sahifadan bir marta ulang.")
        if state.get("status") in ("scanning", "importing"):
            raise HTTPException(status_code=409, detail="Sinxronlash allaqachon davom etmoqda.")
        client = await make_client(state)
        try:
            result = await start_import(client, state, token)
            return {"ok": True, **result, "sync_run": state.get("sync_run", 1)}
        finally:
            await client.disconnect()

async def repair_series_state(client: TelegramClient, state: dict[str, Any], token: str) -> dict[str, Any]:
    job = state.get("job") or {}
    items = job.get("items") or []

    repair = state.get("series_repair") or {}
    # Rebuild the compact migration plan from the original source captions on
    # every batch. Do not persist a second full copy of every series group:
    # that made the encrypted runtime exceed the D1 value size limit.
    groups = build_series_groups(items)
    if not groups:
        raise HTTPException(status_code=409, detail="Tuzatish uchun serial guruhlari topilmadi.")

    if repair.get("complete"):
        return {
            "ok": True,
            "already_repaired": True,
            **repair,
            "remaining": job.get("remaining", 0),
        }

    if not repair:
        repair = {
            "groups_total": len(groups),
            "groups_done": 0,
            "migrated": 0,
            "placeholders": 0,
            "captions_edited": 0,
            "caption_edit_errors": 0,
            "complete": False,
            "started_at": datetime.now(timezone.utc).isoformat(),
            "batch_size": 6,
        }
        state["series_repair"] = repair

    cursor = int(repair.get("groups_done") or 0)
    batch_size = max(1, min(int(repair.get("batch_size") or 6), 8))
    batch = groups[cursor:cursor + batch_size]
    if not batch:
        repair["complete"] = True
        repair["completed_at"] = datetime.now(timezone.utc).isoformat()
        state["series_repair"] = repair
        state["job"] = job
        await write_state(state, token)
        return {"ok": True, **repair, "remaining": job.get("remaining", 0)}

    result = await bridge_request({"action": "migrate_series", "groups": batch}, token)
    if not result.get("ok"):
        raise HTTPException(status_code=502, detail="Serial bazasi migratsiyasi bajarilmadi.")

    records_by_source = {
        int(row["source_message_id"]): row
        for row in (result.get("records") or [])
        if row.get("source_message_id") is not None
    }
    target = await channel_entity(client, TARGET_CHAT_ID)
    by_id = {int(item["id"]): item for item in items}
    edited = 0
    edit_errors = 0

    for source_id, record in records_by_source.items():
        item = by_id.get(source_id)
        if not item:
            continue
        item["is_series"] = True
        item["source_code"] = str(item.get("source_code") or item.get("original_code") or record.get("source_code") or item.get("code") or "")
        item["code"] = str(record.get("code") or item.get("code") or "")
        item["series_code"] = str(record.get("series_code") or item.get("series_code") or item["source_code"])
        item["part"] = int(record.get("part") or item.get("part") or 1)
        item["total"] = int(record.get("total") or item.get("total") or 1)
        if record.get("title"):
            item["title"] = str(record["title"])[:180]
        if record.get("storage_message_id"):
            try:
                await client.edit_message(
                    target,
                    int(record["storage_message_id"]),
                    build_caption(item),
                )
                edited += 1
            except Exception as exc:
                edit_errors += 1
                item["caption_edit_error"] = type(exc).__name__
            if edited and edited % 20 == 0:
                await asyncio.sleep(0.25)

    repair["groups_done"] = min(len(groups), cursor + len(batch))
    repair["groups_total"] = len(groups)
    repair["migrated"] = int(repair.get("migrated") or 0) + int(result.get("migrated") or 0)
    repair["placeholders"] = int(repair.get("placeholders") or 0) + int(result.get("placeholders") or 0)
    repair["captions_edited"] = int(repair.get("captions_edited") or 0) + edited
    repair["caption_edit_errors"] = int(repair.get("caption_edit_errors") or 0) + edit_errors
    repair["last_batch_at"] = datetime.now(timezone.utc).isoformat()
    repair["complete"] = repair["groups_done"] >= len(groups)
    if repair["complete"]:
        repair["completed_at"] = datetime.now(timezone.utc).isoformat()

    # Retain only the canonical source items and aggregate counters. The group
    # plan is deterministic and reconstructed from source_caption next time.
    job["items"] = items
    job["series"] = len(groups)
    job["remaining"] = sum(1 for item in items if not item.get("done"))
    job["updated_at"] = datetime.now(timezone.utc).isoformat()
    state["job"] = job
    job.pop("series_groups", None)
    state["series_repair"] = repair
    state.pop("series_repair_groups", None)
    state["session"] = client.session.save()
    await write_state(state, token)

    return {
        "ok": True,
        **repair,
        "batch_migrated": int(result.get("migrated") or 0),
        "batch_placeholders": int(result.get("placeholders") or 0),
        "batch_captions_edited": edited,
        "batch_caption_edit_errors": edit_errors,
        "remaining": job["remaining"],
    }



@app.post("/bridge/repair-series")
async def repair_series_endpoint(x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    async with lock:
        state = await read_state(token)
        if state.get("status") != "importing" or not state.get("job"):
            raise HTTPException(status_code=409, detail="Davom etayotgan import holati topilmadi.")
        repair = state.get("series_repair") or {}
        if repair.get("complete"):
            return {"ok": True, "already_repaired": True, **repair}
        client = await make_client(state)
        try:
            await check_admin_account(client)
            return await repair_series_state(client, state, token)
        finally:
            await client.disconnect()



@app.post("/bridge/reset-series-repair")
async def reset_series_repair_endpoint(x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    async with lock:
        state = await read_state(token)
        if state.get("status") != "importing" or not state.get("job"):
            raise HTTPException(status_code=409, detail="Davom etayotgan import holati topilmadi.")

        client = await make_client(state)
        try:
            await check_admin_account(client)
            target = await channel_entity(client, TARGET_CHAT_ID)
            imported_ids: set[int] = set()
            import_re = re.compile(r"(?im)^\s*import\s*post\s*id\s*:\s*(\d+)\s*$")
            async for message in client.iter_messages(target, limit=15000):
                match = import_re.search(getattr(message, "message", "") or "")
                if match:
                    imported_ids.add(int(match.group(1)))

            job = state["job"]
            items = job.get("items") or []
            for item in items:
                item["source_code"] = str(item.get("source_code") or item.get("code") or "")
                item["done"] = int(item.get("id") or 0) in imported_ids
                item["attempts"] = 0
                item.pop("caption_edit_error", None)
                item.pop("last_error", None)

            groups = build_series_groups(items)
            if not groups:
                raise HTTPException(status_code=409, detail="Serial guruhlari qayta aniqlanmadi.")

            state["series_repair"] = {
                "groups_total": len(groups),
                "groups_done": 0,
                "migrated": 0,
                "placeholders": 0,
                "captions_edited": 0,
                "caption_edit_errors": 0,
                "complete": False,
                "started_at": datetime.now(timezone.utc).isoformat(),
                "batch_size": 6,
                "reset_reason": "rebuild_from_original_source_captions",
            }
            job["items"] = items
            job["series"] = len(groups)
            job["remaining"] = sum(1 for item in items if not item["done"])
            job["updated_at"] = datetime.now(timezone.utc).isoformat()
            job.pop("series_groups", None)
            state["job"] = job
            state.pop("series_repair_groups", None)
            state["last_tick_at"] = None
            state["session"] = client.session.save()
            await write_state(state, token)
            return {
                "ok": True,
                "groups_total": len(groups),
                "items": len(items),
                "already_in_archive": len(imported_ids),
                "remaining": job["remaining"],
                "series_preview": [
                    {
                        "title": group["title"],
                        "series_code": group["series_code"],
                        "parts": len(group["items"]),
                        "codes": [x["code"] for x in group["items"][:4]],
                    }
                    for group in groups[:12]
                ],
            }
        finally:
            await client.disconnect()


@app.post("/bridge/inspect-target-messages")
async def inspect_target_messages(payload: dict[str, Any], x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    ids = [int(x) for x in (payload.get("message_ids") or [])[:10] if str(x).isdigit()]
    if not ids:
        raise HTTPException(status_code=400, detail="Xabar ID ro'yxati bo'sh.")
    async with lock:
        state = await read_state(token)
        if not state.get("session") or not state.get("api_hash"):
            raise HTTPException(status_code=409, detail="Telegram akkaunt sessiyasi mavjud emas.")
        client = await make_client(state)
        try:
            await check_admin_account(client)
            target = await channel_entity(client, TARGET_CHAT_ID)
            inspected = []
            for message_id in ids:
                messages = await client.get_messages(target, ids=message_id)
                message = messages[0] if isinstance(messages, (list, tuple)) and messages else messages
                if not message:
                    inspected.append({"message_id": message_id, "found": False})
                    continue
                media = getattr(message, "media", None)
                document = getattr(media, "document", None) if media else None
                inspected.append({
                    "message_id": int(getattr(message, "id", message_id)),
                    "found": True,
                    "caption": str(getattr(message, "message", "") or "")[:1000],
                    "date": getattr(message, "date", None).isoformat() if getattr(message, "date", None) else None,
                    "has_media": bool(media),
                    "mime_type": getattr(document, "mime_type", None) if document else None,
                    "grouped_id": int(getattr(message, "grouped_id", 0) or 0),
                })
            await bridge_request({"action": "store_inspection", "inspection": inspected}, token)
            return {"ok": True, "messages": inspected}
        finally:
            await client.disconnect()


@app.post("/bridge/status")
async def status(x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    state = await read_state(token)
    job = state.get("job") or {}
    summary = state.get("summary") or {}
    return {
        "ok": True,
        "status": state.get("status", "idle"),
        "purpose": state.get("purpose", "import"),
        "copied": job.get("copied", summary.get("copied", 0)),
        "failed": job.get("failed", summary.get("failed", 0)),
        "total": job.get("ready", summary.get("total", 0)),
        "missing_code": job.get("missing_code", summary.get("missing_code", 0)),
        "series": job.get("series", summary.get("series", 0)),
        "sync_run": state.get("sync_run", 0),
        "has_session": bool(state.get("session") and state.get("api_hash")),
        "series_repair": state.get("series_repair"),
    }


@app.post("/bridge/premium-emoji-catalog")
async def premium_emoji_catalog(x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    identity = await bridge_request({"action": "validate_token"}, token)
    if identity.get("purpose") != "emoji":
        raise HTTPException(status_code=403, detail="Bu token faqat Premium emoji katalogi uchun emas.")
    async with lock:
        state = await read_state(token)
        if state.get("purpose") != "emoji":
            raise HTTPException(status_code=403, detail="Sessiya emoji-only rejimida emas.")
        client = await make_client(state)
        try:
            account = await check_admin_account(client)
            installed = await client(functions.messages.GetEmojiStickersRequest(hash=0))
            featured = await client(functions.messages.GetFeaturedEmojiStickersRequest(hash=0))
            refs: list[tuple[Any, str]] = []
            seen: set[int] = set()
            for label, collection in (
                ("installed", getattr(installed, "sets", []) or []),
                ("featured", getattr(featured, "sets", []) or []),
            ):
                for covered in collection:
                    sticker_set = getattr(covered, "set", None) or covered
                    set_id = int(getattr(sticker_set, "id", 0) or 0)
                    access_hash = int(getattr(sticker_set, "access_hash", 0) or 0)
                    if not set_id or not access_hash or set_id in seen:
                        continue
                    seen.add(set_id)
                    refs.append((sticker_set, label))
                    if len(refs) >= 200:
                        break
                if len(refs) >= 200:
                    break

            candidates: list[dict[str, Any]] = []
            for sticker_set, source in refs:
                try:
                    full = await client(functions.messages.GetStickerSetRequest(
                        stickerset=types.InputStickerSetID(
                            id=int(sticker_set.id),
                            access_hash=int(sticker_set.access_hash),
                        ),
                        hash=0,
                    ))
                except Exception as exc:
                    log.info("Could not inspect emoji set %s (%s)", getattr(sticker_set, "short_name", ""), type(exc).__name__)
                    continue

                pack_title = str(getattr(getattr(full, "set", None), "title", None) or getattr(sticker_set, "title", "") or "")
                pack_short_name = str(getattr(getattr(full, "set", None), "short_name", None) or getattr(sticker_set, "short_name", "") or "")
                for document in (getattr(full, "documents", []) or []):
                    custom = next(
                        (attribute for attribute in (getattr(document, "attributes", []) or [])
                         if attribute.__class__.__name__ == "DocumentAttributeCustomEmoji"),
                        None,
                    )
                    if custom is None:
                        continue
                    # The 'free' flag marks emoji that do not require Premium.
                    if bool(getattr(custom, "free", False)):
                        continue
                    alt = unicodedata.normalize("NFKC", str(getattr(custom, "alt", "") or "").strip())
                    document_id = str(getattr(document, "id", "") or "")
                    if not alt or not document_id:
                        continue
                    mime = str(getattr(document, "mime_type", "") or "")
                    animated = mime == "application/x-tgsticker" or mime.startswith("video/")
                    candidates.append({
                        "id": document_id,
                        "alt": alt,
                        "animated": animated,
                        "mime_type": mime,
                        "pack_title": pack_title[:100],
                        "pack_short_name": pack_short_name[:100],
                        "source": source,
                    })

            # Keep the strongest candidate for every alt emoji. Prefer animated,
            # already-installed packs, and packs with visual/animation hints in the title.
            def score(item: dict[str, Any]) -> tuple[int, int, int]:
                title = item["pack_title"].lower()
                visual = sum(word in title for word in ("premium", "animated", "3d", "neon", "gold", "glow", "cute", "luxury"))
                alphabet_bonus = sum(word in title for word in ("alphabet", "letter", "letters", "font", "text", "typography"))
                number_bonus = sum(word in title for word in ("number", "numbers", "digit", "digits"))
                return (
                    int(bool(item["animated"])),
                    int(item["source"] == "installed"),
                    visual + alphabet_bonus * 3 + number_bonus * 2,
                )

            best: dict[str, dict[str, Any]] = {}
            for item in candidates:
                old = best.get(item["alt"])
                if old is None or score(item) > score(old):
                    best[item["alt"]] = item
            selected = sorted(
                best.values(),
                key=lambda item: (
                    not bool(item["animated"]),
                    item["source"] != "installed",
                    item["alt"],
                ),
            )
            premium_map = {
                str(item["alt"]): str(item["id"])
                for item in selected
                if item.get("animated") and item.get("alt") and str(item.get("id", "")).isdigit()
            }
            if not premium_map:
                raise HTTPException(status_code=422, detail="Telegram akkauntingizdan animatsion Premium Custom Emoji topilmadi. Telegram sozlamalarida Premium emoji to‘plamlarini o‘rnating va qayta urinib ko‘ring.")
            letter_count = sum(1 for glyph in premium_map if len(glyph) == 1 and glyph.isalpha() and glyph.isascii())
            digit_count = sum(1 for glyph in premium_map if glyph and glyph[0] in "0123456789" and all(ord(char) in (0xFE0F, 0x20E3) for char in glyph[1:]))
            state["session"] = client.session.save()
            await write_state(state, token)
            stored = await bridge_request({"action": "store_emoji_map", "emoji_map": premium_map}, token)
            return {
                "ok": True,
                "account": account,
                "mapped_custom_emojis": int(stored.get("stored") or len(premium_map)),
                "installed_custom_emoji_sets": len(getattr(installed, "sets", []) or []),
                "featured_custom_emoji_sets": len(getattr(featured, "sets", []) or []),
                "scanned_emoji_sets": len(refs),
                "candidate_emoji_count": len(candidates),
                "letter_emoji_count": letter_count,
                "digit_emoji_count": digit_count,
                "premium_custom_emojis": selected[:500],
                "animated_count": sum(1 for item in selected if item["animated"]),
            }
        finally:
            await client.disconnect()

@app.post("/bridge/cancel")
async def cancel(x_import_bridge_key: str | None = Header(default=None)):
    token = require_bridge(x_import_bridge_key)
    async with lock:
        state = await read_state(token)
        if state.get("session"):
            await logout_and_clear(state, token)
        await delete_state(token)
        try:
            await bridge_request({"action": "revoke_token"}, token)
        except Exception:
            log.warning("Could not revoke cancelled importer token")
        return {"ok": True, "status": "cancelled"}



def _ui_token(authorization: str | None) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Himoyalangan havola yo‘q yoki eskirgan.")
    token = authorization[7:].strip()
    if not re.fullmatch(r"[A-Fa-f0-9-]{32,64}", token):
        raise HTTPException(status_code=401, detail="Himoyalangan havola noto‘g‘ri.")
    return token

async def _require_ui(authorization: str | None) -> str:
    token = _ui_token(authorization)
    result = await bridge_request({"action": "validate_token"}, token)
    if int(result.get("user_id") or 0) != ADMIN_ID:
        raise HTTPException(status_code=403, detail="Faqat superadmin uchun.")
    return token

@app.get("/login", response_class=HTMLResponse)
async def login_page():
    page = Path("/app/login.html").read_text(encoding="utf-8")
    return HTMLResponse(page, headers={
        "Cache-Control": "no-store, max-age=0",
        "Pragma": "no-cache",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    })

@app.post("/ui/check")
async def ui_check(authorization: str | None = Header(default=None)):
    await _require_ui(authorization)
    return {"ok": True}

@app.post("/ui/credentials")
async def ui_credentials(payload: dict[str, Any], authorization: str | None = Header(default=None)):
    token = await _require_ui(authorization)
    data = dict(payload)
    data["ui_token"] = token
    return await set_credentials(data, token)

@app.post("/ui/request-code")
async def ui_request_code(payload: dict[str, Any], authorization: str | None = Header(default=None)):
    token = await _require_ui(authorization)
    return await request_code(payload, token)

@app.post("/ui/verify-code")
async def ui_verify_code(payload: dict[str, Any], authorization: str | None = Header(default=None)):
    token = await _require_ui(authorization)
    return await verify_code(payload, token)

@app.post("/ui/verify-password")
async def ui_verify_password(payload: dict[str, Any], authorization: str | None = Header(default=None)):
    token = await _require_ui(authorization)
    return await verify_password(payload, token)

@app.post("/ui/status")
async def ui_status(authorization: str | None = Header(default=None)):
    token = await _require_ui(authorization)
    state = await read_state(token)
    job = state.get("job") or {}
    summary = state.get("summary") or {}
    result = {
        "ok": True,
        "status": state.get("status", "idle"),
        "purpose": state.get("purpose", "import"),
        "copied": job.get("copied", summary.get("copied", 0)),
        "failed": job.get("failed", summary.get("failed", 0)),
        "total": job.get("ready", summary.get("total", 0)),
        "missing_code": job.get("missing_code", summary.get("missing_code", 0)),
        "series": job.get("series", summary.get("series", 0)),
        "error": state.get("scan_error"),
        "sync_run": state.get("sync_run", 0),
        "has_session": bool(state.get("session") and state.get("api_hash")),
        "series_repair": state.get("series_repair"),
    }
    return result

@app.post("/ui/sync")
async def ui_sync(authorization: str | None = Header(default=None)):
    token = await _require_ui(authorization)
    return await start_sync(token)

@app.post("/ui/premium-emoji-reset")
async def ui_premium_emoji_reset(authorization: str | None = Header(default=None)):
    token = await _require_ui(authorization)
    state = await read_state(token)
    if state.get("purpose") != "emoji":
        raise HTTPException(status_code=403, detail="Bu havola Premium emoji ulash uchun emas.")
    api_hash = str(state.get("api_hash") or "")
    if not api_hash:
        raise HTTPException(status_code=409, detail="API_HASH yo‘q. Yangi Premium ulash havolasini oling.")
    fresh_state = {
        "api_id": API_ID_DEFAULT,
        "api_hash": api_hash,
        "ui_token": token,
        "purpose": "emoji",
        "status": "credentials_ready",
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    await write_state(fresh_state, token)
    return {"ok": True, "status": "credentials_ready", "login_required": True}


@app.post("/ui/premium-emoji-sync")
async def ui_premium_emoji_sync(authorization: str | None = Header(default=None)):
    token = await _require_ui(authorization)
    return await premium_emoji_catalog(token)


@app.post("/ui/cancel")
async def ui_cancel(authorization: str | None = Header(default=None)):
    token = await _require_ui(authorization)
    return await cancel(token)

@app.exception_handler(Exception)
async def generic_error_handler(request, exc):
    from fastapi.responses import JSONResponse
    if isinstance(exc, HTTPException):
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail}, headers=exc.headers)
    log.exception("Unhandled importer error: %s", type(exc).__name__)
    return JSONResponse(status_code=500, content={"detail": "Import xizmatida ichki xato."})
