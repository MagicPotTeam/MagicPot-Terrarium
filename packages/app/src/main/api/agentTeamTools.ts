/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/terrarium/tools/lifecycle.py`,
 * `src/kohakuterrarium/terrarium/tools/send.py`, `src/kohakuterrarium/terrarium/tools/status.py`
 * and `src/kohakuterrarium/terrarium/tools/channel.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0: the names, parameters
 * and meanings of the group tools. Modified for MagicPot.
 */
import { getAgentSessionKey, normalizeAgentRoute } from '@shared/agent'
import type { LLMFunctionTool } from '@shared/llm/nativeTools'
import type { AssistantRunToolProvider } from '../assistantRuntime/types'
import { getStrictAjv, lazyValidator } from '../utils/lazyAjvValidator'
import type { AgentTeamRuntime, TeamCaller, TeamVerb } from './agentTeamRuntime'

const text = (description: string) => ({ type: 'string', description }) as const
const creature = text('Member id or name from group_status.')
const llm = text('Model id or name the user has configured; default is the lead’s model.')
const pwd = text('Not supported: members share this conversation’s workspace.')
const object = <P extends object, R extends readonly string[]>(properties: P, required: R) =>
  ({ type: 'object', additionalProperties: false, properties, required }) as const
const verb = (name: string, description: string) =>
  ({
    name,
    description,
    inputSchema: object({ creature_id: creature }, ['creature_id'])
  }) as const

/** The lead's guidance for the whole group surface; the other tools stay short. */
const GUIDE = [
  'Snapshot your group: members, channels, output wires and state. Use it before dispatching work and to check progress.',
  'A member is a persistent teammate with its own conversation: it works on its own, wakes when a message arrives, and stays for follow-ups. Use members for open-ended or parallel work and back-and-forth; use a sub-agent for a single bounded job.',
  'Quick start: group_spawn_child(config_ref, task) adds a member and gives it its first task in one call; talk to it later with group_send. No member is wired back to you by itself: ask it in the task to answer with group_send, or add it without a task, group_wire(action "add", from: member, to: "lead"), then group_send the work to receive the final text of each of its turns automatically.',
  'For several members on one topic: group_channel(action "create"), then "wire" creature_ids with direction "listen", "send" or "both"; group_spawn_child(channels) wires a new member before its task arrives. A channel is a broadcast and nobody hears their own messages.',
  'A member can add a team of its own in the same way; parent_id shows who added whom.',
  'group_pause_node holds a member after its running turn and keeps its messages; group_resume_node continues. group_stop_node ends its running turn; group_start_node starts it again. group_remove_node takes it out of the group.',
  'After dispatching, end your turn: you are woken when a member reports. Do not poll. status is idle, busy or stopped.'
].join('\n')

const SEND = [
  {
    name: 'group_send',
    description:
      'Send a direct message to one creature in your group; it wakes the receiver for a turn. A member can send to the lead, to the one that added it and to members it added. Delivered means queued for that conversation, not that the work is done. Not for the whole group: use send_channel.',
    inputSchema: object(
      { to: text('Member id or name; "lead" for the lead.'), message: text('The message.') },
      ['to', 'message']
    )
  },
  {
    name: 'send_channel',
    description:
      'Broadcast a message on a channel you are wired to send on; it wakes every listener except you.',
    inputSchema: object(
      {
        channel: text('Channel name.'),
        message: text('The message.'),
        metadata: { type: 'object', description: 'Optional data kept with the message.' },
        reply_to: text('Optional message_id this answers.')
      },
      ['channel', 'message']
    )
  },
  {
    name: 'watch_channel',
    description:
      'Wake yourself with your own prompt whenever a message arrives on a channel. Returns a trigger_id; remove it with delete_trigger.',
    inputSchema: object(
      {
        channel_name: text('Channel name.'),
        prompt: text(
          'Optional prompt; may use {content}, {channel}, {sender}, {message_id} and {reply_to}.'
        ),
        filter_sender: text('Optional: only messages from this member (id or name).')
      },
      ['channel_name']
    )
  }
] as const

const STATUS = {
  name: 'group_status',
  description: GUIDE,
  inputSchema: object(
    {
      include_history: { type: 'boolean', description: 'Add recent channel messages.' },
      history_limit: { type: 'integer', minimum: 1, maximum: 50 },
      include_spawnable: {
        type: 'boolean',
        description: 'List what can be spawned (default true; the lead only).'
      }
    },
    []
  )
} as const

