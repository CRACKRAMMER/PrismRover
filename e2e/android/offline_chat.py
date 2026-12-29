"""A loopback-only model for the installed APK journey, with strict step ordering."""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MARKER = "android-offline-fixture"
MODEL = "android-fixture"
QUESTION = {
    "id": "channel", "prompt": "Choose a channel", "allowCustom": True,
    "options": [{"id": "one", "label": "Online", "recommended": True},
                {"id": "two", "label": "Retail"}],
}
BEFORE = "Android offline review"
AFTER = "Reviewed from Android"


class Api:
    def __init__(self):
        self.history = []
        self.failed = False
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.api = self
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def profile(self):
        return {"name": "Android offline", "protocol": "openai_compat", "model": MODEL,
                "baseUrl": f"http://127.0.0.1:{self.server.server_port}/v1", "apiKey": MARKER}

    def answer(self, body):
        latest = body["messages"][-1]
        text = str(latest["content"])
        assert body.get("model") == MODEL
        index = len(self.history)
        self.history.append(latest["role"])
        if index < 2:
            assert text.count("审查文件") == 1 and "shen" not in text and "wenjian" not in text
        if index == 0:
            assert "审查文件InspectMobile" in text
            return "Mobile **ready**"
        if index == 1:
            assert "审查文件InspectMobileAgain" in text
            return "Edit received"
        if index in (2, 4):
            assert "[Interview]" in text
            assert all(tool["function"]["name"] != "edit_file" for tool in body.get("tools", []))
            assert "prover-question" in text
            fence = chr(96) * 3
            return "Scope\n\n" + fence + "prover-question\n" + json.dumps(QUESTION) + "\n" + fence
        if index == 3:
            assert "AfterSkip" in text
            return "Conversation resumed"
        if index == 5:
            assert "Online" in text
            return "Online confirmed"
        if index == 6:
            assert "UpdateReadme" in text
            return {"id": "mobile_edit", "type": "function",
                    "function": {"name": "edit_file", "arguments": json.dumps(
                        {"path": "README.md", "oldText": BEFORE, "newText": AFTER})}}
        if index == 7:
            assert latest["role"] == "tool" and latest["tool_call_id"] == "mobile_edit"
            return "Ready for review"
        raise AssertionError("Unexpected model request")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path != "/v1/models":
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"data": [{"id": MODEL}]}).encode())

    def do_POST(self):
        api = self.server.api
        try:
            assert self.path == "/v1/chat/completions"
            assert self.headers.get("Authorization") == "Bearer " + MARKER
            size = int(self.headers["Content-Length"])
            assert 0 < size < 1024 * 1024
            body = json.loads(self.rfile.read(size))
            answer = api.answer(body)
        except Exception:
            api.failed = True
            # Do not echo any body, headers or arguments, even from the test host.
            print("Unexpected mobile request at step", len(api.history), flush=True)
            return self.send_error(400)
        tool = isinstance(answer, dict)
        reason = "tool_calls" if tool else "stop"
        self.send_response(200)
        if not body.get("stream"):
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            data = {"tool_calls": [answer]} if tool else {"content": answer}
            choice = {"index": 0, "message": {"role": "assistant", **data}, "finish_reason": reason}
            self.wfile.write(json.dumps({"id": "offline", "model": MODEL, "choices": [choice]}).encode())
            return
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        chunks = [{"tool_calls": [{"index": 0, **answer}]}] if tool else [
            {"content": answer[i:i+7]} for i in range(0, len(answer), 7)]
        for delta in chunks + [{}]:
            choice = {"index": 0, "delta": delta, "finish_reason": None if delta else reason}
            data = {"id": "offline", "object": "chat.completion.chunk", "model": MODEL, "choices": [choice]}
            self.wfile.write(b"data: " + json.dumps(data).encode() + b"\n\n")
            self.wfile.flush()
        self.wfile.write(b"data: [DONE]\n\n")

