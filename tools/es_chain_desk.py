"""Serve VolSurface and explicitly selected ES capture folders on loopback."""

import argparse
import json
import re
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from urllib.parse import parse_qs, urlsplit

from es_chain_excel import read_live

DOCS = Path(__file__).resolve().parents[1] / "docs"
EXTENSIONS = {".csv", ".tsv", ".txt"}
BUCKET = re.compile(r"\d+\s*DTE", re.I)
DAY = re.compile(r"\d{4}-\d{2}-\d{2}")
HOSTED_ORIGIN = "https://mohiitt22.github.io"
LIVE_PATH = "/_chain/live"


def is_capture(path):
    if path.suffix.lower() not in EXTENSIONS or not path.is_file():
        return False
    try:
        with path.open("rb") as stream:
            header = stream.readline(8192).lower()
    except FileNotFoundError:
        return False
    return header.lstrip(b"\xef\xbb\xbf").startswith(b"underlying future") or all(field in header for field in (b"strike", b"option_type")) and any(
        field in header for field in (b"scheduled_at", b"captured_at")
    )


def dated_export(path):
    return bool(DAY.fullmatch(path.parent.name) and path.suffix.lower() in EXTENSIONS and path.is_file())


def capture_files(root):
    subfolders = [root / name for name in ("hour", "minute") if (root / name).is_dir()]
    buckets = [p for p in root.iterdir() if BUCKET.fullmatch(p.name) and p.is_dir()]
    if BUCKET.fullmatch(root.name):
        buckets.append(root)
    subfolders.extend(p for bucket in buckets for p in bucket.iterdir() if DAY.fullmatch(p.name) and p.is_dir())
    return {
        path.relative_to(root).as_posix(): path
        for folder in [root, *subfolders]
        for path in sorted(folder.iterdir())
        if path.resolve().is_relative_to(root) and (dated_export(path) or is_capture(path))
    }


def handler_for(root, live_workbook, live_sheets):
    live_lock = Lock()

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(DOCS), **kwargs)

        def send_payload(self, data, content_type):
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def end_headers(self):
            if urlsplit(self.path).path == LIVE_PATH:
                self.send_header("Vary", "Origin")
                if self.headers.get("Origin") == HOSTED_ORIGIN:
                    self.send_header("Access-Control-Allow-Origin", HOSTED_ORIGIN)
            super().end_headers()

        def do_OPTIONS(self):
            if (urlsplit(self.path).path != LIVE_PATH or self.headers.get("Origin") != HOSTED_ORIGIN or
                    self.headers.get("Access-Control-Request-Method") != "GET" or
                    self.headers.get("Access-Control-Request-Headers", "").strip().lower() != "x-es-live"):
                return self.send_error(403)
            self.send_response(204)
            self.send_header("Access-Control-Allow-Methods", "GET")
            self.send_header("Access-Control-Allow-Headers", "X-ES-Live")
            self.send_header("Access-Control-Max-Age", "600")
            self.end_headers()

        def do_GET(self):
            request = urlsplit(self.path)
            if request.path == LIVE_PATH:
                if (self.headers.get("X-ES-Live") != "1" or self.headers.get("Origin") not in
                        (None, HOSTED_ORIGIN, f"http://127.0.0.1:{self.server.server_port}",
                         f"http://localhost:{self.server.server_port}")):
                    return self.send_error(403)
                if not live_workbook:
                    return self.send_payload(json.dumps({"ok": False, "error": "Start the local server with --live-workbook and the workbook title."}).encode(), "application/json")
                if not live_lock.acquire(blocking=False):
                    return self.send_error(409, "Excel read already in progress")
                try:
                    data = {"ok": True, **read_live(live_workbook, live_sheets)}
                except Exception as exc:
                    data = {"ok": False, "error": str(exc)}
                finally:
                    live_lock.release()
                return self.send_payload(json.dumps(data).encode(), "application/json")
            if request.path not in ("/_chain/catalog", "/_chain/file"):
                return super().do_GET()
            try:
                if request.path == "/_chain/catalog":
                    files = capture_files(root)
                    entries = []
                    for name, path in files.items():
                        try:
                            info = path.stat()
                        except FileNotFoundError:
                            continue
                        entries.append({"name": name, "version": f"{info.st_mtime_ns}:{info.st_size}"})
                    data = json.dumps({"source": root.name, "files": entries}).encode()
                    return self.send_payload(data, "application/json")
                name = parse_qs(request.query).get("name", [""])[0]
                path = (root / name).resolve()
                if not path.is_relative_to(root) or not (dated_export(path) or is_capture(path)):
                    return self.send_error(404, "Capture file not found")
                return self.send_payload(path.read_bytes(), "text/plain; charset=utf-8")
            except OSError as exc:
                self.log_error("Capture read failed: %s", exc)
                self.send_error(503, "Capture source temporarily unavailable")

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path, help="ES Data root or capture folder")
    parser.add_argument("--port", default=8777, type=int)
    parser.add_argument("--live-workbook", help="Title of the open Excel workbook")
    parser.add_argument("--live-sheet", action="append", default=[], metavar="DTE=SHEET")
    args = parser.parse_args()
    root = args.folder.resolve()
    if not root.is_dir():
        parser.error(f"Folder does not exist: {root}")
    live_sheets = {}
    for entry in args.live_sheet:
        bucket, sep, sheet = entry.partition("=")
        if not sep or not BUCKET.fullmatch(bucket) or not sheet:
            parser.error("--live-sheet must look like 60DTE=Sheet Name")
        live_sheets[bucket.replace(" ", "").upper()] = sheet
    with ThreadingHTTPServer(("127.0.0.1", args.port), handler_for(root, args.live_workbook, live_sheets)) as server:
        print(f"ES Options Desk: http://127.0.0.1:{server.server_port}/es-chain/", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
