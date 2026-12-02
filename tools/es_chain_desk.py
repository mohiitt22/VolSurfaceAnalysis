"""Serve VolSurface and explicitly selected ES capture folders on loopback."""

import argparse
import json
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

DOCS = Path(__file__).resolve().parents[1] / "docs"
EXTENSIONS = {".csv", ".tsv", ".txt"}


def is_capture(path):
    if path.suffix.lower() not in EXTENSIONS or not path.is_file():
        return False
    try:
        with path.open("rb") as stream:
            header = stream.readline(8192).lower()
    except FileNotFoundError:
        return False
    return all(field in header for field in (b"strike", b"option_type")) and any(
        field in header for field in (b"scheduled_at", b"captured_at")
    )


def capture_files(root):
    subfolders = [root / name for name in ("hour", "minute") if (root / name).is_dir()]
    return {
        path.relative_to(root).as_posix(): path
        for folder in [root, *subfolders]
        for path in sorted(folder.iterdir())
        if path.resolve().is_relative_to(root) and is_capture(path)
    }


def handler_for(root):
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

        def do_GET(self):
            request = urlsplit(self.path)
            if request.path not in ("/_chain/catalog", "/_chain/file"):
                return super().do_GET()
            try:
                files = capture_files(root)
                if request.path == "/_chain/catalog":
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
                path = files.get(name)
                if path is None:
                    return self.send_error(404, "Capture file not found")
                return self.send_payload(path.read_bytes(), "text/plain; charset=utf-8")
            except OSError as exc:
                self.log_error("Capture read failed: %s", exc)
                self.send_error(503, "Capture source temporarily unavailable")

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path, help="ES Data root, hour folder or capture folder")
    parser.add_argument("--port", default=8777, type=int)
    args = parser.parse_args()
    root = args.folder.resolve()
    if not root.is_dir():
        parser.error(f"Folder does not exist: {root}")
    with ThreadingHTTPServer(("127.0.0.1", args.port), handler_for(root)) as server:
        print(f"ES Options Desk: http://127.0.0.1:{server.server_port}/es-chain/", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
