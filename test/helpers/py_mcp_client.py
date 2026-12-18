"""Python MCP SDK client for the hosted Streamable HTTP tests (review round 2, MUST 1).

Default client settings (no max_sse_event_size override). Reads one JSON spec
on stdin: {"url": ..., "key": ..., "calls": [[name, args], ...]}. For each call:
call_tool, then send_ping. Prints one JSON object on stdout.
"""
import asyncio
import base64
import json
import sys

from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from mcp.shared._httpx_utils import create_mcp_http_client


def summary(result):
    content = []
    for c in result.content:
        item = {"type": c.type}
        if c.type == "text":
            item["text"] = c.text
        elif c.type in ("image", "audio"):
            item["bytes"] = len(base64.b64decode(c.data))
        content.append(item)
    # mcp 2.x names the fields structured_content / is_error (1.x: camelCase).
    sc = getattr(result, "structured_content", None)
    if sc is None:
        sc = getattr(result, "structuredContent", None)
    is_error = getattr(result, "is_error", None)
    if is_error is None:
        is_error = getattr(result, "isError", None)
    return {"isError": bool(is_error), "content": content, "structured_keys": sorted(sc.keys()) if isinstance(sc, dict) else None,
            "withheld": sc.get("withheld") if isinstance(sc, dict) else None}


async def main():
    spec = json.loads(sys.stdin.read())
    out = {"calls": []}
    async with create_mcp_http_client(headers={"Authorization": f"Bearer {spec['key']}"}) as http:
        async with streamable_http_client(spec["url"], http_client=http) as streams:
            read, write = streams[0], streams[1]
            async with ClientSession(read, write) as session:
                await session.initialize()
                for name, args in spec["calls"]:
                    entry = {"name": name}
                    try:
                        entry["result"] = summary(await session.call_tool(name, args))
                    except Exception as exc:  # the failure the reviewer saw: MCPError SSE stream failed
                        entry["error"] = f"{type(exc).__name__}: {exc}"
                    try:
                        await asyncio.wait_for(session.send_ping(), 20)
                        entry["ping"] = True
                    except Exception as exc:
                        entry["ping"] = f"{type(exc).__name__}: {exc}"
                    out["calls"].append(entry)
    print(json.dumps(out))


asyncio.run(main())
