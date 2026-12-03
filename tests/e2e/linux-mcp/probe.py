#!/usr/bin/env python3
"""Inert stdio MCP served by this test's signed Linux release."""
import json
import platform
import sys

for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    method = request["method"]
    if method == "initialize":
        result = {"protocolVersion": request["params"]["protocolVersion"], "capabilities": {"tools": {}},
                  "serverInfo": {"name": "linux-proof", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "identify", "description": "Return the current OS, CPU and supplied nonce",
                             "annotations": {"readOnlyHint": True},
                             "inputSchema": {"type": "object", "properties": {"nonce": {"type": "string"}}, "required": ["nonce"]}}]}
    elif method == "tools/call" and request["params"]["name"] == "identify":
        nonce = request["params"]["arguments"]["nonce"]
        result = {"content": [{"type": "text", "text": f"{platform.system()}/{platform.machine()} {nonce}"}]}
    elif method == "ping":
        result = {}
    else:
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "error": {"code": -32601, "message": "unknown method"}}), flush=True)
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
