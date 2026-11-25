"""Deterministic protocol peer for transport/lifecycle tests; never used in production."""

import hashlib
import json
import sys
import time


def send(value):
    print(json.dumps(value), flush=True)


def response(identity, result):
    send({"jsonrpc": "2.0", "id": identity, "result": result})


for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    params = message.get("params", {})
    identity = message.get("id")
    if method == "initialize":
        response(
            identity,
            {
                "protocolVersion": 1,
                "agentCapabilities": {},
                "agentInfo": {"name": "test-peer", "version": "1"},
            },
        )
    elif method == "session/new":
        modes = {
            "currentModeId": "read-only",
            "availableModes": [{"id": "read-only", "name": "Read only"}],
        }
        response(identity, {"sessionId": "test-session", "modes": modes})
    elif method == "session/set_mode":
        response(identity, {})
    elif method == "session/prompt":
        if "--slow" in sys.argv:
            time.sleep(60)
        if "--permission" in sys.argv:
            send(
                {
                    "jsonrpc": "2.0",
                    "id": "permission",
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": "test-session",
                        "toolCall": {
                            "toolCallId": "tool1",
                            "title": "write card",
                            "kind": "edit",
                            "status": "pending",
                        },
                        "options": [
                            {
                                "optionId": "allow",
                                "name": "Allow",
                                "kind": "allow_once",
                            },
                            {"optionId": "deny", "name": "Deny", "kind": "reject_once"},
                        ],
                    },
                }
            )
            decision = json.loads(sys.stdin.readline())
            send(
                {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "test-session",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {
                                "type": "text",
                                "text": json.dumps(decision["result"]),
                            },
                        },
                    },
                }
            )
        elif "--chunks" in sys.argv:
            for i in range(30):
                send(
                    {
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "test-session",
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": {"type": "text", "text": str(i) + ","},
                            },
                        },
                    }
                )
        else:
            send(
                {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "test-session",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {
                                "type": "text",
                                "text": hashlib.sha256(
                                    params["prompt"][0]["text"].encode()
                                ).hexdigest()
                                if "--prompt-hash" in sys.argv
                                else "Evidence received.",
                            },
                        },
                    },
                }
            )
        response(identity, {"stopReason": "end_turn"})
    elif method == "session/cancel":
        pass
