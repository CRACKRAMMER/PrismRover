"""No emulator or network. Exercise the WSS client at its async socket boundary."""

import asyncio
from concurrent.futures import Future
import json
from pathlib import Path
import runpy
import unittest

rpc = runpy.run_path(str(Path(__file__).with_name("owner_rpc.py")))


class OwnerChannelTest(unittest.TestCase):
    def test_handshake_requests_notifications_and_close_share_one_loop(self):
        channel = rpc["owner_channel"]
        loops, calls = [], []
        context = object()
        runtime = {"localWsUrl": "wss://127.0.0.1:1/ws", "authToken": "fixture"}

        class Socket:
            async def send(self, raw):
                loops.append(asyncio.get_running_loop())
                req = json.loads(raw)
                calls.append(req["method"])
                self.frames = [
                    {"jsonrpc": "2.0", "method": "providers.updated"},
                    {"jsonrpc": "2.0", "id": 0, "result": "wrong"},
                    {"jsonrpc": "2.0", "id": req["id"], "result": len(calls)},
                ]

            async def recv(self):
                loops.append(asyncio.get_running_loop())
                return json.dumps(self.frames.pop(0))

            async def close(self):
                loops.append(asyncio.get_running_loop())
                calls.append("closed")

        async def direct(url, **options):
            self.assertEqual(url, runtime["localWsUrl"])
            self.assertIs(options["ssl"], context)
            self.assertIsNone(options["proxy"])
            self.assertEqual(options["open_timeout"], 5)
            self.assertEqual(options["additional_headers"]["Authorization"], "Bearer fixture")
            loops.append(asyncio.get_running_loop())
            return Socket()

        with channel(runtime, context, direct) as owner:
            self.assertEqual(owner("device.list"), 1)
            self.assertEqual(owner("device.setAccess", access="revoke"), 2)
        self.assertEqual(calls, ["device.list", "device.setAccess", "closed"])
        self.assertEqual(len(set(loops)), 1)
        self.assertTrue(loops[0].is_closed())

    def test_failed_handshake_surfaces_before_polling_mobile_ui(self):
        waiter = Future()
        check = rpc["pending_response"]
        self.assertEqual(check(waiter, lambda: "visible"), "visible")
        waiter.set_exception(TimeoutError("WSS handshake"))
        with self.assertRaisesRegex(TimeoutError, "WSS handshake"):
            check(waiter, lambda: self.fail("the UI is not responsible for a connection failure"))
        resolved = Future()
        resolved.set_result({"allowed": True})
        with self.assertRaisesRegex(AssertionError, "before"):
            check(resolved, lambda: True)


if __name__ == "__main__":
    unittest.main()
