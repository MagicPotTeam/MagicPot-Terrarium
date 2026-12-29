/**
 * For tests: frames and history records as KohakuTerrarium 2.2.7 wrote them, copied from a run of
 * two calls in one turn, `canvas.export` through MCP and `read`, where the first failed while the
 * second waited for the user. Only the ids, the paths and the words of the failure are changed.
 */

const failure = 'provider answered 500, it may have been submitted'
const stopped = 'User manually interrupted this job.'

const frame = { source: 'magicpot', turn_index: 1, branch_id: 1 }

/** Told twice by KohakuTerrarium: as `activity`, and with this as the type. */
export const failedCallFrame = {
  type: 'activity',
  activity_type: 'tool_error',
  name: 'mcp_call[aaaaaa]',
  detail: `ERROR: ${failure}`,
  id: 'tool_error_19',
  job_id: 'mcp_call_aaaaaaaa',
  output: '',
  error: failure,
  interrupted: false,
  final_state: 'error',
  ts: 1798366353.8471777,
  log_position: 1798366298907016,
  ...frame
}

export const stoppedCallFrame = {
  type: 'activity',
  activity_type: 'tool_error',
  name: 'read[bbbbbb]',
  detail: `INTERRUPTED: ${stopped}`,
  id: 'tool_error_21',
  job_id: 'read_bbbbbbbb',
  output: '',
  error: stopped,
  interrupted: true,
  final_state: 'interrupted',
  ts: 1798366353.8609056,
  log_position: 1798366298907020,
  ...frame
}

export const interruptFrame = {
  type: 'activity',
  activity_type: 'interrupt',
  name: 'system',
  detail: 'Processing interrupted',
  id: 'interrupt_23',
  stopped_by: 'user',
  ts: 1798366353.8660727,
  log_position: 1798366298907023,
  ...frame
}

export const promotedFrame = {
  type: 'activity',
  activity_type: 'task_promoted',
  name: 'mcp_call[aaaaaa]',
  detail: 'Moved to background',
  id: 'task_promoted_13',
  job_id: 'mcp_call_aaaaaaaa',
  ts: 1798366353.301172,
  log_position: 1798366298907010,
  ...frame
}

const record = {
  turn_index: 1,
  branch_id: 1,
  spawned_in_turn: 1,
  parent_branch_path: [] as unknown[]
}

export const failedCallRecord = {
  type: 'tool_result',
  name: 'mcp_call',
  call_id: 'mcp_call_aaaaaaaa',
  output: '',
  error: failure,
  exit_code: null,
  cancelled: false,
  interrupted: false,
  final_state: 'error',
  event_id: 12,
  ts: 1798366353.8471265,
  _history_key: 'events:magicpot:magicpot:e000011',
  ...record
}

export const stoppedCallRecord = {
  type: 'tool_result',
  name: 'read',
  call_id: 'read_bbbbbbbb',
  output: '',
  error: stopped,
  exit_code: null,
  cancelled: false,
  interrupted: true,
  final_state: 'interrupted',
  event_id: 14,
  ts: 1798366353.8608537,
  _history_key: 'events:magicpot:magicpot:e000013',
  ...record
}

export const interruptRecord = {
  type: 'activity:interrupt',
  name: 'system',
  detail: 'Processing interrupted',
  stopped_by: 'user',
  event_id: 15,
  ts: 1798366353.8661106,
  _history_key: 'events:magicpot:magicpot:e000014',
  ...record
}
