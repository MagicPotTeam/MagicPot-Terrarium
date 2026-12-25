import type { KtTurnEvent } from './ktClient'

// The same fields as the types of these names in the application's shared LLM types, which take and
// give these values as they are.
export type LLMToolStatus = {
  runId: string
  toolCallId: string
  toolName: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
}

export type ToolHistoryEntry = {
  runId: string
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  content?: string
  error?: string
  metadata?: Record<string, unknown>
}

const UNFINISHED_TOOL_ERROR = 'Tool did not finish.'
const MCP_ERROR_PREFIX = '[MCP Error]'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function resolveToolCall(
  name: string,
  rawArgs: Record<string, unknown>
): { toolName: string; args: Record<string, unknown> } {
  if (name === 'mcp_call' && isRecord(rawArgs)) {
    const server = rawArgs.server
    const tool = rawArgs.tool
    const innerArgs = rawArgs.args
    if (
      server === 'magicpot' &&
      typeof tool === 'string' &&
      tool.length > 0 &&
      isRecord(innerArgs)
    ) {
      return { toolName: tool, args: innerArgs }
    }
  }
  return { toolName: name, args: rawArgs }
}

type Job = {
  entry: ToolHistoryEntry
  rawName: string
}

export class KtTurnEvents {
  private readonly options: {
    runId: string
    signal: AbortSignal
    onText(delta: string): void
    onTool(status: LLMToolStatus, history: ToolHistoryEntry[]): void
  }
  private readonly runId: string
  private readonly signal: AbortSignal
  private readonly entries: ToolHistoryEntry[] = []
  private readonly jobs = new Map<string, Job>()
  private finished = false

  constructor(options: {
    runId: string
    signal: AbortSignal
    onText(delta: string): void
    onTool(status: LLMToolStatus, history: ToolHistoryEntry[]): void
  }) {
    this.options = options
    this.runId = options.runId
    this.signal = options.signal
  }

  handle(event: KtTurnEvent): void {
    if (this.finished) return
    switch (event.type) {
      case 'text':
        this.options.onText(event.text)
        return
      case 'tool-start': {
        if (this.jobs.has(event.jobId)) return
        const resolved = resolveToolCall(event.name, event.args)
        const entry: ToolHistoryEntry = {
          runId: this.runId,
          toolCallId: event.jobId,
          toolName: resolved.toolName,
          args: structuredClone(resolved.args),
          status: 'running'
        }
        this.jobs.set(event.jobId, { entry, rawName: event.name })
        this.entries.push(entry)
        this.emitTool(entry)
        return
      }
      case 'tool-done': {
        const job = this.jobs.get(event.jobId)
        if (job === undefined || job.entry.status !== 'running') return
        if (job.rawName === 'mcp_call' && event.output.startsWith(MCP_ERROR_PREFIX)) {
          job.entry.status = this.signal.aborted ? 'cancelled' : 'failed'
          job.entry.error = event.output
        } else {
          job.entry.status = 'completed'
          job.entry.content = event.output
        }
        this.emitTool(job.entry)
        return
      }
      case 'tool-error': {
        const job = this.jobs.get(event.jobId)
        if (job === undefined || job.entry.status !== 'running') return
        job.entry.status = this.signal.aborted ? 'cancelled' : 'failed'
        job.entry.error = event.error
        this.emitTool(job.entry)
        return
      }
    }
  }

  toolHistory(): ToolHistoryEntry[] {
    return this.snapshot()
  }

  finish(outcome: 'completed' | 'cancelled' | 'failed'): void {
    if (this.finished) return
    this.finished = true
    const unfinished: ToolHistoryEntry[] = []
    for (const entry of this.entries) {
      if (entry.status === 'running') {
        entry.status = outcome === 'cancelled' || this.signal.aborted ? 'cancelled' : 'failed'
        entry.error = UNFINISHED_TOOL_ERROR
        unfinished.push(entry)
      }
    }
    for (const entry of unfinished) {
      this.emitTool(entry)
    }
  }

  private emitTool(entry: ToolHistoryEntry): void {
    const status: LLMToolStatus = {
      runId: entry.runId,
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      status: entry.status
    }
    this.options.onTool(status, this.snapshot())
  }

  private snapshot(): ToolHistoryEntry[] {
    return this.entries.map((entry) => {
      const copy: ToolHistoryEntry = {
        runId: entry.runId,
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        args: structuredClone(entry.args),
        status: entry.status
      }
      if (entry.content !== undefined) copy.content = entry.content
      if (entry.error !== undefined) copy.error = entry.error
      if (entry.metadata !== undefined) copy.metadata = structuredClone(entry.metadata)
      return copy
    })
  }
}
