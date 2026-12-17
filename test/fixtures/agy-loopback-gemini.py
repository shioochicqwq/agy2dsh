#!/usr/bin/env python3
"""Loopback-only Gemini test double for AGY BYOK. Does not forward requests."""
import argparse
import hashlib
import json
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

MODEL = "gemini-byok-fixture"
MARKER = "MOCK_AGY_BYOK_OK"
MODEL_ROUTE = re.compile(r"/(?:v1|v1beta)/models/([A-Za-z0-9_.-]{1,100})(?::(generateContent|streamGenerateContent|countTokens))?")
MAX_BYTES = 1024 * 1024

def model(name):
    return {"name": "models/" + name, "version": "fixture", "displayName": "Mock " + name,
            "inputTokenLimit": 32768, "outputTokenLimit": 256,
            "supportedGenerationMethods": ["generateContent", "streamGenerateContent", "countTokens"]}

def response(part, stop):
    item = {"index": 0, "content": {"role": "model", "parts": [part]}}
    if stop:
        item["finishReason"] = "STOP"
    return {"candidates": [item], "usageMetadata": {"promptTokenCount": 16, "candidatesTokenCount": 4, "totalTokenCount": 20},
            "modelVersion": MODEL}

def retention_reply(server, raw, body, action, parts, model_id, worker=None):
    """Preserve only this isolated synthetic request body, never headers or URLs."""
    folder, number = server.retention_dir, server.requests
    control = json.loads((folder / 'turn.json').read_text())
    script = control.pop('script', None)
    maximum = body.get('generationConfig', {}).get('maxOutputTokens')
    # Auxiliary title calls can quote the entire first user message, including
    # a summary instruction. Only the actual routed generation is a summary.
    summary = model_id == 'gemini-3.1-pro-preview' and any(
        'CONTEXT CHECKPOINT COMPACTION' in part.get('text', '') for part in parts)
    kind = ('count' if action == 'countTokens' else 'summary' if summary else
            'main' if maximum in (65535, 65536) and action == 'streamGenerateContent' else 'other')
    digest = hashlib.sha256(raw).hexdigest()
    answer = f'FIXTURE_DIGEST_{digest[:16]}_END' if summary else 'PONG'
    tokens = 16 if summary else control['usage']
    part = {'text': answer}
    if script and kind == 'main':
        index = server.retention_step
        server.retention_step += 1
        if index < len(script):
            step = script[index]
            answer, tokens = step['call']['name'], step['usage']
            part = {'functionCall': step['call']}
    receipt = {**control, 'n': number, 'kind': kind, 'action': action, 'model': model_id, 'maximum': maximum,
               'sha256': digest, 'answer': answer, 'promptTokens': tokens}
    if worker is not None:
        receipt['worker'] = worker
        stops = folder / 'stops.json'
        receipt['stops'] = len(json.loads(stops.read_text())) if stops.exists() else 0
    (folder / f'body-{number}.json').write_bytes(raw)
    with (folder / 'receipts.jsonl').open('a') as out:
        print(json.dumps(receipt, separators=(',', ':')), file=out)
    # Match the original eight-turn pressure experiment, including the final
    # empty STOP frame that carries the simulated usage.
    item = {'index': 0, 'content': {'role': 'model', 'parts': [part]}}
    usage = {'promptTokenCount': tokens, 'candidatesTokenCount': 2, 'totalTokenCount': tokens + 2}
    if action != 'streamGenerateContent':
        return [{'candidates': [{**item, 'finishReason': 'STOP'}], 'usageMetadata': usage}]
    end = {'index': 0, 'content': {'role': 'model', 'parts': []}, 'finishReason': 'STOP'}
    return [{'candidates': [item]}, {'candidates': [end], 'usageMetadata': usage}]

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        # BaseHTTPRequestHandler otherwise prints query strings that can contain keys.
        return

    def do_GET(self):
        path = re.sub(r'^/worker-\d+(?=/)', '', urlsplit(self.path).path)
        if path in ("/v1/models", "/v1beta/models"):
            return self.emit(200, {"models": [model(MODEL)]})
        match = MODEL_ROUTE.fullmatch(path)
        if match and not match[2]:
            return self.emit(200, model(match[1]))
        self.error_response(404, "NOT_FOUND")

    def error_response(self, status, reason):
        self.emit(status, {"error": {"code": status, "status": reason, "message": "Mock: " + reason}})

    def emit(self, status, obj):
        data = json.dumps(obj, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        uri = urlsplit(self.path)
        prefix = re.match(r'^/worker-(\d+)(?=/)', uri.path)
        match = MODEL_ROUTE.fullmatch(uri.path[prefix.end():] if prefix else uri.path)
        if not match or not match[2]:
            return self.error_response(404, "NOT_FOUND")
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_BYTES:
                return self.error_response(413, "RESOURCE_EXHAUSTED")
            raw = self.rfile.read(size)
            body = json.loads(raw)
            if not isinstance(body, dict):
                raise ValueError("request")
        except (ValueError, UnicodeError):
            return self.error_response(400, "INVALID_ARGUMENT")
        contents = body.get("contents", [])
        if not isinstance(contents, list) or any(not isinstance(turn, dict) or not isinstance(turn.get("parts", []), list)
                                                  or any(not isinstance(part, dict) for part in turn.get("parts", [])) for turn in contents):
            return self.error_response(400, "INVALID_ARGUMENT")
        parts = [part for turn in contents for part in turn.get("parts", [])]
        declared = [fn["name"] for tool in body.get("tools", []) if isinstance(tool, dict)
                    for fn in tool.get("functionDeclarations", tool.get("function_declarations", []))
                    if isinstance(fn, dict) and isinstance(fn.get("name"), str)] if isinstance(body.get("tools", []), list) else []
        action = match[2]
        with self.server.request_lock:
            self.server.requests += 1
            if self.server.requests > self.server.max_requests:
                return self.error_response(400, "FIXTURE_REQUEST_LIMIT")
            if self.server.retention_dir:
                chunks = retention_reply(self.server, raw, body, action, parts, match[1], int(prefix[1]) if prefix else None)
            if self.server.save_contents:
                (self.server.save_contents / f"contents-{self.server.requests}.json").write_text(json.dumps(contents, ensure_ascii=False))
                (self.server.save_contents / f"agent-{self.server.requests}.json").write_text(json.dumps({"tools": declared, "system": body.get("systemInstruction")}))
        sse = parse_qs(uri.query).get("alt") == ["sse"]
        roundtripped = any("functionResponse" in part or "function_response" in part for part in parts)
        if roundtripped and self.server.handoff_dir:
            terminal = [part.get("functionResponse", part.get("function_response")) for part in contents[-1].get("parts", [])]
            ids = [entry.get("id") for entry in terminal if isinstance(entry, dict) and entry.get("name") == "run_command"]
            if ids and isinstance(ids[0], str):
                (self.server.handoff_dir / "wire-call-id").write_text(ids[0])
        logged = {"method": "POST", "path": uri.path, "sse": sse, "bodyKeys": sorted(body),
                  "roles": [t.get("role") if t.get("role") in ("user", "model", "function") else "other" for t in contents],
                  "toolCount": len(declared), "functionResponse": roundtripped}
        print(json.dumps(logged, separators=(",", ":")), file=sys.stderr, flush=True)
        if action == "countTokens":
            return self.emit(200, {"totalTokens": 16})
        if roundtripped and self.server.hold_dir:
            # Test-only gate. No inference body is logged or modified.
            (self.server.hold_dir / "reached").touch()
            deadline = time.monotonic() + 8
            while not (self.server.hold_dir / "release").exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            if not (self.server.hold_dir / "release").exists():
                return self.error_response(500, "FIXTURE_GATE_TIMEOUT")
        fn = self.server.fixture_tool
        handoff_dir = self.server.handoff_dir
        handoff = handoff_dir and any(f"agy-acp/{fn}" in part.get("text", "") or "FIXTURE_NEXT_TURN" in part.get("text", "") for part in parts)
        if handoff_dir and roundtripped and not handoff:
            (handoff_dir / "old-inference-forwarded").touch()
        if handoff:
            pending = any('"status":"pending"' in part.get("text", "") for part in parts) and not any('"status":"completed"' in part.get("text", "") for part in parts)
            if pending and not (handoff_dir / "finish-task").exists():
                (handoff_dir / "candidate-pending").touch()
            if pending and self.server.fail_candidate:
                (handoff_dir / "candidate-rejected").touch()
                return self.error_response(400, "FIXTURE_CANDIDATE_FAILURE")
            if roundtripped:
                (handoff_dir / "candidate-function-response").touch()
                witness = handoff_dir / "first-candidate.json"
                if not witness.exists():
                    witness.write_text(json.dumps(contents))
            if not roundtripped and any("FIXTURE_NATIVE_OUTPUT" in part.get("text", "") for part in parts):
                (handoff_dir / "candidate-result").touch()
            if not roundtripped and any("FIXTURE_SECOND_OUTPUT" in part.get("text", "") for part in parts):
                (handoff_dir / "second-result").touch()
            if not roundtripped and any("{}" in part.get("text", "") and "agy-acp/write_file" in part["text"] for part in parts):
                (handoff_dir / "candidate-json").touch()
        if self.server.retention_dir:
            return self.reply_chunks(action, sse, chunks)
        if self.server.first_read and fn in declared and not handoff:
            # Same ACP prompt, two native tool boundaries. The handoff above
            # contains history, so only an unprojected first read can reach here.
            if not roundtripped:
                chunks = [response({"functionCall": {"name": "read_file", "args": {"Path": self.server.first_read}}}, True)]
            elif not any(part.get('functionResponse', {}).get('name') == fn for part in parts):
                chunks = [response({"functionCall": {"name": fn, "args": self.server.fixture_args[0]}}, True)]
            else:
                chunks = [response({"text": MARKER}, True)]
        elif fn and fn in declared and not roundtripped and not handoff:
            args = self.server.fixture_args if isinstance(self.server.fixture_args, list) else [self.server.fixture_args]
            chunks = [response({"functionCall": {"name": fn, "args": arg}}, i == len(args) - 1) for i, arg in enumerate(args)]
        elif action == "streamGenerateContent":
            chunks = [response({"text": "MOCK_AGY_"}, False), response({"text": "BYOK_OK"}, True)]
        else:
            chunks = [response({"text": MARKER}, True)]
        self.reply_chunks(action, sse, chunks)

    def reply_chunks(self, action, sse, chunks):
        if action != "streamGenerateContent":
            return self.emit(200, chunks[0])
        if not sse:
            return self.emit(200, chunks)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for chunk in chunks:
            self.wfile.write(("data: " + json.dumps(chunk, separators=(",", ":")) + "\n\n").encode())
            self.wfile.flush()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--fixture-tool", help="Only call this exact declared test tool")
    parser.add_argument("--first-read", help="Read this scratch file once before the fixture tool")
    parser.add_argument("--fixture-args", default="{}", help="JSON args for the test tool; supply only safe scratch paths")
    parser.add_argument("--max-requests", type=int, default=12)
    parser.add_argument("--save-contents", type=Path, help="Save synthetic fixture contents only, never headers or URLs")
    parser.add_argument("--retention-dir", type=Path, help="Dedicated directory of the local synthetic retention fixture")
    parser.add_argument("--hold-dir", type=Path, help="Private fixture directory for a tool-result generation gate")
    parser.add_argument("--handoff-dir", type=Path, help="Private fixture receipt directory")
    parser.add_argument("--fail-candidate", action="store_true", help="Reject the candidate acknowledgement without retry")
    args = parser.parse_args()
    if args.retention_dir and (args.fixture_tool or args.save_contents or not args.retention_dir.is_dir()):
        parser.error("retention requires a separate fixture directory without tool scenarios")
    fixture_args = json.loads(args.fixture_args)
    if not isinstance(fixture_args, dict) and not (isinstance(fixture_args, list) and fixture_args and all(isinstance(arg, dict) for arg in fixture_args)):
        parser.error("--fixture-args must be an object or a non-empty array of objects")
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.max_requests = args.max_requests
        server.save_contents = args.save_contents
        server.retention_dir = args.retention_dir
        server.retention_step = 0
        server.requests = 0
        server.request_lock = threading.Lock()
        server.fixture_tool = args.fixture_tool
        server.first_read = args.first_read
        server.fixture_args = fixture_args
        server.hold_dir = args.hold_dir
        server.handoff_dir = args.handoff_dir
        server.fail_candidate = args.fail_candidate
        print("http://127.0.0.1:" + str(server.server_port), flush=True)
        server.serve_forever()

if __name__ == "__main__":
    main()
