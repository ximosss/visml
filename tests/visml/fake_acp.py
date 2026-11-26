"""Deterministic protocol peer for transport/lifecycle tests; never used in production."""

import hashlib
import json
import sys
import time
from pathlib import Path


def send(value):
    print(json.dumps(value), flush=True)


def response(identity, result):
    send({"jsonrpc": "2.0", "id": identity, "result": result})


def modes(mode="read-only"):
    return {"currentModeId": mode, "availableModes": [{"id": mode, "name": mode}]}


def replay(session_id):
    for _ in range(50):
        send(
            {
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "OLD REPLAY"},
                    },
                },
            }
        )


loaded = False
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    params = message.get("params", {})
    identity = message.get("id")
    if "--record-file" in sys.argv:
        record = Path(sys.argv[sys.argv.index("--record-file") + 1])
        with record.open("a") as stream:
            stream.write(json.dumps({"method": method, "params": params}) + "\n")
    if method == "initialize":
        response(
            identity,
            {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": any(
                        flag in sys.argv for flag in ("--load", "--load-success")
                    )
                },
                "agentInfo": {"name": "test-peer", "version": "1"},
            },
        )
    elif method == "session/new":
        mode = "plan" if "--plan" in sys.argv else "read-only"
        loaded = False
        if "--lifecycle-replay" in sys.argv:
            send(
                {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "test-session",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": "OLD REPLAY"},
                        },
                    },
                }
            )
        response(identity, {"sessionId": "test-session", "modes": modes(mode)})
    elif method == "session/load":
        replay(params["sessionId"])
        loaded = True
        if "--load-success" in sys.argv:
            response(
                identity,
                {}
                if "--load-no-modes" in sys.argv
                else {
                    "modes": modes(
                        "plan" if "--load-plan-only" in sys.argv else "read-only"
                    )
                },
            )
        else:
            send(
                {
                    "jsonrpc": "2.0",
                    "id": identity,
                    "error": {
                        "code": -32603,
                        "message": "Native load intentionally fails in test peer",
                    },
                }
            )
    elif method == "session/set_mode":
        if loaded and "--load-mode-failure" in sys.argv:
            send(
                {
                    "jsonrpc": "2.0",
                    "id": identity,
                    "error": {
                        "code": -32603,
                        "message": "Mode change rejected",
                    },
                }
            )
        else:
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
        if "--usage" in sys.argv:
            send(
                {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "test-session",
                        "update": {
                            "sessionUpdate": "usage_update",
                            "used": 42,
                            "size": 1000,
                            "cost": {"amount": 0.125, "currency": "USD"},
                        },
                    },
                }
            )
        response(identity, {"stopReason": "end_turn"})
    elif method == "session/cancel":
        pass
