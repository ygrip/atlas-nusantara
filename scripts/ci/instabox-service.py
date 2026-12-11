#!/usr/bin/env python3
"""Local-only InstaBox validation API. Install with a fixed, restricted launcher."""
import hmac
import json
import os
import re
import secrets
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

SHA = re.compile(r"[0-9a-f]{40}")
JOB = re.compile(r"/v1/builds/([0-9a-f]{32})")
FINISHED = {"passed", "failed"}

class Builds(HTTPServer):
    def __init__(self, port, token, launcher):
        super().__init__(("127.0.0.1", port), Handler)
        self.token = token.encode()
        self.launcher = launcher
        self.jobs = {}
        self.lock = threading.Lock()

    def submit(self, sha):
        with self.lock:
            now = time.monotonic()
            self.jobs = {k: v for k, v in self.jobs.items() if v["status"] not in FINISHED or v["until"] > now}
            for key, job in self.jobs.items():
                if job["sha"] == sha and job["status"] not in FINISHED:
                    return key
            if len(self.jobs) >= 32 or any(v["status"] not in FINISHED for v in self.jobs.values()):
                return None
            key = secrets.token_hex(16)
            self.jobs[key] = dict(sha=sha, status="queued", exit_code=None, until=0)
            threading.Thread(target=self.run_build, args=(key, sha), daemon=True).start()
            return key

    def run_build(self, key, sha):
        with self.lock:
            self.jobs[key]["status"] = "running"
        try:
            result = subprocess.run([self.launcher, sha], stdin=subprocess.DEVNULL, env={"PATH": "/usr/bin:/bin"}, timeout=1740, check=False)
            code = result.returncode
        except (OSError, subprocess.TimeoutExpired):
            code = 124
        with self.lock:
            self.jobs[key].update(status="passed" if code == 0 else "failed", exit_code=code, until=time.monotonic()+3600)

class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def log_message(self, *_):
        pass

    def respond(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authenticated(self):
        values = self.headers.get_all("X-Instabox-CI-Token", [])
        if len(values) == 1 and hmac.compare_digest(values[0].encode(), self.server.token):
            return True
        self.respond(401, {"error": "unauthorized"})
        return False

    def do_POST(self):
        if not self.authenticated():
            return
        if self.path != "/v1/builds":
            self.respond(404, {"error": "not found"})
            return
        lengths = self.headers.get_all("Content-Length", [])
        try:
            if self.headers.get("Transfer-Encoding") or len(lengths) != 1:
                raise ValueError
            length = int(lengths[0])
            if self.headers.get_content_type() != "application/json" or not 1 <= length <= 128:
                raise ValueError
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict) or set(body) != {"sha"} or not isinstance(body["sha"], str) or not SHA.fullmatch(body["sha"]):
                raise ValueError
        except (ValueError, UnicodeError, TimeoutError):
            self.respond(400, {"error": "exactly one full commit SHA is required"})
            return
        job_id = self.server.submit(body["sha"])
        if job_id is None:
            self.respond(409, {"error": "at capacity"})
            return
        self.respond(202, {"id": job_id})

    def do_GET(self):
        if not self.authenticated():
            return
        if self.path == "/readyz":
            self.respond(200, {"ready": True})
            return
        match = JOB.fullmatch(self.path)
        with self.server.lock:
            job = self.server.jobs.get(match.group(1)) if match else None
            if job and job["status"] in FINISHED and job["until"] <= time.monotonic():
                job = None
            snapshot = {k: v for k, v in job.items() if k != "until"} if job else None
        self.respond(200, snapshot) if snapshot else self.respond(404, {"error": "not found"})

if __name__ == "__main__":
    token = Path(os.environ["CI_TOKEN_FILE"]).read_text().strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{20,160}", token):
        raise SystemExit("invalid private-port token")
    launch = os.environ["CI_LAUNCHER"]
    if not os.path.isabs(launch):
        raise SystemExit("a fixed absolute launcher is required")
    Builds(int(os.environ["CI_PORT"]), token, launch).serve_forever()
