#!/usr/bin/env python3
"""Local-network event album server for Gather."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import math
import mimetypes
import os
import re
import secrets
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime
from email.parser import BytesParser
from email.policy import default
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("GATHER_DATA_DIR", ROOT / "data")).resolve()
UPLOAD_DIR = DATA_DIR / "uploads"
DB_PATH = DATA_DIR / "gather.sqlite3"
MAX_IMAGE_BYTES = 24 * 1024 * 1024
MAX_JSON_BYTES = 1024 * 1024
EVENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
VECTOR_SIZE = 128
MATCH_THRESHOLD = 0.52
ALLOWED_IMAGES = {
    "image/jpeg": (".jpg", b"\xff\xd8\xff"),
    "image/png": (".png", b"\x89PNG\r\n\x1a\n"),
    "image/webp": (".webp", b"RIFF"),
}
PUBLIC_FILES = {"index.html", "styles.css", "app.js"}


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        self.status = status
        self.message = message


def connect_db() -> sqlite3.Connection:
    connection = sqlite3.connect(DB_PATH, timeout=15)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


@contextmanager
def database():
    connection = connect_db()
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def initialize_storage() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    with database() as db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS events (
                id TEXT PRIMARY KEY,
                owner_hash TEXT NOT NULL,
                name TEXT NOT NULL,
                event_date TEXT NOT NULL DEFAULT '',
                location TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS ceremonies (
                id TEXT PRIMARY KEY,
                event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                starts_at TEXT NOT NULL,
                ends_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS photos (
                id TEXT PRIMARY KEY,
                event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                captured_at TEXT NOT NULL,
                file_name TEXT NOT NULL UNIQUE,
                mime_type TEXT NOT NULL,
                descriptors TEXT NOT NULL DEFAULT '[]',
                uploaded_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS photos_by_event ON photos(event_id);
            CREATE INDEX IF NOT EXISTS ceremonies_by_event ON ceremonies(event_id);
            """
        )


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def normalize_datetime(value: object, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ApiError(400, f"{field} must be an ISO date or datetime.")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise ApiError(400, f"{field} must be an ISO date or datetime.") from error
    return parsed.isoformat(timespec="seconds")


def valid_descriptors(value: object) -> list[list[float]]:
    if not isinstance(value, list) or len(value) > 100:
        raise ApiError(400, "Photo face data must be a list of at most 100 descriptors.")
    result: list[list[float]] = []
    for descriptor in value:
        if not isinstance(descriptor, list) or len(descriptor) != VECTOR_SIZE:
            raise ApiError(400, "Each face descriptor must contain 128 values.")
        if any(not isinstance(number, (float, int)) or isinstance(number, bool) or not math.isfinite(number) or abs(number) > 10
               for number in descriptor):
            raise ApiError(400, "Face descriptor values must be finite numbers.")
        result.append([float(number) for number in descriptor])
    return result


def public_photo(row: sqlite3.Row) -> dict[str, object]:
    return {
        "id": row["id"],
        "name": row["name"],
        "capturedAt": row["captured_at"],
        "url": f"/media/{row['id']}",
    }


def event_payload(db: sqlite3.Connection, event_id: str) -> dict[str, object]:
    row = db.execute(
        "SELECT id, name, event_date, location, created_at FROM events WHERE id = ?",
        (event_id,),
    ).fetchone()
    if row is None:
        raise ApiError(404, "This event link is invalid or the event no longer exists.")
    ceremonies = db.execute(
        "SELECT id, name, starts_at, ends_at FROM ceremonies WHERE event_id = ? ORDER BY starts_at",
        (event_id,),
    ).fetchall()
    photos = db.execute(
        "SELECT id, name, captured_at FROM photos WHERE event_id = ? ORDER BY captured_at",
        (event_id,),
    ).fetchall()
    return {
        "id": row["id"],
        "name": row["name"],
        "date": row["event_date"],
        "place": row["location"],
        "createdAt": row["created_at"],
        "ceremonies": [
            {"id": item["id"], "name": item["name"], "start": item["starts_at"], "end": item["ends_at"]}
            for item in ceremonies
        ],
        "photos": [public_photo(item) for item in photos],
    }


def match_distance(first: list[float], second: list[float]) -> float:
    return math.sqrt(sum((a - b) ** 2 for a, b in zip(first, second)))


class GatherHandler(SimpleHTTPRequestHandler):
    server_version = "GatherTestServer/1.0"

    def log_message(self, fmt: str, *args: object) -> None:
        message = fmt % args
        if "/api/" in message or "/media/" in message:
            return
        super().log_message(fmt, *args)

    def do_GET(self) -> None:
        parsed = urlsplit(self.path)
        parts = [unquote(part) for part in parsed.path.strip("/").split("/") if part]
        if parts == ["api", "health"]:
            self.send_json(200, {"ok": True})
        elif len(parts) == 3 and parts[:2] == ["api", "events"]:
            try:
                self.require_event_id(parts[2])
                with database() as db:
                    self.send_json(200, {"event": event_payload(db, parts[2])})
            except ApiError as error:
                self.send_api_error(error)
        elif len(parts) == 2 and parts[0] == "media":
            self.serve_media(parts[1])
        else:
            self.serve_app(parsed.path)

    def do_POST(self) -> None:
        parts = [unquote(part) for part in urlsplit(self.path).path.strip("/").split("/") if part]
        try:
            if parts == ["api", "events"]:
                self.create_event()
            elif len(parts) == 4 and parts[:2] == ["api", "events"] and parts[3] == "photos":
                self.add_photo(parts[2])
            elif len(parts) == 4 and parts[:2] == ["api", "events"] and parts[3] == "search":
                self.search_photos(parts[2])
            elif len(parts) == 4 and parts[:2] == ["api", "events"] and parts[3] == "verify-owner":
                self.verify_owner(parts[2])
            else:
                raise ApiError(404, "API route not found.")
        except ApiError as error:
            self.send_api_error(error)
        except (sqlite3.Error, OSError) as error:
            self.log_error("Gather request failed: %s", error)
            self.send_json(500, {"error": "The server could not complete that request."})

    def do_PUT(self) -> None:
        parts = [unquote(part) for part in urlsplit(self.path).path.strip("/").split("/") if part]
        try:
            if len(parts) == 3 and parts[:2] == ["api", "events"]:
                self.update_event(parts[2])
            elif len(parts) == 4 and parts[:2] == ["api", "events"] and parts[3] == "schedule":
                self.replace_schedule(parts[2])
            else:
                raise ApiError(404, "API route not found.")
        except ApiError as error:
            self.send_api_error(error)
        except sqlite3.Error as error:
            self.log_error("Gather request failed: %s", error)
            self.send_json(500, {"error": "The server could not save that change."})

    def do_PATCH(self) -> None:
        parts = [unquote(part) for part in urlsplit(self.path).path.strip("/").split("/") if part]
        try:
            if len(parts) == 5 and parts[:2] == ["api", "events"] and parts[3] == "photos":
                self.update_photo(parts[2], parts[4])
            else:
                raise ApiError(404, "API route not found.")
        except ApiError as error:
            self.send_api_error(error)
        except sqlite3.Error as error:
            self.log_error("Gather request failed: %s", error)
            self.send_json(500, {"error": "The server could not save that change."})

    def do_DELETE(self) -> None:
        parts = [unquote(part) for part in urlsplit(self.path).path.strip("/").split("/") if part]
        try:
            if len(parts) == 3 and parts[:2] == ["api", "events"]:
                self.delete_event(parts[2])
            elif len(parts) == 5 and parts[:2] == ["api", "events"] and parts[3] == "photos":
                self.delete_photo(parts[2], parts[4])
            elif len(parts) == 5 and parts[:2] == ["api", "events"] and parts[3] == "schedule":
                self.delete_ceremony(parts[2], parts[4])
            else:
                raise ApiError(404, "API route not found.")
        except ApiError as error:
            self.send_api_error(error)
        except sqlite3.Error as error:
            self.log_error("Gather request failed: %s", error)
            self.send_json(500, {"error": "The server could not delete that item."})

    def require_event_id(self, event_id: str) -> None:
        if not EVENT_ID_RE.fullmatch(event_id):
            raise ApiError(404, "This event link is invalid or the event no longer exists.")

    def require_owner(self, event_id: str) -> None:
        self.require_event_id(event_id)
        authorization = self.headers.get("Authorization", "")
        token = authorization.removeprefix("Bearer ").strip()
        if not token or len(token) > 256:
            raise ApiError(401, "Owner access is required for this action.")
        with database() as db:
            row = db.execute("SELECT owner_hash FROM events WHERE id = ?", (event_id,)).fetchone()
        if row is None:
            raise ApiError(404, "This event link is invalid or the event no longer exists.")
        if not hmac.compare_digest(row["owner_hash"], hashlib.sha256(token.encode("utf-8")).hexdigest()):
            raise ApiError(403, "That owner key is not valid for this event.")

    def read_body(self, maximum: int) -> bytes:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as error:
            raise ApiError(400, "Invalid request length.") from error
        if length <= 0:
            raise ApiError(400, "Request body is required.")
        if length > maximum:
            raise ApiError(413, "The upload is too large.")
        body = self.rfile.read(length)
        if len(body) != length:
            raise ApiError(400, "The request body was incomplete.")
        return body

    def read_json(self) -> dict[str, object]:
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if content_type != "application/json":
            raise ApiError(415, "Send this request as JSON.")
        try:
            value = json.loads(self.read_body(MAX_JSON_BYTES))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ApiError(400, "The request body must be valid JSON.") from error
        if not isinstance(value, dict):
            raise ApiError(400, "The request body must be a JSON object.")
        return value

    def create_event(self) -> None:
        value = self.read_json()
        name = value.get("name")
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > 80:
            raise ApiError(400, "Event name is required and must be 80 characters or fewer.")
        event_date = value.get("date", "")
        if event_date:
            normalize_datetime(event_date, "Event date")
        place = value.get("place", "")
        if not isinstance(place, str) or len(place) > 120:
            raise ApiError(400, "Location must be 120 characters or fewer.")
        event_id = secrets.token_urlsafe(24)
        owner_key = secrets.token_urlsafe(32)
        with database() as db:
            db.execute(
                "INSERT INTO events(id, owner_hash, name, event_date, location, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (event_id, hashlib.sha256(owner_key.encode("utf-8")).hexdigest(), name.strip(), str(event_date), place.strip(), now_iso()),
            )
        self.send_json(201, {"event": {"id": event_id, "name": name.strip(), "date": event_date, "place": place.strip(), "ceremonies": [], "photos": []}, "ownerKey": owner_key})

    def update_event(self, event_id: str) -> None:
        self.require_owner(event_id)
        value = self.read_json()
        name = value.get("name")
        event_date = value.get("date", "")
        place = value.get("place", "")
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > 80:
            raise ApiError(400, "Event name is required and must be 80 characters or fewer.")
        if event_date:
            normalize_datetime(event_date, "Event date")
        if not isinstance(place, str) or len(place) > 120:
            raise ApiError(400, "Location must be 120 characters or fewer.")
        with database() as db:
            db.execute("UPDATE events SET name = ?, event_date = ?, location = ? WHERE id = ?", (name.strip(), str(event_date), place.strip(), event_id))
            payload = event_payload(db, event_id)
        self.send_json(200, {"event": payload})

    def verify_owner(self, event_id: str) -> None:
        self.require_owner(event_id)
        self.send_json(200, {"owner": True})

    def replace_schedule(self, event_id: str) -> None:
        self.require_owner(event_id)
        value = self.read_json()
        ceremonies = value.get("ceremonies")
        if not isinstance(ceremonies, list) or len(ceremonies) > 100:
            raise ApiError(400, "Schedule must contain at most 100 ceremonies.")
        clean_items = []
        for item in ceremonies:
            if not isinstance(item, dict):
                raise ApiError(400, "Each ceremony must be an object.")
            name = item.get("name")
            if not isinstance(name, str) or not name.strip() or len(name.strip()) > 60:
                raise ApiError(400, "Ceremony names are required and must be 60 characters or fewer.")
            start = normalize_datetime(item.get("start"), "Ceremony start")
            end = normalize_datetime(item.get("end"), "Ceremony end")
            if datetime.fromisoformat(end) <= datetime.fromisoformat(start):
                raise ApiError(400, "Each ceremony must end after it starts.")
            ceremony_id = item.get("id")
            if not isinstance(ceremony_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", ceremony_id):
                raise ApiError(400, "Ceremony ID is invalid.")
            clean_items.append((ceremony_id, name.strip(), start, end))
        with database() as db:
            db.execute("DELETE FROM ceremonies WHERE event_id = ?", (event_id,))
            db.executemany(
                "INSERT INTO ceremonies(id, event_id, name, starts_at, ends_at) VALUES (?, ?, ?, ?, ?)",
                [(item_id, event_id, name, start, end) for item_id, name, start, end in clean_items],
            )
            payload = event_payload(db, event_id)
        self.send_json(200, {"event": payload})

    def parse_multipart(self, body: bytes) -> dict[str, tuple[str | None, str, bytes]]:
        content_type = self.headers.get("Content-Type", "")
        if not content_type.lower().startswith("multipart/form-data;"):
            raise ApiError(415, "Photo uploads must use multipart form data.")
        message = BytesParser(policy=default).parsebytes(
            f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("ascii", "strict") + body
        )
        if not message.is_multipart():
            raise ApiError(400, "The photo upload form could not be read.")
        fields: dict[str, tuple[str | None, str, bytes]] = {}
        for part in message.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if not isinstance(name, str):
                continue
            filename = part.get_filename()
            mime_type = part.get_content_type().lower()
            fields[name] = (filename, mime_type, part.get_payload(decode=True) or b"")
        return fields

    def add_photo(self, event_id: str) -> None:
        self.require_owner(event_id)
        fields = self.parse_multipart(self.read_body(MAX_IMAGE_BYTES + 1024 * 1024))
        filename, mime_type, image = fields.get("image", (None, "", b""))
        if not filename or mime_type not in ALLOWED_IMAGES or not image or len(image) > MAX_IMAGE_BYTES:
            raise ApiError(400, "Choose a JPEG, PNG, or WebP photo up to 24 MB.")
        extension, signature = ALLOWED_IMAGES[mime_type]
        if not image.startswith(signature) or (mime_type == "image/webp" and image[8:12] != b"WEBP"):
            raise ApiError(400, "The uploaded file does not match its image type.")
        name_value = fields.get("name", (None, "", b""))[2].decode("utf-8", "replace").strip()
        name = Path(name_value or filename).name[:180]
        captured_value = fields.get("capturedAt", (None, "", b""))[2].decode("utf-8", "replace").strip()
        captured_at = normalize_datetime(captured_value, "Photo capture time")
        descriptors_value = fields.get("descriptors", (None, "", b""))[2]
        try:
            descriptors = valid_descriptors(json.loads(descriptors_value or b"[]"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ApiError(400, "Photo face descriptors must be valid JSON.") from error
        photo_id = uuid.uuid4().hex
        stored_name = f"{photo_id}{extension}"
        target = UPLOAD_DIR / stored_name
        try:
            target.write_bytes(image)
            with database() as db:
                db.execute(
                    "INSERT INTO photos(id, event_id, name, captured_at, file_name, mime_type, descriptors, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (photo_id, event_id, name, captured_at, stored_name, mime_type, json.dumps(descriptors, separators=(",", ":")), now_iso()),
                )
                row = db.execute("SELECT id, name, captured_at FROM photos WHERE id = ?", (photo_id,)).fetchone()
        except sqlite3.Error:
            target.unlink(missing_ok=True)
            raise
        self.send_json(201, {"photo": public_photo(row)})

    def update_photo(self, event_id: str, photo_id: str) -> None:
        self.require_owner(event_id)
        value = self.read_json()
        captured_at = normalize_datetime(value.get("capturedAt"), "Photo capture time")
        with database() as db:
            cursor = db.execute("UPDATE photos SET captured_at = ? WHERE id = ? AND event_id = ?", (captured_at, photo_id, event_id))
            if cursor.rowcount != 1:
                raise ApiError(404, "That photo does not belong to this event.")
            row = db.execute("SELECT id, name, captured_at FROM photos WHERE id = ?", (photo_id,)).fetchone()
        self.send_json(200, {"photo": public_photo(row)})

    def delete_photo(self, event_id: str, photo_id: str) -> None:
        self.require_owner(event_id)
        with database() as db:
            row = db.execute("SELECT file_name FROM photos WHERE id = ? AND event_id = ?", (photo_id, event_id)).fetchone()
            if row is None:
                raise ApiError(404, "That photo does not belong to this event.")
            db.execute("DELETE FROM photos WHERE id = ? AND event_id = ?", (photo_id, event_id))
        (UPLOAD_DIR / row["file_name"]).unlink(missing_ok=True)
        self.send_json(200, {"deleted": True})

    def delete_event(self, event_id: str) -> None:
        self.require_owner(event_id)
        with database() as db:
            photos = db.execute("SELECT file_name FROM photos WHERE event_id = ?", (event_id,)).fetchall()
            db.execute("DELETE FROM events WHERE id = ?", (event_id,))
        for photo in photos:
            (UPLOAD_DIR / photo["file_name"]).unlink(missing_ok=True)
        self.send_json(200, {"deleted": True})

    def delete_ceremony(self, event_id: str, ceremony_id: str) -> None:
        self.require_owner(event_id)
        with database() as db:
            cursor = db.execute("DELETE FROM ceremonies WHERE id = ? AND event_id = ?", (ceremony_id, event_id))
            if cursor.rowcount != 1:
                raise ApiError(404, "That ceremony does not belong to this event.")
        self.send_json(200, {"deleted": True})

    def search_photos(self, event_id: str) -> None:
        self.require_event_id(event_id)
        value = self.read_json()
        if value.get("consent") is not True:
            raise ApiError(403, "Explicit consent is required before searching with a selfie.")
        descriptor = valid_descriptors([value.get("descriptor")])
        if len(descriptor) != 1:
            raise ApiError(400, "A single selfie face descriptor is required.")
        selfie_descriptor = descriptor[0]
        with database() as db:
            if db.execute("SELECT 1 FROM events WHERE id = ?", (event_id,)).fetchone() is None:
                raise ApiError(404, "This event link is invalid or the event no longer exists.")
            ceremonies = db.execute(
                "SELECT id, name, starts_at, ends_at FROM ceremonies WHERE event_id = ? ORDER BY starts_at",
                (event_id,),
            ).fetchall()
            ceremony_order = {item["id"]: index for index, item in enumerate(ceremonies)}
            rows = db.execute(
                "SELECT id, name, captured_at, descriptors FROM photos WHERE event_id = ?",
                (event_id,),
            ).fetchall()
        matches = []
        for row in rows:
            descriptors = json.loads(row["descriptors"])
            if not descriptors:
                continue
            distance = min(match_distance(selfie_descriptor, face) for face in descriptors)
            if distance > MATCH_THRESHOLD:
                continue
            captured = datetime.fromisoformat(row["captured_at"])
            ceremony = next(
                (item for item in ceremonies
                 if datetime.fromisoformat(item["starts_at"]) <= captured <= datetime.fromisoformat(item["ends_at"])),
                None,
            )
            matches.append({
                **public_photo(row),
                "distance": distance,
                "ceremonyId": ceremony["id"] if ceremony else None,
                "ceremonyName": ceremony["name"] if ceremony else "Other moments",
                "ceremonyOrder": ceremony_order.get(ceremony["id"], len(ceremony_order)) if ceremony else len(ceremony_order),
            })
        matches.sort(key=lambda item: (item["ceremonyOrder"], item["capturedAt"], item["distance"]))
        for item in matches:
            item.pop("ceremonyOrder")
        self.send_json(200, {"matches": matches})

    def serve_media(self, photo_id: str) -> None:
        if not re.fullmatch(r"[0-9a-f]{32}", photo_id):
            self.send_json(404, {"error": "Photo not found."})
            return
        with database() as db:
            row = db.execute("SELECT file_name, mime_type FROM photos WHERE id = ?", (photo_id,)).fetchone()
        if row is None:
            self.send_json(404, {"error": "Photo not found."})
            return
        target = UPLOAD_DIR / row["file_name"]
        if not target.is_file() or target.parent.resolve() != UPLOAD_DIR.resolve():
            self.send_json(404, {"error": "Photo not found."})
            return
        content = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", row["mime_type"])
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "private, max-age=300")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(content)

    def serve_app(self, path: str) -> None:
        name = Path(path.lstrip("/")).name if path != "/" else "index.html"
        if name not in PUBLIC_FILES or (path not in {"/", f"/{name}"}):
            self.send_error(404)
            return
        content = (ROOT / name).read_bytes()
        content_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", f"{content_type}; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(content)

    def send_json(self, status: int, value: dict[str, object]) -> None:
        content = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(content)

    def send_api_error(self, error: ApiError) -> None:
        self.send_json(error.status, {"error": error.message})


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the Gather local-network album server.")
    parser.add_argument("--host", default=os.environ.get("GATHER_HOST", "127.0.0.1"), help="Bind address; use 0.0.0.0 for containers or LAN testing.")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")))
    args = parser.parse_args()
    initialize_storage()
    server = ThreadingHTTPServer((args.host, args.port), GatherHandler)
    print(f"Gather is running at http://{args.host}:{args.port}/")
    print(f"Event data and uploaded photos are stored in: {DATA_DIR}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Gather.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
