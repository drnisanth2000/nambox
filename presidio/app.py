"""The Presidio service: one small HTTP endpoint, reachable only by the NamBox server.

POST /analyze  {"text": "..."}  ->  {"findings": [{"type", "start", "end", "score"}]}
GET  /health                    ->  {"ok": true}

It only finds things; it never changes, stores or logs the text. The server's
encoder does the replacing. Nothing here needs the network once the image is built.
"""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from analyzer import analyze, build_analyzer

MAX_BODY_BYTES = 64 * 1024  # the encoder sends the first lines of a mail, not whole threads

ENGINE = build_analyzer()


class Handler(BaseHTTPRequestHandler):
    server_version = "nambox-presidio"
    sys_version = ""

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        # Mail text must never reach a log, so no request is logged at all.
        return

    def _reply(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/health":
            self._reply(200, {"ok": True})
        else:
            self._reply(404, {"error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/analyze":
            self._reply(404, {"error": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self._reply(400, {"error": "bad_size"})
            return
        if length <= 0 or length > MAX_BODY_BYTES:
            self._reply(413 if length > MAX_BODY_BYTES else 400, {"error": "bad_size"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            text = payload["text"]
            if not isinstance(text, str):
                raise ValueError
        except (ValueError, KeyError, TypeError, UnicodeDecodeError):
            self._reply(400, {"error": "bad_request"})
            return
        self._reply(200, {"findings": analyze(ENGINE, text)})


def main() -> None:
    # Inside the Docker set the server reaches it by name; no port is published to the host.
    host = os.environ.get("PRESIDIO_HOST", "0.0.0.0")
    port = int(os.environ.get("PRESIDIO_PORT", "3000"))
    ThreadingHTTPServer((host, port), Handler).serve_forever()


if __name__ == "__main__":
    main()
