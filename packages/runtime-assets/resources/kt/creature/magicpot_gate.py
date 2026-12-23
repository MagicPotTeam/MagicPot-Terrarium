"""MagicPot's tool policy, loaded by KohakuTerrarium as a plugin.

* Only the tools listed here are visible, and calls to any other tool are refused.
* Canvas calls are signed with the conversation they came from. MagicPot verifies the
  signature and asks the user itself, so a KT without this plugin cannot use the canvas.
* ``read`` asks through KT's confirm event, which MagicPot shows in its own window.

KT logs and ignores ordinary exceptions raised by a plugin hook. Every failure in here
must therefore become a ``PluginBlockError``.

The confirm-card options and the plugin skeleton are adapted from KohakuTerrarium v2.2.7
``src/kohakuterrarium/builtins/plugins/permgate/plugin.py`` (commit
3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot.
"""

import hashlib
import hmac
import json
import os
from uuid import uuid4

from kohakuterrarium.modules.output.event import OutputEvent
from kohakuterrarium.modules.plugin.base import (
    BasePlugin,
    PluginBlockError,
    ToolVisibility,
)

FREE_TOOLS = frozenset({"mcp_list"})
ASK_TOOLS = frozenset({"read"})
CANVAS_TOOL = "mcp_call"
CANVAS_SERVER = "magicpot"
VISIBLE_TOOLS = FREE_TOOLS | ASK_TOOLS | {CANVAS_TOOL}


def sign_canvas_call(conversation, tool, args):
    """Seal one canvas call; the signature covers the exact text MagicPot parses."""
    body = json.dumps(
        {
            "conversation": conversation,
            "tool": tool,
            "args": args,
            "nonce": uuid4().hex,
        },
        ensure_ascii=False,
    )
    key = os.environ["MAGICPOT_KT_TICKET_KEY"].encode()
    if not key:
        raise PluginBlockError("Canvas calls cannot be signed.")
    return {
        "body": body,
        "mac": hmac.new(key, body.encode(), hashlib.sha256).hexdigest(),
    }


class MagicPotGate(BasePlugin):
    name = "magicpot_gate"
    priority = 100
    # Context-fork children only inherit plugins that opt in.
    inherit_fork_policy = True

    def __init__(self, **_options):
        super().__init__()
        self._context = None

    async def on_load(self, context):
        self._context = context

    def refuses_disable(self):
        return True

    def get_tool_visibility(self, context):
        return ToolVisibility(
            allowed_tools=VISIBLE_TOOLS, allowed_subagents=frozenset()
        )

    async def pre_subagent_run(self, task, **kwargs):
        raise PluginBlockError("Sub-agents are not available in MagicPot.")

    async def pre_tool_execute(self, args, **kwargs):
        try:
            return await self._decide(args, kwargs)
        except PluginBlockError:
            raise
        except Exception as error:
            raise PluginBlockError(
                f"MagicPot could not check this call ({type(error).__name__})."
            ) from error

    async def _decide(self, args, kwargs):
        tool = kwargs.get("tool_name")
        if tool in FREE_TOOLS:
            return None
        if tool == CANVAS_TOOL:
            return self._seal(args, kwargs)
        if tool in ASK_TOOLS:
            await self._ask(tool, args)
            return None
        raise PluginBlockError(f"{tool} is not available in MagicPot.")

    def _seal(self, args, kwargs):
        if args.get("server") != CANVAS_SERVER:
            raise PluginBlockError("Only the magicpot MCP server can be called.")
        conversation = kwargs["context"].creature_id
        if not conversation:
            raise PluginBlockError("This call does not belong to a conversation.")
        inner = args.get("args") or {}
        if isinstance(inner, str):
            inner = json.loads(inner)
        if not isinstance(inner, dict):
            raise PluginBlockError("Canvas tool arguments must be an object.")
        return {
            **args,
            "args": sign_canvas_call(conversation, args.get("tool", ""), inner),
        }

    async def _ask(self, tool, args):
        event = OutputEvent(
            type="confirm",
            interactive=True,
            surface="chat",
            id=f"magicpot_{uuid4().hex}",
            payload={
                "prompt": f"Allow {tool}?",
                "detail": json.dumps(args, ensure_ascii=False, default=str),
                "options": [
                    {"id": "allow_once", "label": "Allow once", "style": "primary"},
                    {"id": "deny", "label": "Deny", "style": "danger"},
                ],
                "default": "deny",
            },
        )
        reply = await self._context.emit_and_wait(event, timeout_s=None)
        if reply.action_id != "allow_once":
            raise PluginBlockError(f"{tool} was denied by the user.")
