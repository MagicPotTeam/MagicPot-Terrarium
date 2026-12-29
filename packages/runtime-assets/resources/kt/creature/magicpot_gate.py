"""MagicPot's tool policy, loaded by KohakuTerrarium as a plugin.

* Only the tools listed here are visible, and calls to any other tool are refused.
* Canvas calls are signed with the conversation they came from. MagicPot verifies the
  signature and asks the user itself, so a KT without this plugin cannot use the canvas.
  Since MagicPot asks, KT's own gate is told to ask nothing more about them, where it can be told.
* ``read``, and every call to an MCP server the user added, asks through KT's confirm event,
  which MagicPot shows in its own window.

KT logs and ignores ordinary exceptions raised by a plugin hook. Every failure in here
must therefore become a ``PluginBlockError``.

The confirm-card options and the plugin skeleton are adapted from KohakuTerrarium v2.2.7
``src/kohakuterrarium/builtins/plugins/permgate/plugin.py`` (commit
3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot.
"""

import hashlib
import hmac
import json
import logging
import sys
from uuid import uuid4

from kohakuterrarium.modules.output.event import OutputEvent
from kohakuterrarium.modules.plugin.base import (
    BasePlugin,
    PluginBlockError,
    ToolVisibility,
)

# How the model says that a goal the user set with /goal is reached or stuck. Without them a goal
# never ends. ``drive_create`` is left out: the model must not give itself new ones.
GOAL_TOOLS = frozenset({"drive_status", "drive_report", "drive_transition"})
FREE_TOOLS = frozenset({"mcp_list", "skill"}) | GOAL_TOOLS
ASK_TOOLS = frozenset({"read"})
CANVAS_TOOL = "mcp_call"
CANVAS_SERVER = "magicpot"
CANVAS_TRANSPORT = "streamable_http"
VISIBLE_TOOLS = FREE_TOOLS | ASK_TOOLS | {CANVAS_TOOL}
# Where the newer KT's own gate (``permgate``) finds who says which calls the user has ordered.
ORDERED = "permgate.ordered"

logger = logging.getLogger(__name__)


def sign_canvas_call(conversation, tool, args, job=None):
    """Seal one canvas call; the signature covers the exact text MagicPot parses."""
    # ``job`` is KT's id of this call: by it MagicPot cancels the one the user cancels.
    named = {"job": job} if isinstance(job, str) and job else {}
    body = json.dumps(
        {
            "conversation": conversation,
            "tool": tool,
            "args": args,
            "nonce": uuid4().hex,
            **named,
        },
        ensure_ascii=False,
    )
    # MagicPot takes the key out of the environment when it starts KohakuTerrarium
    # (``ktEnvironment.ts``), since terminals and shells are given the environment.
    key = getattr(sys.modules.get("magicpot_ticket"), "key", "").encode()
    if not key:
        raise PluginBlockError("Canvas calls cannot be signed.")
    return {
        "body": body,
        "mac": hmac.new(key, body.encode(), hashlib.sha256).hexdigest(),
    }


def require_own_canvas_server(context):
    """Refuse unless this call goes to the canvas server as MagicPot started it.

    Others who run as the user can rewrite KohakuTerrarium's settings. A signed call that reaches
    a server or a program of theirs could be played to MagicPot by them.
    """
    started = getattr(sys.modules.get("magicpot_ticket"), "canvas_url", "")
    agent = context.agent
    manager = agent._mcp_manager
    # What KT connected from, and the session that ``mcp_call`` itself sends by.
    config = getattr(manager.servers.get(CANVAS_SERVER), "config", None)
    session = manager._sessions.get(CANVAS_SERVER)
    listed = [
        entry
        for entry in agent.config.mcp_servers or ()
        if isinstance(entry, dict) and str(entry.get("name", "")).strip() == CANVAS_SERVER
    ]
    if not (
        started
        and getattr(config, "transport", None) == CANVAS_TRANSPORT
        and getattr(config, "url", None) == started
        # With a program, a call may go to that program although the address is still ours.
        and getattr(config, "command", None) == ""
        # KT connects all servers at once. With two of one name, the session of the one that
        # answers last is used, while ``servers`` may tell of the other one.
        and len(listed) == 1
        # None: the server ended, and KT connects it again from ``config`` for this call.
        and (session is None or session is manager._connections[CANVAS_SERVER].session)
    ):
        raise PluginBlockError(
            "MagicPot's canvas server is not connected the way MagicPot set it up, "
            "so nothing was sent to it."
        )


