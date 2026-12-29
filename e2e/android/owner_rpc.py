"""Synchronous API for the Android smoke fixture, one event loop per WSS channel."""

import asyncio
from contextlib import contextmanager
import json


@contextmanager
def owner_channel(runtime, ctx, connect):
    # The synchronous websockets client starts a receiver thread on its TLS
    # socket before sending the upgrade. Keep all TLS I/O on one event loop.
    async def open_socket():
        return await connect(
            runtime["localWsUrl"],
            ssl=ctx,
            proxy=None,
            open_timeout=5,
            additional_headers={"Authorization": "Bearer " + runtime["authToken"]},
        )

    loop = asyncio.new_event_loop()
    try:
        client = loop.run_until_complete(open_socket())
        request_id = 0

        async def request(method, params):
            nonlocal request_id
            request_id += 1
            await client.send(json.dumps({
                "jsonrpc": "2.0", "id": request_id, "method": method, "params": params,
            }))
            while True:
                result = json.loads(await client.recv())
                if result.get("id") != request_id:
                    continue
                if "error" in result:
                    code = result["error"].get("code")
                    raise RuntimeError(f"{method} failed (RPC {code})")
                return result["result"]

        def call(method, **params):
            limit = 180 if method in ("permission.request", "question.ask") else 15
            return loop.run_until_complete(asyncio.wait_for(request(method, params), limit))

        try:
            yield call
        finally:
            loop.run_until_complete(client.close())
    finally:
        loop.close()


def pending_response(task, probe):
    """Report loss of the request channel before blaming mobile rendering."""
    if task.done():
        task.result()
        raise AssertionError("The request finished before the expected approval")
    return probe()