const MANAGE = [
  {
    name: 'group_spawn_child',
    description:
      'Add a member with an optional first task. It is not wired back to you: ask it in the task to answer with group_send, or wire it before sending work. Not for one-shot work; use a sub-agent for that.',
    inputSchema: object(
      {
        config_ref: text('What to spawn: general, swe, researcher, reviewer or critic.'),
        task: text('Optional first task, delivered immediately. Make it self-contained.'),
        name: text('Optional display name: letters, digits, "_" or "-".'),
        channels: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 16,
          description:
            'Existing channels the member listens and sends on, wired before the task is delivered.'
        },
        llm,
        pwd
      },
      ['config_ref']
    )
  },
  {
    name: 'group_add_node',
    description:
      'Add a member without a task and without a wire back to you. Use it with group_wire before group_send to receive its turn-end text automatically.',
    inputSchema: object(
      {
        config_path: text('What to add: general, swe, researcher, reviewer or critic.'),
        name: text('Optional display name.'),
        llm,
        pwd
      },
      ['config_path']
    )
  },
  verb(
    'group_remove_node',
    'Remove a member from your group for good; its conversation stays readable. To halt it for now use group_stop_node.'
  ),
  verb('group_start_node', 'Start a stopped member again; messages that waited for it run.'),
  verb('group_stop_node', 'Stop a member and end its running turn. You can start it again later.'),
  verb(
    'group_pause_node',
    'Hold a member: its running turn finishes and new messages wait until group_resume_node.'
  ),
  verb('group_resume_node', 'Continue a paused member; messages that waited for it run.'),
  verb(
    'group_kill_node',
    'Stop a member and mark it killed. It is the same forced stop as group_stop_node, not an OS kill.'
  ),
  {
    name: 'group_channel',
    description:
      'Create or delete a channel, or wire or unwire members to send and listen on it. Use it to set up broadcast routes. Not for output wires: use group_wire.',
    inputSchema: object(
      {
        action: { type: 'string', enum: ['create', 'delete', 'wire', 'unwire'] },
        channel: text('Channel name.'),
        description: text('For create: what the channel is for.'),
        creature_id: text('For wire and unwire: member id or name; "lead" for the lead.'),
        creature_ids: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 16,
          description: 'Several members to wire or unwire in one call.'
        },
        direction: {
          type: 'string',
          enum: ['send', 'listen', 'both'],
          description: 'For wire and unwire: what the member may do on the channel.'
        }
      },
      ['action', 'channel']
    )
  },
  {
    name: 'group_wire',
    description:
      'Add or remove an output wire: when the turn of "from" ends, its final text is delivered to "to".',
    inputSchema: object(
      {
        action: { type: 'string', enum: ['add', 'remove'] },
        from: text('Member id or name; default is you.'),
        to: text('For add: member id or name; "lead" for yourself.'),
        with_content: {
          type: 'boolean',
          description: 'false sends only a turn-end signal (default true).'
        },
        prompt: text('Optional receiver prompt; may use {source}, {target} and {content}.'),
        prompt_format: { type: 'string', enum: ['simple', 'jinja'] },
        allow_self_trigger: { type: 'boolean' },
        edge_id: text('For remove: the edge_id from group_status or add, with the same "from".')
      },
      ['action']
    )
  }
] as const

export const AGENT_TEAM_TOOL_NAMES: readonly string[] = [...SEND, STATUS, ...MANAGE].map(
  (tool) => tool.name
)
const VERBS: Readonly<Record<string, TeamVerb>> = {
  group_start_node: 'start',
  group_stop_node: 'stop',
  group_pause_node: 'pause',
  group_resume_node: 'resume',
  group_kill_node: 'kill'
}
const validators = new Map(
  [...SEND, STATUS, ...MANAGE].map((tool) => [
    tool.name as string,
    lazyValidator(() => getStrictAjv().compile(tool.inputSchema))
  ])
)
const READ_STATUS = {
  ...STATUS,
  description: 'Read your group: its members, channels, output wires and their state.'
}
/** What a member holds besides the messages: building and retiring a team of its own. */
const TEAM: readonly string[] = [
  'group_spawn_child',
  'group_remove_node',
  'group_start_node',
  'group_stop_node',
  'group_channel'
]

/**
 * KohakuTerrarium's group tools for one request. The caller comes from the admitted request, never
 * from arguments. The lead manages the group; a member manages the team it added itself, and reads
 * its place in the group from its system prompt (AgentTeamRuntime.section).
 */
export function createAgentTeamTools(options: {
  runtime: AgentTeamRuntime
  caller: TeamCaller
  lease: { assertLive(): void }
  assertInvocation(name: string): void
  /** A member's turn: throws once its team ended, so the turn is cut and not failed. */
  assertNotEnded?(): void
  /** Only group_status: the request may look at the team but starts nothing. */
  readOnly?: boolean
}): AssistantRunToolProvider {
  const { runtime, caller } = options
  const routeKey = getAgentSessionKey(normalizeAgentRoute(caller.route))
  const tools = options.readOnly
    ? [READ_STATUS]
    : runtime.isLead(caller)
      ? [STATUS, ...MANAGE, ...SEND]
      : [...MANAGE.filter((tool) => TEAM.includes(tool.name)), ...SEND]
  const names = new Set<string>(tools.map((tool) => tool.name))
  const run = (name: string, args: never): unknown => {
    if (VERBS[name])
      return runtime.setState(caller, (args as { creature_id: string }).creature_id, VERBS[name])
    switch (name) {
      case 'group_status':
        return runtime.status(caller, args)
      case 'group_send': {
        const { to, message } = args as { to: string; message: string }
        return runtime.send(caller, to, message)
      }
      case 'send_channel':
        return runtime.sendChannel(caller, args)
      case 'watch_channel':
        return runtime.watch(caller, args)
      case 'group_spawn_child': {
        const { config_ref, ...rest } = args as { config_ref: string }
        return runtime.add(caller, { config: config_ref, ...rest })
      }
      case 'group_add_node': {
        const { config_path, ...rest } = args as { config_path: string }
        return runtime.add(caller, { config: config_path, ...rest })
      }
      case 'group_remove_node':
        return runtime.remove(caller, (args as { creature_id: string }).creature_id)
      case 'group_channel':
        return runtime.editChannel(caller, args)
      default:
        return runtime.editWire(caller, args)
    }
  }
  return {
    listTools: () => structuredClone(tools) as unknown as LLMFunctionTool[],
    async callTool(name, args, context) {
      context.signal?.throwIfAborted()
      options.lease.assertLive()
      if (!names.has(name)) throw new Error('Team tool is unavailable.')
      options.assertInvocation(name)
      if (getAgentSessionKey(normalizeAgentRoute(context.route)) !== routeKey)
        throw new Error('Team tool is outside this Agent conversation.')
      if (!validators.get(name)!(args)) throw new Error(`Invalid ${name} arguments.`)
      options.assertNotEnded?.()
      return { content: JSON.stringify(run(name, args as never)) }
    }
  }
}