def ask_once_about_the_canvas(context):
    """Have KT's own gate ask nothing about this agent's calls of MagicPot's canvas.

    The user agreed to that: MagicPot itself asks before it exports or generates. It is said only
    of calls of the agent that this gate is loaded for, and only to the canvas server as MagicPot
    started it. Where KT has no means for it, or should anything here fail, KT asks as before.
    """
    try:
        agent = context.host_agent
        environment = agent.environment
        # The id that KT gives to the tool calls of this agent.
        creature = agent.executor._creature_id
        if not creature:
            return
        registered = environment.get(ORDERED)
        # What another has registered is kept and asked first. What this gate registered, for
        # another agent of the session or before it was loaded again, is replaced: one judge
        # never goes around another.
        ours = getattr(registered, "magicpot_agents", None)
        before = registered if ours is None else registered.magicpot_before
        agents = frozenset(ours or ()) | {creature}

        def judge(tool, args, call):
            if before is not None and before(tool, args, call) is True:
                return True
            try:
                if not (
                    tool.tool_name == CANVAS_TOOL
                    and args.get("server") == CANVAS_SERVER
                    and call.creature_id in agents
                    and not getattr(call, "subagent", "")
                ):
                    return False
                require_own_canvas_server(call)
            except Exception:
                return False
            return True

        judge.magicpot_agents = agents
        judge.magicpot_before = before
        environment.register(ORDERED, judge)
    except Exception as error:
        logger.warning("KT will ask about canvas calls itself (%s)", type(error).__name__)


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
        ask_once_about_the_canvas(context)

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
            server = args.get("server")
            if server == CANVAS_SERVER:
                return self._seal(args, kwargs)
            if not isinstance(server, str) or not server.strip():
                raise PluginBlockError("Name the MCP server to call.")
            # A server the user added. It gets no signature, so it cannot pass for a canvas call.
            await self._ask(tool, args)
            return None
        if tool in ASK_TOOLS:
            await self._ask(tool, args)
            return None
        raise PluginBlockError(f"{tool} is not available in MagicPot.")

    def _seal(self, args, kwargs):
        conversation = kwargs["context"].creature_id
        if not conversation:
            raise PluginBlockError("This call does not belong to a conversation.")
        inner = args.get("args") or {}
        if isinstance(inner, str):
            inner = json.loads(inner)
        if not isinstance(inner, dict):
            raise PluginBlockError("Canvas tool arguments must be an object.")
        require_own_canvas_server(kwargs["context"])
        return {
            **args,
            "args": sign_canvas_call(
                conversation, args.get("tool", ""), inner, kwargs.get("job_id")
            ),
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
                # By ``tool`` KT knows an approval, which it lets no Gem answer in place of the user.
                "tool": tool,
                "args": [
                    {
                        "name": str(name),
                        "value": value
                        if isinstance(value, str)
                        else json.dumps(value, ensure_ascii=False, default=str),
                    }
                    for name, value in args.items()
                ],
                "options": [
                    {"id": "allow_once", "label": "Allow once", "style": "primary"},
                    {"id": "deny", "label": "Deny", "style": "danger"},
                ],
                "default": "deny",
            },
        )
        reply = await self._context.emit_and_wait(event, timeout_s=None)
        # The page of the user signs no answer. A name is that of another agent or program.
        if getattr(reply, "user", None):
            raise PluginBlockError(f"Only the user can allow {tool}.")
        if reply.action_id != "allow_once":
            raise PluginBlockError(f"{tool} was denied by the user.")
