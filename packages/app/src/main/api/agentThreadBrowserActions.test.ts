/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_actions.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port: vitest async tests; Python tuple assertions use arrays and camelCase Action
 * fields; asyncio cancel maps to AbortController; timeouts use the injected BatchRuntime so no
 * test waits on real time).
 */
import { describe, expect, it, vi } from 'vitest'
import { Action, type ActionContext } from './agentThreadBrowserActions'
import {
  ABORT_UNWIND_TIMEOUT_S,
  BatchReport,
  DONE,
  FAILED,
  IndexError,
  MAX_ACTIONS,
  MAX_BATCH_TIMER_MS,
  Outcome,
  PENDING,
  SKIPPED,
  WAIT_MAX_S,
  BATCH_MIN_S,
  BATCH_SLOW_ACTIONS,
  batchDeadlineS,
  defaultBatchRuntime,
  formatDetails,
  formatReport,
  hideTyped,
  isNeutral,
  parseActions,
  pyFormatG,
  reasonFor,
  runBatch,
  searchFence,
  type ActionInit,
  type BatchRuntime,
  type BatchWaitResult,
  type RunBatchOptions
} from './agentThreadBrowserActions'
import {
  ActionFailedError,
  ActionSpecError,
  DialogOpenedError,
  DialogPendingError,
  DriverDisconnectedError,
  DriverError,
  NotFileInputError,
  PageClosedError,
  InvalidRequestError
} from './agentThreadBrowserErrors'
import {
  evaluateArgs,
  frameView,
  navResponse,
  pageContent,
  probeFrames,
  type PageDriver
} from './agentThreadBrowserProtocol'

const ActionSpecErrorClass = ActionSpecError

type OracleAction = { fields: Record<string, unknown>; label: string }
type OracleSample = {
  input: unknown
  files: string[]
  secrets: string[] | null
  ok: boolean
  actions?: OracleAction[]
  errorName?: string
  message?: string
}

// prettier-ignore
const PARSE_ORACLE = [{"input": [{"kind": "click", "ref": "e5"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": [{"kind": "click", "ref": "e5"}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": [{"kind": "click", "ref": "e5"}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": {"kind": "click", "ref": "e5"}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": {"actions": [{"kind": "click", "ref": "e5"}]}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "[{\"kind\": \"click\", \"ref\": \"e5\"}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "Clicking now:\n```json\n[{\"kind\": \"click\", \"ref\": \"e5\"}]\n```\n", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "actions = [{\"kind\": \"click\", \"ref\": \"e5\"}] then done", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "prose before [remark] [{\"kind\": \"click\", \"ref\": \"e5\"}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "click", "x": 10, "y": 20}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 10.0, "y": 20.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (10, 20)"}]}, {"input": [{"kind": "click", "x": "10.5", "y": 3, "modifiers": "Shift"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 10.5, "y": 3.0, "button": "left", "double": false, "modifiers": ["Shift"], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (10.5, 3)"}]}, {"input": [{"kind": "click", "ref": " e5 ", "button": "right", "double": "true", "modifiers": ["Alt", "Control"]}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "right", "double": true, "modifiers": ["Alt", "Control"], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "[{\"kind\": \"click\", \"x\": 3, \"y\": 4.5, \"modifiers\": []}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 3.0, "y": 4.5, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (3, 4.5)"}]}, {"input": "[{\"kind\": \"click\", \"x\": 3, \"y\": 4.5, \"modifiers\": []}]", "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 3.0, "y": 4.5, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (3, 4.5)"}]}, {"input": "[{\"kind\": \"click\", \"x\": 3, \"y\": 4.5, \"modifiers\": []}]", "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 3.0, "y": 4.5, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (3, 4.5)"}]}, {"input": [{"kind": "click", "x": 0, "y": 4}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 0.0, "y": 4.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (0, 4)"}]}, {"input": [{"kind": "click", "x": 0, "y": 0}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": {"kind": "click", "x": 0, "y": 0}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": {"actions": [{"kind": "click", "x": 0, "y": 0}]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": "[{\"kind\": \"click\", \"x\": 0, \"y\": 0}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": "Clicking now:\n```json\n[{\"kind\": \"click\", \"x\": 0, \"y\": 0}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": "actions = [{\"kind\": \"click\", \"x\": 0, \"y\": 0}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": "prose before [remark] [{\"kind\": \"click\", \"x\": 0, \"y\": 0}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "click", "x": 100000, "y": 100000}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 100000.0, "y": 100000.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (100000, 100000)"}]}, {"input": [{"kind": "type", "ref": "e1", "text": ""}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": [{"kind": "type", "ref": "e1", "text": ""}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": [{"kind": "type", "ref": "e1", "text": ""}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": [{"kind": "type", "ref": "e1", "text": "hello", "submit": true, "slowly": "true"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "hello", "secret": null, "submit": true, "slowly": true, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": [{"kind": "type", "ref": "e1", "secret": "pw"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": "pw", "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": [{"kind": "type", "ref": "e1", "secret": "pw", "slowly": true}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (type): a secret cannot be typed slowly: it is set in one step on the checked element; set slowly to false or remove it"}, {"input": [{"kind": "type", "ref": "e1", "secret": "pw", "slowly": "False"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": "pw", "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": [{"kind": "type", "ref": "e1", "secret": "pw", "slowly": "False"}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": "pw", "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": [{"kind": "type", "ref": "e1", "secret": "pw", "slowly": "False"}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": "pw", "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": {"kind": "type", "ref": "e1", "secret": "pw", "slowly": "False"}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": "pw", "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": {"actions": [{"kind": "type", "ref": "e1", "secret": "pw", "slowly": "False"}]}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": "pw", "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": "[{\"kind\": \"type\", \"ref\": \"e1\", \"secret\": \"pw\", \"slowly\": \"False\"}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": "pw", "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": "Clicking now:\n```json\n[{\"kind\": \"type\", \"ref\": \"e1\", \"secret\": \"pw\", \"slowly\": \"False\"}]\n```\n", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": "pw", "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": "actions = [{\"kind\": \"type\", \"ref\": \"e1\", \"secret\": \"pw\", \"slowly\": \"False\"}] then done", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": "pw", "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": "prose before [remark] [{\"kind\": \"type\", \"ref\": \"e1\", \"secret\": \"pw\", \"slowly\": \"False\"}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "type", "ref": "e1", "text": 5}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (type): field 'text' must be a string"}, {"input": [{"kind": "type", "ref": "e1", "text": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (type): field 'text' is longer than 10000 characters"}, {"input": [{"kind": "type", "ref": "e1", "secret": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (type): field 'secret' is longer than 128 characters"}, {"input": [{"kind": "select", "ref": "e1", "values": "Red"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "select", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": ["Red"], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "select e1"}]}, {"input": [{"kind": "select", "ref": "e1", "values": "Red"}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "select", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": ["Red"], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "select e1"}]}, {"input": [{"kind": "select", "ref": "e1", "values": "Red"}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "select", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": ["Red"], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "select e1"}]}, {"input": [{"kind": "select", "ref": "e1", "values": ["Red", "Blue"]}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "select", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": ["Red", "Blue"], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "select e1"}]}, {"input": [{"kind": "select", "ref": "e1"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (select): field 'values' must be a non-empty list of option labels"}, {"input": {"kind": "select", "ref": "e1"}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (select): field 'values' must be a non-empty list of option labels"}, {"input": {"actions": [{"kind": "select", "ref": "e1"}]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (select): field 'values' must be a non-empty list of option labels"}, {"input": "[{\"kind\": \"select\", \"ref\": \"e1\"}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (select): field 'values' must be a non-empty list of option labels"}, {"input": "Clicking now:\n```json\n[{\"kind\": \"select\", \"ref\": \"e1\"}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (select): field 'values' must be a non-empty list of option labels"}, {"input": "actions = [{\"kind\": \"select\", \"ref\": \"e1\"}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (select): field 'values' must be a non-empty list of option labels"}, {"input": "prose before [remark] [{\"kind\": \"select\", \"ref\": \"e1\"}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "select", "ref": "e1", "values": [1]}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (select): field 'values' must be a non-empty list of option labels"}, {"input": [{"kind": "check", "ref": "e1"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "check", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "check e1"}]}, {"input": [{"kind": "check", "ref": "e1"}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "check", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "check e1"}]}, {"input": [{"kind": "check", "ref": "e1"}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "check", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "check e1"}]}, {"input": [{"kind": "check", "ref": "e1", "checked": false}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "check", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": false, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "check e1"}]}, {"input": [{"kind": "check", "ref": "e1", "checked": "TRUE"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "check", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "check e1"}]}, {"input": [{"kind": "press", "key": "Enter"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "Enter", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press Enter"}]}, {"input": [{"kind": "press", "key": "a", "ref": "f2e3"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": "f2e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "a", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press a on f2e3"}]}, {"input": [{"kind": "press", "key": "a", "ref": "f2e3"}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": "f2e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "a", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press a on f2e3"}]}, {"input": [{"kind": "press", "key": "a", "ref": "f2e3"}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": "f2e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "a", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press a on f2e3"}]}, {"input": {"kind": "press", "key": "a", "ref": "f2e3"}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": "f2e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "a", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press a on f2e3"}]}, {"input": {"actions": [{"kind": "press", "key": "a", "ref": "f2e3"}]}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": "f2e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "a", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press a on f2e3"}]}, {"input": "[{\"kind\": \"press\", \"key\": \"a\", \"ref\": \"f2e3\"}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": "f2e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "a", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press a on f2e3"}]}, {"input": "Clicking now:\n```json\n[{\"kind\": \"press\", \"key\": \"a\", \"ref\": \"f2e3\"}]\n```\n", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": "f2e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "a", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press a on f2e3"}]}, {"input": "actions = [{\"kind\": \"press\", \"key\": \"a\", \"ref\": \"f2e3\"}] then done", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": "f2e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "a", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press a on f2e3"}]}, {"input": "prose before [remark] [{\"kind\": \"press\", \"key\": \"a\", \"ref\": \"f2e3\"}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "press", "key": ""}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (press): field 'key' is required"}, {"input": [{"kind": "hover", "ref": "e3"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "hover", "ref": "e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "hover e3"}]}, {"input": [{"kind": "hover", "x": "5", "y": 6}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "hover", "ref": null, "x": 5.0, "y": 6.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "hover at (5, 6)"}]}, {"input": [{"kind": "scroll"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 600.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (0, 600)"}]}, {"input": [{"kind": "scroll"}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 600.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (0, 600)"}]}, {"input": [{"kind": "scroll"}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 600.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (0, 600)"}]}, {"input": [{"kind": "scroll", "dy": -100}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": -100.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (0, -100)"}]}, {"input": [{"kind": "scroll", "ref": "e3", "dx": 50, "dy": 10}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": "e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll e3"}]}, {"input": {"kind": "scroll", "ref": "e3", "dx": 50, "dy": 10}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": "e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll e3"}]}, {"input": {"actions": [{"kind": "scroll", "ref": "e3", "dx": 50, "dy": 10}]}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": "e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll e3"}]}, {"input": "[{\"kind\": \"scroll\", \"ref\": \"e3\", \"dx\": 50, \"dy\": 10}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": "e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll e3"}]}, {"input": "Clicking now:\n```json\n[{\"kind\": \"scroll\", \"ref\": \"e3\", \"dx\": 50, \"dy\": 10}]\n```\n", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": "e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll e3"}]}, {"input": "actions = [{\"kind\": \"scroll\", \"ref\": \"e3\", \"dx\": 50, \"dy\": 10}] then done", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": "e3", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll e3"}]}, {"input": "prose before [remark] [{\"kind\": \"scroll\", \"ref\": \"e3\", \"dx\": 50, \"dy\": 10}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "drag", "ref": "e1", "to": "e2"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "drag", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": "e2", "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "drag e1 to e2"}]}, {"input": [{"kind": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 4}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "drag", "ref": null, "x": 1.0, "y": 2.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": 3.0, "to_y": 4.0, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "drag (1, 2) to (3, 4)"}]}, {"input": [{"kind": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 4}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "drag", "ref": null, "x": 1.0, "y": 2.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": 3.0, "to_y": 4.0, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "drag (1, 2) to (3, 4)"}]}, {"input": [{"kind": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 4}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "drag", "ref": null, "x": 1.0, "y": 2.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": 3.0, "to_y": 4.0, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "drag (1, 2) to (3, 4)"}]}, {"input": [{"kind": "drag", "ref": "e1", "to_x": 5, "to_y": 6}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "drag", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": 5.0, "to_y": 6.0, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "drag e1 to (5, 6)"}]}, {"input": [{"kind": "drag", "ref": "e1"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'to' is required (or 'to_x' and 'to_y' in CSS pixels)"}, {"input": [{"kind": "drag", "to": "e1"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "drag", "ref": "e1", "to_x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'to_y' is required"}, {"input": [{"kind": "drag", "ref": "e1", "to_x": 1}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'to_y' is required"}, {"input": [{"kind": "drag", "ref": "e1", "to_x": 1}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'to_y' is required"}, {"input": {"kind": "drag", "ref": "e1", "to_x": 1}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'to_y' is required"}, {"input": {"actions": [{"kind": "drag", "ref": "e1", "to_x": 1}]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'to_y' is required"}, {"input": "[{\"kind\": \"drag\", \"ref\": \"e1\", \"to_x\": 1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'to_y' is required"}, {"input": "Clicking now:\n```json\n[{\"kind\": \"drag\", \"ref\": \"e1\", \"to_x\": 1}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'to_y' is required"}, {"input": "actions = [{\"kind\": \"drag\", \"ref\": \"e1\", \"to_x\": 1}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'to_y' is required"}, {"input": "prose before [remark] [{\"kind\": \"drag\", \"ref\": \"e1\", \"to_x\": 1}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "upload", "ref": "e1", "files": 0}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): file index 0 is out of range: the call's 'files' argument has 0 entries"}, {"input": [{"kind": "upload", "ref": "e1", "files": [0, 1]}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): file index 0 is out of range: the call's 'files' argument has 0 entries"}, {"input": [{"kind": "upload", "ref": "e1"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must list indexes into the call's 'files' argument"}, {"input": [{"kind": "upload", "ref": "e1", "files": ["a"]}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": [{"kind": "upload", "ref": "e1", "files": ["a"]}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": [{"kind": "upload", "ref": "e1", "files": ["a"]}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": [{"kind": "upload", "ref": "e1", "files": [2]}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): file index 2 is out of range: the call's 'files' argument has 0 entries"}, {"input": [{"kind": "upload", "ref": "e1", "files": [true]}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": {"kind": "upload", "ref": "e1", "files": [true]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": {"actions": [{"kind": "upload", "ref": "e1", "files": [true]}]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "[{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [true]}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "Clicking now:\n```json\n[{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [true]}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "actions = [{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [true]}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "prose before [remark] [{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [true]}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": "[{\"kind\": \"wait\", \"seconds\": 0.5}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": 0.5, "accept": true}, "label": "wait 0.5 s"}]}, {"input": [{"kind": "wait", "seconds": 10}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": 10.0, "accept": true}, "label": "wait 10 s"}]}, {"input": [{"kind": "wait", "seconds": 10}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": 10.0, "accept": true}, "label": "wait 10 s"}]}, {"input": [{"kind": "wait", "seconds": 10}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": 10.0, "accept": true}, "label": "wait 10 s"}]}, {"input": [{"kind": "wait", "seconds": 11}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): field 'seconds' must be between 0 and 10"}, {"input": [{"kind": "wait", "text": "Hello"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "Hello", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "wait for text"}]}, {"input": [{"kind": "wait", "text_gone": "Loading"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": "Loading", "seconds": null, "accept": true}, "label": "wait for text gone"}]}, {"input": [{"kind": "wait"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them"}, {"input": [{"kind": "wait"}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them"}, {"input": [{"kind": "wait"}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them"}, {"input": {"kind": "wait"}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them"}, {"input": {"actions": [{"kind": "wait"}]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them"}, {"input": "[{\"kind\": \"wait\"}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them"}, {"input": "Clicking now:\n```json\n[{\"kind\": \"wait\"}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them"}, {"input": "actions = [{\"kind\": \"wait\"}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them"}, {"input": "prose before [remark] [{\"kind\": \"wait\"}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "wait", "text": "", "seconds": 2}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": 2.0, "accept": true}, "label": "wait 2 s"}]}, {"input": [{"kind": "dialog"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "dialog", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "dialog accept"}]}, {"input": [{"kind": "dialog", "accept": "false", "text": "hi"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "dialog", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "hi", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": false}, "label": "dialog dismiss"}]}, {"input": [{"kind": "dialog", "accept": "maybe"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (dialog): field 'accept' must be true or false"}, {"input": [{"kind": "dialog", "accept": "maybe"}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (dialog): field 'accept' must be true or false"}, {"input": [{"kind": "dialog", "accept": "maybe"}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (dialog): field 'accept' must be true or false"}, {"input": [{"action": "hover", "ref": "e1"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "hover", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "hover e1"}]}, {"input": [{"kind": "click", "ref": "e1", "checked": false}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": {"kind": "click", "ref": "e1", "checked": false}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": {"actions": [{"kind": "click", "ref": "e1", "checked": false}]}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "[{\"kind\": \"click\", \"ref\": \"e1\", \"checked\": false}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "Clicking now:\n```json\n[{\"kind\": \"click\", \"ref\": \"e1\", \"checked\": false}]\n```\n", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "actions = [{\"kind\": \"click\", \"ref\": \"e1\", \"checked\": false}] then done", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "prose before [remark] [{\"kind\": \"click\", \"ref\": \"e1\", \"checked\": false}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "click", "ref": "e1", "accept": false}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": [{"kind": "click", "ref": "e1", "key": "a"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'key' does not apply to click; set it to \"\" or remove it"}, {"input": [{"kind": "click", "ref": "e1", "key": "a"}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'key' does not apply to click; set it to \"\" or remove it"}, {"input": [{"kind": "click", "ref": "e1", "key": "a"}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'key' does not apply to click; set it to \"\" or remove it"}, {"input": [{"ref": "e1"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": [{"kind": "tap"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: unknown kind 'tap'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": [{"kind": "click", "ref": "e1", "value": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): unknown field 'value'; allowed: button, double, modifiers, ref, x, y"}, {"input": [{"kind": "click", "ref": "button"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 'button'"}, {"input": [{"kind": "click", "ref": "button"}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 'button'"}, {"input": [{"kind": "click", "ref": "button"}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 'button'"}, {"input": {"kind": "click", "ref": "button"}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 'button'"}, {"input": {"actions": [{"kind": "click", "ref": "button"}]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 'button'"}, {"input": "[{\"kind\": \"click\", \"ref\": \"button\"}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 'button'"}, {"input": "Clicking now:\n```json\n[{\"kind\": \"click\", \"ref\": \"button\"}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 'button'"}, {"input": "actions = [{\"kind\": \"click\", \"ref\": \"button\"}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 'button'"}, {"input": "prose before [remark] [{\"kind\": \"click\", \"ref\": \"button\"}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "click", "x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'y' is required"}, {"input": [{"kind": "click", "x": -5, "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": [{"kind": "click", "x": "a", "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": [{"kind": "click", "x": true, "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": [{"kind": "click", "x": true, "y": 1}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": [{"kind": "click", "x": true, "y": 1}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": [{"kind": "click", "x": false, "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": [{"kind": "click", "x": null, "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' is required"}, {"input": {"kind": "click", "x": null, "y": 1}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' is required"}, {"input": {"actions": [{"kind": "click", "x": null, "y": 1}]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' is required"}, {"input": "[{\"kind\": \"click\", \"x\": null, \"y\": 1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' is required"}, {"input": "Clicking now:\n```json\n[{\"kind\": \"click\", \"x\": null, \"y\": 1}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' is required"}, {"input": "actions = [{\"kind\": \"click\", \"x\": null, \"y\": 1}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' is required"}, {"input": "prose before [remark] [{\"kind\": \"click\", \"x\": null, \"y\": 1}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "click", "x": "nan", "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": [{"kind": "click", "x": "inf", "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": [{"kind": "click", "x": "inf", "y": 1}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": [{"kind": "click", "x": "inf", "y": 1}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": [{"kind": "click", "x": "1e400", "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": [{"kind": "click", "x": "\uff11\uff12.\uff15", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 12.5, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (12.5, 1)"}]}, {"input": [{"kind": "click", "x": "1_0.5", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 10.5, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (10.5, 1)"}]}, {"input": [{"kind": "click", "x": " \u001c1", "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": [{"kind": "click", "x": " \u001c1", "y": 1}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": [{"kind": "click", "x": " \u001c1", "y": 1}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": {"kind": "click", "x": " \u001c1", "y": 1}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": {"actions": [{"kind": "click", "x": " \u001c1", "y": 1}]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": "[{\"kind\": \"click\", \"x\": \" \\u001c1\", \"y\": 1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": "Clicking now:\n```json\n[{\"kind\": \"click\", \"x\": \" \\u001c1\", \"y\": 1}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": "actions = [{\"kind\": \"click\", \"x\": \" \\u001c1\", \"y\": 1}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": "prose before [remark] [{\"kind\": \"click\", \"x\": \" \\u001c1\", \"y\": 1}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "click", "x": " 3 ", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 3.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (3, 1)"}]}, {"input": [{"kind": "click", "ref": "e\uff11\uff12"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e\uff11\uff12", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e\uff11\uff12"}]}, {"input": [{"kind": "click", "ref": "e\u00b2"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 'e\u00b2'"}, {"input": [{"kind": "click", "ref": "f\u0661\u0662e\u0663"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "f\u0661\u0662e\u0663", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click f\u0661\u0662e\u0663"}]}, {"input": [{"kind": "click", "ref": "f\u0661\u0662e\u0663"}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "f\u0661\u0662e\u0663", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click f\u0661\u0662e\u0663"}]}, {"input": [{"kind": "click", "ref": "f\u0661\u0662e\u0663"}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "f\u0661\u0662e\u0663", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click f\u0661\u0662e\u0663"}]}, {"input": [{"kind": "click", "ref": "e5\n"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": [{"kind": "click", "ref": "\u3000e5\u3000"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": {"kind": "click", "ref": "\u3000e5\u3000"}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": {"actions": [{"kind": "click", "ref": "\u3000e5\u3000"}]}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "[{\"kind\": \"click\", \"ref\": \"\\u3000e5\\u3000\"}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "Clicking now:\n```json\n[{\"kind\": \"click\", \"ref\": \"\\u3000e5\\u3000\"}]\n```\n", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "actions = [{\"kind\": \"click\", \"ref\": \"\\u3000e5\\u3000\"}] then done", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "prose before [remark] [{\"kind\": \"click\", \"ref\": \"\\u3000e5\\u3000\"}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "click", "ref": "e1", "button": "side"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'button' must be one of left, right, middle"}, {"input": [{"kind": "click", "ref": "e1", "double": "yes"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'double' must be true or false"}, {"input": [{"kind": "click", "ref": "e1", "double": "yes"}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'double' must be true or false"}, {"input": [{"kind": "click", "ref": "e1", "double": "yes"}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'double' must be true or false"}, {"input": [{"kind": "click", "ref": "e1", "modifiers": ["Hyper"]}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'modifiers' must list keys from Alt, Control, ControlOrMeta, Meta, Shift"}, {"input": [{"kind": "click", "ref": "e1", "modifiers": "Meta"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": ["Meta"], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": [{"kind": "click", "ref": "e1", "modifiers": []}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": [{"kind": "click", "ref": "e1", "modifiers": null}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": [{"kind": "click", "ref": "e1", "modifiers": null}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": [{"kind": "click", "ref": "e1", "modifiers": null}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": {"kind": "click", "ref": "e1", "modifiers": null}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": {"actions": [{"kind": "click", "ref": "e1", "modifiers": null}]}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "[{\"kind\": \"click\", \"ref\": \"e1\", \"modifiers\": null}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "Clicking now:\n```json\n[{\"kind\": \"click\", \"ref\": \"e1\", \"modifiers\": null}]\n```\n", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "actions = [{\"kind\": \"click\", \"ref\": \"e1\", \"modifiers\": null}] then done", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "prose before [remark] [{\"kind\": \"click\", \"ref\": \"e1\", \"modifiers\": null}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "drag", "ref": "e1", "to": " e2 ", "button": "left"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "drag", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": "e2", "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "drag e1 to e2"}]}, {"input": [{"kind": "hover", "x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'y' is required"}, {"input": [{"kind": "type", "ref": "e1", "text": "my private note", "text_gone": "x"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (type): field 'text_gone' does not apply to type; set it to \"\" or remove it"}, {"input": [{"kind": "scroll", "ref": "e1", "dx": 5}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll e1"}]}, {"input": [{"kind": "scroll", "ref": "e1", "dx": 5}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll e1"}]}, {"input": [{"kind": "scroll", "ref": "e1", "dx": 5}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll e1"}]}, {"input": [{"kind": "scroll", "x": 3, "dy": 5}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (scroll): field 'x' does not apply to scroll; set it to 0 or remove it"}, {"input": [{"kind": "wait", "text": "a", "text_gone": "b", "seconds": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "a", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "wait for text"}]}, {"input": {"kind": "wait", "text": "a", "text_gone": "b", "seconds": 1}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "a", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "wait for text"}]}, {"input": {"actions": [{"kind": "wait", "text": "a", "text_gone": "b", "seconds": 1}]}, "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "a", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "wait for text"}]}, {"input": "[{\"kind\": \"wait\", \"text\": \"a\", \"text_gone\": \"b\", \"seconds\": 1}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "a", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "wait for text"}]}, {"input": "Clicking now:\n```json\n[{\"kind\": \"wait\", \"text\": \"a\", \"text_gone\": \"b\", \"seconds\": 1}]\n```\n", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "a", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "wait for text"}]}, {"input": "actions = [{\"kind\": \"wait\", \"text\": \"a\", \"text_gone\": \"b\", \"seconds\": 1}] then done", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "a", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "wait for text"}]}, {"input": "prose before [remark] [{\"kind\": \"wait\", \"text\": \"a\", \"text_gone\": \"b\", \"seconds\": 1}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "wait", "text_gone": "b", "seconds": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": "b", "seconds": null, "accept": true}, "label": "wait for text gone"}]}, {"input": [{"kind": "wait", "text": "", "text_gone": "b"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": "b", "seconds": null, "accept": true}, "label": "wait for text gone"}]}, {"input": [{"kind": "wait", "text": "", "text_gone": "b"}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": "b", "seconds": null, "accept": true}, "label": "wait for text gone"}]}, {"input": [{"kind": "wait", "text": "", "text_gone": "b"}], "files": [], "secrets": ["pw"], "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": "b", "seconds": null, "accept": true}, "label": "wait for text gone"}]}, {"input": [{"kind": "wait", "seconds": 0}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them"}, {"input": [{"kind": "dialog", "text": ""}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "dialog", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "dialog accept"}]}, {"input": [{"kind": "dialog", "text": "hi", "accept": false}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "dialog", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "hi", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": false}, "label": "dialog dismiss"}]}, {"input": "[{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [0.0]}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "[{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [0.0]}]", "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "[{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [0.0]}]", "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [0.0]}", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "{\"actions\": [{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [0.0]}]}", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "Clicking now:\n```json\n[{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [0.0]}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "actions = [{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [0.0]}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "prose before [remark] [{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": [0.0]}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "check", "ref": "e1", "checked": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (check): field 'checked' must be true or false"}, {"input": [{"kind": "check", "ref": "e1", "checked": "no"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (check): field 'checked' must be true or false"}, {"input": [{"kind": "upload", "ref": "e1", "files": [-1]}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): file index -1 is out of range: the call's 'files' argument has 0 entries"}, {"input": [{"kind": "upload", "ref": "e1", "files": [0, 1]}], "files": ["/a", "/b"], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "upload", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [0, 1], "text_gone": null, "seconds": null, "accept": true}, "label": "upload e1"}]}, {"input": [{"kind": "upload", "ref": "e1", "files": [0, 1]}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): file index 0 is out of range: the call's 'files' argument has 0 entries"}, {"input": [{"kind": "upload", "ref": "e1", "files": true}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must list indexes into the call's 'files' argument"}, {"input": [{"kind": "upload", "ref": "e1", "files": []}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must list indexes into the call's 'files' argument"}, {"input": {"kind": "upload", "ref": "e1", "files": []}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must list indexes into the call's 'files' argument"}, {"input": {"actions": [{"kind": "upload", "ref": "e1", "files": []}]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must list indexes into the call's 'files' argument"}, {"input": "[{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": []}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must list indexes into the call's 'files' argument"}, {"input": "Clicking now:\n```json\n[{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": []}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must list indexes into the call's 'files' argument"}, {"input": "actions = [{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": []}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must list indexes into the call's 'files' argument"}, {"input": "prose before [remark] [{\"kind\": \"upload\", \"ref\": \"e1\", \"files\": []}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": "upload", "ref": "e1", "files": "0"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must list indexes into the call's 'files' argument"}, {"input": [{"kind": "click", "ref": 5}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 5"}, {"input": [{"kind": "click", "ref": 5}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 5"}, {"input": [{"kind": "click", "ref": 5}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' must be a ref from a snapshot, like 'e12', got 5"}, {"input": [{"kind": "type", "ref": "e1", "slowly": "TRUE", "submit": "True"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "", "secret": null, "submit": true, "slowly": true, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": [{"kind": "type", "ref": "e1", "slowly": "TRUE ", "text": "x"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (type): field 'slowly' must be true or false"}, {"input": [{"kind": ""}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": [{"kind": null}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": [{"kind": null}], "files": ["/a", "/b"], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": [{"kind": null}], "files": [], "secrets": ["pw"], "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": {"kind": null}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": {"actions": [{"kind": null}]}, "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": "[{\"kind\": null}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": "Clicking now:\n```json\n[{\"kind\": null}]\n```\n", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": "actions = [{\"kind\": null}] then done", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": "prose before [remark] [{\"kind\": null}] trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 15 (char 14)"}, {"input": [{"kind": 5}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": [{"kind": "click", "ref": "e1", "x": 2, "y": 3}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "[{\"kind\":\"click\",\"x\":1e400,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": "[{\"kind\":\"click\",\"x\":-1e400,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": "[{\"kind\":\"click\",\"x\":10.0,\"y\":1}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 10.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (10, 1)"}]}, {"input": "[{\"kind\":\"click\",\"x\":0.0,\"y\":1}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 0.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (0, 1)"}]}, {"input": "[{\"kind\":\"click\",\"x\":-0.0,\"y\":1}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": -0.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (-0, 1)"}]}, {"input": "[{\"kind\":\"click\",\"x\":100000,\"y\":100000}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 100000.0, "y": 100000.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (100000, 100000)"}]}, {"input": "[{\"kind\":\"click\",\"x\":100001,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": "[{\"kind\":\"click\",\"x\":NaN,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": "[{\"kind\":\"click\",\"x\":Infinity,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": "[{\"kind\":\"click\",\"x\":-Infinity,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": "[{\"kind\":\"click\",\"x\":NaNx,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 25 (char 24)"}, {"input": "[{\"kind\":\"click\",\"x\":-NaN,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 22 (char 21)"}, {"input": "[{\"kind\":\"click\",\"x\":01,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 23 (char 22)"}, {"input": "[{\"kind\":\"click\",\"x\":1.,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 23 (char 22)"}, {"input": "[{\"kind\":\"click\",\"x\":.5,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 22 (char 21)"}, {"input": "[{\"kind\":\"click\",\"x\":+1,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 22 (char 21)"}, {"input": "[{\"kind\":\"click\",\"x\":1e,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 23 (char 22)"}, {"input": "[{\"kind\":\"upload\",\"ref\":\"e1\",\"files\":0.0}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must list indexes into the call's 'files' argument"}, {"input": "[{\"kind\":\"upload\",\"ref\":\"e1\",\"files\":True}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 38 (char 37)"}, {"input": "[{\"kind\":\"upload\",\"ref\":\"e1\",\"files\":[True]}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 39 (char 38)"}, {"input": "[{\"kind\":\"upload\",\"ref\":\"e1\",\"files\":[0.0]}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (upload): field 'files' must contain integer indexes"}, {"input": "[{\"kind\":\"click\",\"x\":99999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Exceeds the limit (4300 digits) for integer string conversion: value has 4301 digits; use sys.set_int_max_str_digits() to increase the limit"}, {"input": "[{\"kind\":\"click\",\"x\":9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "OverflowError", "message": "int too large to convert to float"}, {"input": "[{\"kind\":\"click\",\"x\":100000000000000000000,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": "[{\"kind\":\"click\",\"x\":true,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": "[{\"kind\":\"click\",\"x\":false,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": "[{\"kind\":\"click\",\"x\":null,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' is required"}, {"input": "[]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is empty; give at least one action"}, {"input": "[1]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: each action must be an object with a 'kind'"}, {"input": "[\"click\"]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: each action must be an object with a 'kind'"}, {"input": "42", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions must be a list of action objects"}, {"input": "\"hello\"", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions must be a list of action objects"}, {"input": "true", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions must be a list of action objects"}, {"input": "{}", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": "{\"foo\": 1}", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: missing 'kind'; one of click, type, select, check, press, hover, scroll, drag, upload, wait, dialog"}, {"input": "{\"kind\": \"click\", \"ref\": \"e1\", \"x\": 1, \"y\": 2}", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "{\"actions\": [{\"kind\": \"press\", \"key\": \"Enter\"}]}", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "Enter", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press Enter"}]}, {"input": "{\"actions\": \"no\"}", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions must be a JSON list of action objects, e.g. [{\"kind\": \"click\", \"ref\": \"e5\"}]"}, {"input": "{\"actions\": []}", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is empty; give at least one action"}, {"input": "[{\"kind\":\"click\",\"ref\":\"e1\"},{\"kind\":\"click\",\"ref\":\"e2\"}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}, {"fields": {"index": 1, "kind": "click", "ref": "e2", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e2"}]}, {"input": "[{broken", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting property name enclosed in double quotes: line 1 column 3 (char 2)"}, {"input": "[1,", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 4 (char 3)"}, {"input": "{\"a\":}", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting value: line 1 column 6 (char 5)"}, {"input": "{\"a\" 1}", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ':' delimiter: line 1 column 6 (char 5)"}, {"input": "{\"a\":1,}", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Illegal trailing comma before end of object: line 1 column 7 (char 6)"}, {"input": "[1,]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Illegal trailing comma before end of array: line 1 column 3 (char 2)"}, {"input": "[1 NaN]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 4 (char 3)"}, {"input": "[NaN 1]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 6 (char 5)"}, {"input": "[Infinityx]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 10 (char 9)"}, {"input": "[-Infinityx]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 11 (char 10)"}, {"input": "[\"\\q\"]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Invalid \\escape: line 1 column 3 (char 2)"}, {"input": "[\"\\u12\"]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Invalid \\uXXXX escape: line 1 column 4 (char 3)"}, {"input": "[\"\\u0041\"]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: each action must be an object with a 'kind'"}, {"input": "[\"a\u0001b\"]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Invalid control character at: line 1 column 4 (char 3)"}, {"input": "[\"unterminated", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Unterminated string starting at: line 1 column 2 (char 1)"}, {"input": "[\"a\\\"b\"]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: each action must be an object with a 'kind'"}, {"input": "[\"a\\\\b\"]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0]: each action must be an object with a 'kind'"}, {"input": "[{\"kind\":\"click\",\"ref\":\"e1\"}] trailing", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e1"}]}, {"input": "prefix\n\n [{broken", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting property name enclosed in double quotes: line 3 column 4 (char 11)"}, {"input": "\u524d\u7f00\ud83d\ude00 [{\"kind\":\"click\",\"x\":01,\"y\":1}]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 27 (char 26)"}, {"input": "a\nb\n[{\"kind\":\"click\",\"ref\":\"e5\"}] tail", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "```json\n[{broken\n```", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting property name enclosed in double quotes: line 1 column 3 (char 2)"}, {"input": "```json\n[{\"kind\":\"click\",\"x\":1e400,\"y\":1}]\n``` trailing", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": "```json\nprose before [{\"kind\":\"click\",\"ref\":\"e5\"}] after\n```", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "```\n[]\n```", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is empty; give at least one action"}, {"input": "```json\n```", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions must be a JSON list of action objects, e.g. [{\"kind\": \"click\", \"ref\": \"e5\"}]"}, {"input": "``````", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions must be a JSON list of action objects, e.g. [{\"kind\": \"click\", \"ref\": \"e5\"}]"}, {"input": "[{\"kind\":\"click\",\"ref\":\"e5\"},]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Illegal trailing comma before end of array: line 1 column 29 (char 28)"}, {"input": "[{\"kind\":\"type\",\"ref\":\"e1\",\"text\":\"\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00\"}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "type", "ref": "e1", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": "\ud83d\ude00\ud83d\ude00\ud83d\ude00\ud83d\ude00", "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "type e1"}]}, {"input": "[{\"kind\":\"press\",\"key\":\"\\u4f60\\u597d\"}]", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "press", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": "\u4f60\u597d", "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "press \u4f60\u597d"}]}, {"input": "{\"actions\":[{\"kind\":\"click\",\"ref\":\"e5\"}]}", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": " [ {broken", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting property name enclosed in double quotes: line 1 column 4 (char 3)"}, {"input": " [1 NaN]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 4 (char 3)"}, {"input": " [{\"kind\":\"click\",\"ref\":\"e5\"}] tail", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "n [ {broken", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting property name enclosed in double quotes: line 1 column 6 (char 5)"}, {"input": "n [1 NaN]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 6 (char 5)"}, {"input": "n [{\"kind\":\"click\",\"ref\":\"e5\"}] tail", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "\n [ {broken", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting property name enclosed in double quotes: line 1 column 4 (char 3)"}, {"input": "\n [1 NaN]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 4 (char 3)"}, {"input": "\n [{\"kind\":\"click\",\"ref\":\"e5\"}] tail", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "\ud83d\ude00 [ {broken", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting property name enclosed in double quotes: line 1 column 6 (char 5)"}, {"input": "\ud83d\ude00 [1 NaN]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 1 column 6 (char 5)"}, {"input": "\ud83d\ude00 [{\"kind\":\"click\",\"ref\":\"e5\"}] tail", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "\ud83d\ude00\n [ {broken", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting property name enclosed in double quotes: line 2 column 5 (char 6)"}, {"input": "\ud83d\ude00\n [1 NaN]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 2 column 5 (char 6)"}, {"input": "\ud83d\ude00\n [{\"kind\":\"click\",\"ref\":\"e5\"}] tail", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": "\u4e2d\u6587\n\n [ {broken", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting property name enclosed in double quotes: line 3 column 5 (char 8)"}, {"input": "\u4e2d\u6587\n\n [1 NaN]", "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is not valid JSON: Expecting ',' delimiter: line 3 column 5 (char 8)"}, {"input": "\u4e2d\u6587\n\n [{\"kind\":\"click\",\"ref\":\"e5\"}] tail", "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": [{"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "at most 20 actions per call, got 21; split the batch"}, {"input": [{"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 1, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 2, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 3, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 4, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 5, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 6, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 7, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 8, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 9, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 10, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 11, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 12, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 13, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 14, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 15, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 16, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 17, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 18, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}, {"fields": {"index": 19, "kind": "click", "ref": "e5", "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click e5"}]}, {"input": [], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions is empty; give at least one action"}, {"input": [{"kind": "click", "ref": "e5"}, {"kind": "click", "ref": "e5"}, {"kind": "hover"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[2] (hover): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "click", "x": 0}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "click", "x": 0, "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 0.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (0, 1)"}]}, {"input": [{"kind": "click", "x": 1, "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 1.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (1, 1)"}]}, {"input": [{"kind": "click", "x": "0"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "click", "x": "0", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 0.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (0, 1)"}]}, {"input": [{"kind": "click", "x": "0.0"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "click", "x": "0.0", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 0.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (0, 1)"}]}, {"input": [{"kind": "click", "x": " 2 "}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'y' is required"}, {"input": [{"kind": "click", "x": " 2 ", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 2.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (2, 1)"}]}, {"input": [{"kind": "click", "x": true}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": [{"kind": "click", "x": false}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be a number"}, {"input": [{"kind": "click", "x": null}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "hover", "x": 0}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "hover", "x": 0, "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "hover", "ref": null, "x": 0.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "hover at (0, 1)"}]}, {"input": [{"kind": "hover", "x": 1, "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "hover", "ref": null, "x": 1.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "hover at (1, 1)"}]}, {"input": [{"kind": "hover", "x": "0"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "hover", "x": "0", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "hover", "ref": null, "x": 0.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "hover at (0, 1)"}]}, {"input": [{"kind": "hover", "x": "0.0"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "hover", "x": "0.0", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "hover", "ref": null, "x": 0.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "hover at (0, 1)"}]}, {"input": [{"kind": "hover", "x": " 2 "}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'y' is required"}, {"input": [{"kind": "hover", "x": " 2 ", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "hover", "ref": null, "x": 2.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "hover at (2, 1)"}]}, {"input": [{"kind": "hover", "x": true}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'x' must be a number"}, {"input": [{"kind": "hover", "x": true, "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'x' must be a number"}, {"input": [{"kind": "hover", "x": false}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'x' must be a number"}, {"input": [{"kind": "hover", "x": false, "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'x' must be a number"}, {"input": [{"kind": "hover", "x": null}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "hover", "x": null, "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (hover): field 'x' is required"}, {"input": [{"kind": "drag", "to": "e9", "ref": 0}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got 0"}, {"input": [{"kind": "drag", "to": "e9", "ref": 0, "x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got 0"}, {"input": [{"kind": "drag", "to": "e9", "ref": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got 1"}, {"input": [{"kind": "drag", "to": "e9", "ref": 1, "x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got 1"}, {"input": [{"kind": "drag", "to": "e9", "ref": "0"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got '0'"}, {"input": [{"kind": "drag", "to": "e9", "ref": "0", "x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got '0'"}, {"input": [{"kind": "drag", "to": "e9", "ref": "0.0"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got '0.0'"}, {"input": [{"kind": "drag", "to": "e9", "ref": "0.0", "x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got '0.0'"}, {"input": [{"kind": "drag", "to": "e9", "ref": " 2 "}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got ' 2 '"}, {"input": [{"kind": "drag", "to": "e9", "ref": " 2 ", "x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got ' 2 '"}, {"input": [{"kind": "drag", "to": "e9", "ref": true}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got True"}, {"input": [{"kind": "drag", "to": "e9", "ref": true, "x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got True"}, {"input": [{"kind": "drag", "to": "e9", "ref": false}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got False"}, {"input": [{"kind": "drag", "to": "e9", "ref": false, "x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' must be a ref from a snapshot, like 'e12', got False"}, {"input": [{"kind": "drag", "to": "e9", "ref": null}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'ref' is required (or 'x' and 'y' in CSS pixels)"}, {"input": [{"kind": "drag", "to": "e9", "ref": null, "x": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (drag): field 'y' is required"}, {"input": [{"kind": "scroll", "dx": 0, "dy": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 1.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (0, 1)"}]}, {"input": [{"kind": "scroll", "dx": 1, "dy": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 1.0, "dy": 1.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (1, 1)"}]}, {"input": [{"kind": "wait", "seconds": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": 1.0, "accept": true}, "label": "wait 1 s"}]}, {"input": [{"kind": "click", "x": 10, "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 10.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (10, 1)"}]}, {"input": [{"kind": "scroll", "dx": 10, "dy": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 10.0, "dy": 1.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (10, 1)"}]}, {"input": [{"kind": "click", "x": 100000, "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 100000.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (100000, 1)"}]}, {"input": [{"kind": "scroll", "dx": 100000, "dy": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 100000.0, "dy": 1.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (100000, 1)"}]}, {"input": [{"kind": "wait", "seconds": 100000}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): field 'seconds' must be between 0 and 10"}, {"input": [{"kind": "click", "x": 100001, "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": [{"kind": "scroll", "dx": 100001, "dy": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (scroll): field 'dx' must be between -100000 and 100000"}, {"input": [{"kind": "wait", "seconds": 100001}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): field 'seconds' must be between 0 and 10"}, {"input": [{"kind": "click", "x": -1, "y": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (click): field 'x' must be between 0 and 100000"}, {"input": [{"kind": "scroll", "dx": -1, "dy": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": -1.0, "dy": 1.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (-1, 1)"}]}, {"input": [{"kind": "wait", "seconds": -1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): field 'seconds' must be between 0 and 10"}, {"input": [{"kind": "scroll", "dx": true, "dy": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (scroll): field 'dx' must be a number"}, {"input": [{"kind": "wait", "seconds": true}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): field 'seconds' must be a number"}, {"input": [{"kind": "scroll", "dx": false, "dy": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (scroll): field 'dx' must be a number"}, {"input": [{"kind": "wait", "seconds": false}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): field 'seconds' must be a number"}, {"input": [{"kind": "scroll", "dx": null, "dy": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (scroll): field 'dx' is required"}, {"input": [{"kind": "wait", "seconds": null}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them"}, {"input": [{"kind": "click", "x": "3", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 3.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (3, 1)"}]}, {"input": [{"kind": "scroll", "dx": "3", "dy": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 3.0, "dy": 1.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (3, 1)"}]}, {"input": [{"kind": "wait", "seconds": "3"}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "wait", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": 3.0, "accept": true}, "label": "wait 3 s"}]}, {"input": [{"kind": "scroll", "dx": "1e400", "dy": 1}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (scroll): field 'dx' must be between -100000 and 100000"}, {"input": [{"kind": "wait", "seconds": "1e400"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): field 'seconds' must be between 0 and 10"}, {"input": [{"kind": "click", "x": "\uff11\uff12", "y": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "click", "ref": null, "x": 12.0, "y": 1.0, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 0.0, "dy": 0.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "click at (12, 1)"}]}, {"input": [{"kind": "scroll", "dx": "\uff11\uff12", "dy": 1}], "files": [], "secrets": null, "ok": true, "actions": [{"fields": {"index": 0, "kind": "scroll", "ref": null, "x": null, "y": null, "button": "left", "double": false, "modifiers": [], "text": null, "secret": null, "submit": false, "slowly": false, "values": [], "checked": true, "key": null, "dx": 12.0, "dy": 1.0, "to": null, "to_x": null, "to_y": null, "files": [], "text_gone": null, "seconds": null, "accept": true}, "label": "scroll by (12, 1)"}]}, {"input": [{"kind": "wait", "seconds": "\uff11\uff12"}], "files": [], "secrets": null, "ok": false, "errorName": "ActionSpecError", "message": "actions[0] (wait): field 'seconds' must be between 0 and 10"}] as OracleSample[]

const CLICK = { kind: 'click', ref: 'e5' }

const expectSpecError = (action: () => unknown, pattern: string): Error => {
  let caught: unknown
  try {
    action()
  } catch (error) {
    caught = error
  }
  expect(caught, pattern).toBeInstanceOf(ActionSpecErrorClass)
  expect(caught).toBeInstanceOf(InvalidRequestError)
  const error = caught as Error
  expect(error.message).toMatch(new RegExp(pattern))
  return error
}

class FakePage {
  calls: Array<[string, unknown[]]> = []
  overrides: Record<string, (...args: never[]) => Promise<unknown>> = {}

  constructor() {
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver) as unknown
        if (typeof prop !== 'string') return undefined
        return (...args: never[]) => {
          const override = target.overrides[prop]
          if (override) return override(...args)
          target.calls.push([prop, args])
          return Promise.resolve(prop === 'select' ? ['x'] : undefined)
        }
      }
    })
  }
}

class FakeContext implements ActionContext {
  page = new FakePage() as unknown as PageDriver
  timeout = 1.0
  files: string[]
  events: unknown[][] = []
  pending = false
  badRefs = new Set<string>()
  raiseOn: Record<string, unknown> = {}
  pauseError: unknown = null
  timeouts: number[] = []
  blockedAfter = new Map<number, string>()
  done = 0

  constructor(files: readonly string[] = []) {
    this.files = [...files]
  }

  requireNoDialog(): void {
    if (this.pending) throw new DialogPendingError('a dialog is waiting')
  }

  typeSecret = async (name: string, ref: string, _signal?: AbortSignal): Promise<void> => {
    this.events.push(['type_secret', name, ref])
  }

  checkRef = async (ref: string, _signal?: AbortSignal): Promise<void> => {
    this.events.push(['check', ref])
    if (this.badRefs.has(ref)) throw new ActionFailedError(`ref ${ref} is stale`)
  }

  call = async <T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeout: number,
    signal?: AbortSignal
  ): Promise<T> => {
    this.timeouts.push(timeout)
    const result = await operation(signal ?? new AbortController().signal)
    const page = this.page as unknown as FakePage
    const last = page.calls[page.calls.length - 1]
    const name = last?.[0]
    if (name !== undefined && name in this.raiseOn) throw this.raiseOn[name]
    return result
  }

  settle = async (_signal?: AbortSignal): Promise<void> => {
    this.events.push(['settle'])
  }

  answerDialog = async (
    accept: boolean,
    text: string | null,
    _signal?: AbortSignal
  ): Promise<string> => {
    this.events.push(['answer', accept, text])
    return 'answered'
  }

  actionDone(): void {
    this.done += 1
    this.events.push(['done'])
  }

  blockedLanding(): string | null {
    return this.blockedAfter.get(this.done) ?? null
  }

  pause = async (seconds: number, _signal?: AbortSignal): Promise<void> => {
    this.events.push(['pause', seconds])
    if (this.pauseError !== null) throw this.pauseError
  }
}

class TestRuntime implements BatchRuntime {
  time = 0
  timers: Array<{ at: number; fire: () => void }> = []

  now = (): number => this.time

  advance(delta: number): void {
    this.time += delta
    const due = this.timers.filter((timer) => timer.at <= this.time)
    this.timers = this.timers.filter((timer) => timer.at > this.time)
    for (const timer of due) timer.fire()
  }

  waitFor<T>(
    promise: Promise<T>,
    seconds: number,
    signal?: AbortSignal
  ): Promise<BatchWaitResult<T>> {
    return new Promise<BatchWaitResult<T>>((resolve) => {
      let settled = false
      const timerBox: { current?: { at: number; fire: () => void } } = {}
      const finish = (result: BatchWaitResult<T>): void => {
        if (settled) return
        settled = true
        if (timerBox.current)
          this.timers = this.timers.filter((entry) => entry !== timerBox.current)
        timerBox.current = undefined
        signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const onAbort = (): void => {
        void promise.catch(() => undefined)
        finish({ status: 'aborted' })
      }
      if (signal?.aborted) {
        finish({ status: 'aborted' })
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => finish({ status: 'value', value }),
        (error) => finish({ status: 'error', error })
      )
      const timer = {
        at: this.time + seconds,
        fire: () => {
          void promise.catch(() => undefined)
          finish({ status: 'timeout' })
        }
      }
      timerBox.current = timer
      this.timers.push(timer)
    })
  }
}

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const run = async (
  items: unknown,
  context?: FakeContext,
  files: readonly string[] = [],
  options: RunBatchOptions = {}
): Promise<[BatchReport, FakeContext]> => {
  const ctx = context ?? new FakeContext(files)
  const runtime = options.runtime ?? new TestRuntime()
  const report = await runBatch(parseActions(items, { files }), ctx, { ...options, runtime })
  return [report, ctx]
}

const pageCalls = (ctx: FakeContext): Array<[string, unknown[]]> =>
  (ctx.page as unknown as FakePage).calls

/** Pop the trailing MagicPot DriverCallOptions and check it carries an AbortSignal. */
const stripTrailingSignal = (call: [string, unknown[]]): [string, unknown[]] => {
  const args = [...call[1]]
  const options = args.pop() as { signal?: unknown } | undefined
  expect(options?.signal).toBeInstanceOf(AbortSignal)
  return [call[0], args]
}

describe('TestParseShapes', () => {
  it('test_list_of_mappings', () => {
    const [action] = parseActions([CLICK])
    expect(action).toEqual(new Action({ index: 0, kind: 'click', ref: 'e5' }))
  })

  it('test_json_string', () => {
    expect(parseActions(JSON.stringify([CLICK]))[0].ref).toBe('e5')
  })

  it('test_single_mapping_and_actions_wrapper', () => {
    expect(parseActions(CLICK)[0].kind).toBe('click')
    expect(parseActions({ actions: [CLICK, CLICK] })[1].index).toBe(1)
    expect(parseActions('{"actions": [{"kind": "press", "key": "Enter"}]}')[0].key).toBe('Enter')
  })

  it('test_call_body_with_prose_and_fences', () => {
    let body = 'Clicking now:\n```json\n[{"kind": "click", "ref": "f1e3"}]\n```\n'
    expect(parseActions(body)[0].ref).toBe('f1e3')
    body = 'actions = [{"kind": "hover", "ref": "e2"}] then done'
    expect(parseActions(body)[0].kind).toBe('hover')
  })

  it('test_action_alias_for_kind', () => {
    expect(parseActions([{ action: 'hover', ref: 'e1' }])[0].kind).toBe('hover')
  })

  it('test_shape_errors', () => {
    const cases: Array<[unknown, string]> = [
      ['no json here', 'must be a JSON list'],
      ['[{broken', 'not valid JSON'],
      [[], 'is empty'],
      [42, 'must be a list'],
      [Array.from({ length: MAX_ACTIONS + 1 }, () => CLICK), `at most ${MAX_ACTIONS} actions`],
      [['click'], 'actions\\[0\\]: each action must be an object']
    ]
    for (const [value, message] of cases) {
      expectSpecError(() => parseActions(value), message)
    }
  })
})

describe('TestValidation', () => {
  it('test_errors_name_index_and_field', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ref: 'e1' }, "actions\\[0\\]: missing 'kind'"],
      [{ kind: 'tap' }, "unknown kind 'tap'; one of click, type"],
      [
        { kind: 'click', ref: 'e1', value: 1 },
        "actions\\[0\\] \\(click\\): unknown field 'value'; allowed:"
      ],
      [{ kind: 'click' }, "field 'ref' is required \\(or 'x' and 'y'"],
      [{ kind: 'click', ref: 'button' }, 'must be a ref from a snapshot'],
      [{ kind: 'click', x: 1 }, "field 'y' is required"],
      [{ kind: 'click', x: -5, y: 1 }, 'between 0 and 100000'],
      [{ kind: 'click', x: 'a', y: 1 }, 'must be a number'],
      [{ kind: 'click', x: true, y: 1 }, 'must be a number'],
      [{ kind: 'click', ref: 'e1', button: 'side' }, 'one of left'],
      [{ kind: 'click', ref: 'e1', double: 'yes' }, 'true or false'],
      [{ kind: 'click', ref: 'e1', modifiers: ['Hyper'] }, 'modifiers'],
      [{ kind: 'type', ref: 'e1', text: 5 }, 'must be a string'],
      [{ kind: 'type', ref: 'e1', text: 5 }, 'must be a string'],
      [{ kind: 'type', ref: 'e1', text: 'x'.repeat(10001) }, 'longer than'],
      [{ kind: 'select', ref: 'e1' }, 'non-empty list of option labels'],
      [{ kind: 'select', ref: 'e1', values: [1] }, 'option labels'],
      [{ kind: 'press' }, "field 'key' is required"],
      [{ kind: 'press', key: '' }, "field 'key' is required"],
      [{ kind: 'click', ref: 'e1', key: 'a' }, 'does not apply to click'],
      [{ kind: 'drag', ref: 'e1' }, "field 'to' is required \\(or 'to_x'"],
      [{ kind: 'drag', to: 'e1' }, "field 'ref' is required \\(or 'x' and 'y'"],
      [{ kind: 'drag', ref: 'e1', to_x: 1 }, "field 'to_y' is required"],
      [{ kind: 'hover' }, "field 'ref' is required \\(or 'x' and 'y'"],
      [{ kind: 'hover', x: 1 }, "field 'y' is required"],
      [{ kind: 'upload', ref: 'e1' }, "indexes into the call's 'files'"],
      [{ kind: 'upload', ref: 'e1', files: ['a'] }, 'integer indexes'],
      [{ kind: 'upload', ref: 'e1', files: [2] }, 'out of range'],
      [{ kind: 'wait' }, "'text', 'text_gone' or 'seconds' above 0; set one"],
      [{ kind: 'wait', seconds: -1 }, 'between 0 and 10'],
      [{ kind: 'wait', seconds: WAIT_MAX_S + 1 }, 'between 0 and 10'],
      [{ kind: 'dialog', accept: 'maybe' }, 'true or false']
    ]
    for (const [item, message] of cases) {
      expectSpecError(() => parseActions([item], { files: ['/a'] }), message)
    }
  })

  it('test_error_names_the_failing_index', () => {
    expectSpecError(
      () => parseActions([CLICK, CLICK, { kind: 'hover' }]),
      'actions\\[2\\] \\(hover\\)'
    )
  })

  it('test_secret_names_are_checked_when_known', () => {
    expectSpecError(
      () => parseActions([{ kind: 'type', ref: 'e1', secret: 'pw' }], { secrets: ['bank'] }),
      "unknown secret 'pw'; known secrets: bank"
    )
    expectSpecError(
      () => parseActions([{ kind: 'type', ref: 'e1', secret: 'pw' }], { secrets: [] }),
      'none are configured'
    )
    const parsed = parseActions([{ kind: 'type', ref: 'e1', secret: 'pw' }])
    expect(parsed[0].secret).toBe('pw')
    expect(parsed[0].text).toBeNull()
  })

  it('test_a_secret_typed_slowly_is_refused_and_says_to_omit_slowly', () => {
    for (const slowly of [true, 'true', 'True'] as const) {
      let caught: unknown
      try {
        parseActions([{ kind: 'type', ref: 'e1', secret: 'pw', slowly }], { secrets: ['pw'] })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ActionSpecErrorClass)
      const message = (caught as Error).message
      expect(message.startsWith('actions[0] (type): ')).toBe(true)
      expect(message).toContain('a secret cannot be typed slowly')
      expect(message).toContain('set slowly to false or remove it')
    }
  })

  it('test_a_secret_with_neutral_slowly_and_slow_plain_text_still_parse', () => {
    const [secret, plain] = parseActions(
      [
        { kind: 'type', ref: 'e1', secret: 'pw', slowly: false },
        { kind: 'type', ref: 'e2', text: 'abc', slowly: true }
      ],
      { secrets: ['pw'] }
    )
    expect([secret.secret, secret.slowly]).toEqual(['pw', false])
    expect([plain.text, plain.slowly]).toEqual(['abc', true])
  })

  it('test_values_are_normalised', () => {
    const parsed = parseActions(
      [
        { kind: 'click', x: '10.5', y: 3, modifiers: 'Shift' },
        { kind: 'type', ref: ' e2 ', text: '', submit: 'true' },
        { kind: 'select', ref: 'e3', values: 'Red' },
        { kind: 'scroll' },
        { kind: 'upload', ref: 'e4', files: 0 },
        { kind: 'check', ref: 'e5' },
        { kind: 'dialog' }
      ],
      { files: ['/a'] }
    )
    expect([parsed[0].x, parsed[0].modifiers]).toEqual([10.5, ['Shift']])
    expect([parsed[1].ref, parsed[1].text, parsed[1].submit]).toEqual(['e2', '', true])
    expect(parsed[2].values).toEqual(['Red'])
    expect([parsed[3].dx, parsed[3].dy]).toEqual([0, 600])
    expect(parsed[4].files).toEqual([0])
    expect(parsed[5].checked).toBe(true)
    expect(parsed[6].accept).toBe(true)
  })

  it('test_labels_never_show_typed_text', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ kind: 'click', ref: 'e1' }, 'click e1'],
      [{ kind: 'click', x: 3, y: 4.5 }, 'click at (3, 4.5)'],
      [{ kind: 'type', ref: 'e1', text: 'secret words' }, 'type e1'],
      [{ kind: 'press', key: 'Enter' }, 'press Enter'],
      [{ kind: 'press', key: 'a', ref: 'e2' }, 'press a on e2'],
      [{ kind: 'drag', ref: 'e1', to: 'e2' }, 'drag e1 to e2'],
      [{ kind: 'wait', seconds: 2 }, 'wait 2 s'],
      [{ kind: 'wait', text: 'x' }, 'wait for text'],
      [{ kind: 'wait', text_gone: 'x' }, 'wait for text gone'],
      [{ kind: 'dialog', accept: false }, 'dialog dismiss'],
      [{ kind: 'scroll', dy: -100 }, 'scroll by (0, -100)'],
      [{ kind: 'scroll', ref: 'e3' }, 'scroll e3'],
      [{ kind: 'hover', ref: 'e3' }, 'hover e3'],
      [{ kind: 'hover', x: 5, y: 6 }, 'hover at (5, 6)'],
      [{ kind: 'drag', x: 1, y: 2, to: 'e4' }, 'drag (1, 2) to e4'],
      [{ kind: 'drag', ref: 'e1', to_x: 3, to_y: 4 }, 'drag e1 to (3, 4)']
    ]
    for (const [item, label] of cases) {
      expect(parseActions([item])[0].label).toBe(label)
    }
  })
})

describe('TestRunBatch', () => {
  it('test_runs_in_order_and_settles_after_each', async () => {
    const [report, ctx] = await run([CLICK, { kind: 'hover', ref: 'e6' }])
    expect(report.outcomes.map((outcome) => outcome.status)).toEqual([DONE, DONE])
    expect(report.ok).toBe(true)
    expect(ctx.events).toEqual([
      ['check', 'e5'],
      ['done'],
      ['settle'],
      ['check', 'e6'],
      ['done'],
      ['settle']
    ])
  })

  it('test_stops_at_first_failure_and_skips_the_rest', async () => {
    const ctx = new FakeContext()
    ctx.badRefs.add('e6')
    const [report] = await run(
      [CLICK, { kind: 'hover', ref: 'e6' }, { kind: 'press', key: 'a' }],
      ctx
    )
    expect(report.outcomes.map((outcome) => outcome.status)).toEqual([DONE, FAILED, SKIPPED])
    expect(report.outcomes[1].reason).toBe('ref e6 is stale')
    expect(report.stopped?.action.index).toBe(1)
    expect(report.ok).toBe(false)
    expect(pageCalls(ctx).map((call) => call[0])).toEqual(['click'])
  })

  it('test_dialog_opened_marks_pending_and_stops', async () => {
    const ctx = new FakeContext()
    ctx.raiseOn.click = new DialogOpenedError(null, 'a confirm opened')
    const [report] = await run([CLICK, CLICK], ctx)
    expect(report.outcomes.map((outcome) => outcome.status)).toEqual([PENDING, SKIPPED])
    expect(report.outcomes[0].reason).toBe('a confirm opened')
    expect(report.outcomes[0].detail).toBe('')
  })

  it('test_pending_dialog_blocks_other_kinds_but_not_dialog', async () => {
    const ctx = new FakeContext()
    ctx.pending = true
    const [report] = await run([{ kind: 'dialog', text: 'hi' }, CLICK], ctx)
    expect(report.outcomes[0].status).toBe(DONE)
    expect(ctx.events[0]).toEqual(['answer', true, 'hi'])
    expect(report.outcomes[1].status).toBe(FAILED)
    expect(report.outcomes[1].reason).toContain('a dialog is waiting')
  })

  it('test_browser_or_tab_loss', async () => {
    const cases: Array<[Error, boolean, string]> = [
      [new DriverDisconnectedError('x'), true, 'the browser closed unexpectedly'],
      [new PageClosedError('x'), false, 'the tab was closed']
    ]
    for (const [error, lost, reason] of cases) {
      const ctx = new FakeContext()
      ctx.raiseOn.click = error
      const [report] = await run([CLICK, CLICK], ctx)
      expect(report.lost).toBe(lost)
      expect(report.outcomes[0].reason).toBe(reason)
      expect(report.outcomes[1].status).toBe(SKIPPED)
    }
  })

  it('test_reasons_hide_typed_text', async () => {
    const ctx = new FakeContext()
    ctx.raiseOn.fill = new DriverError("cannot fill 'my private note'")
    const [report] = await run([{ kind: 'type', ref: 'e1', text: 'my private note' }], ctx)
    expect(report.outcomes[0].reason).toBe("cannot fill '[typed text]'")
  })

  it('test_wait_seconds_pauses_and_skips_settle', async () => {
    const [report, ctx] = await run([{ kind: 'wait', seconds: 0.01 }])
    expect(report.ok).toBe(true)
    expect(ctx.events).not.toContainEqual(['settle'])
    expect(ctx.events).toContainEqual(['pause', 0.01])
  })

  it('test_dialog_during_a_pause_is_pending', async () => {
    const ctx = new FakeContext()
    ctx.pauseError = new DialogOpenedError(null, 'a confirm dialog opened')
    const [report] = await run([{ kind: 'wait', seconds: 5 }, CLICK], ctx)
    expect(report.outcomes.map((outcome) => outcome.status)).toEqual([PENDING, SKIPPED])
  })

  it('test_page_detail_is_kept_apart_from_the_reason', async () => {
    const ctx = new FakeContext()
    ctx.raiseOn.fill = new DriverError('the call failed', {
      detail: "page says 'my private note'"
    })
    const [report] = await run([{ kind: 'type', ref: 'e1', text: 'my private note' }], ctx)
    const outcome = report.outcomes[0]
    expect(outcome.reason).toBe('the call failed')
    expect(outcome.detail).toBe("page says '[typed text]'")
    expect(formatDetails(report)).toBe("Action 1: page says '[typed text]'")
    expect(formatReport(report)).not.toContain('page says')
  })

  it('test_typing_slowly_gives_the_driver_the_longer_timeout', async () => {
    const [report, ctx] = await run([{ kind: 'type', ref: 'e1', text: 'abcd', slowly: true }])
    expect(report.ok).toBe(true)
    const typed = pageCalls(ctx)
      .filter((call) => call[0] === 'typeText')
      .map(stripTrailingSignal)
    expect(typed).toEqual([['typeText', ['e1', 'abcd', 1.2]]])
    expect(ctx.timeouts[ctx.timeouts.length - 1]).toBeCloseTo(1.2)
  })

  it('test_hover_and_drag_by_coordinates', async () => {
    const [report, ctx] = await run([
      { kind: 'hover', x: 10, y: 20 },
      { kind: 'drag', x: 1, y: 2, to_x: 3, to_y: 4 },
      { kind: 'drag', ref: 'e1', to_x: 5, to_y: 6 },
      { kind: 'drag', ref: 'e1', to: 'e2' }
    ])
    expect(report.ok).toBe(true)
    expect(pageCalls(ctx).map(stripTrailingSignal)).toEqual([
      ['hoverAt', [10, 20, 1]],
      ['dragBetween', [[1, 2], [3, 4], 1]],
      ['dragBetween', ['e1', [5, 6], 1]],
      ['drag', ['e1', 'e2', 1]]
    ])
    expect(ctx.events).toContainEqual(['check', 'e1'])
    expect(ctx.events).toContainEqual(['check', 'e2'])
  })

  it('test_a_secret_is_checked_and_typed_in_one_context_step', async () => {
    const [report, ctx] = await run([{ kind: 'type', ref: 'e1', secret: 'pw' }])
    expect(pageCalls(ctx)).toEqual([])
    expect(ctx.events.slice(0, 2)).toEqual([
      ['check', 'e1'],
      ['type_secret', 'pw', 'e1']
    ])
    expect(report.outcomes[0].reason).toBe('typed secret pw')
  })

  it('test_submit_after_a_secret_presses_enter_on_the_ref', async () => {
    const [report, ctx] = await run([{ kind: 'type', ref: 'e1', secret: 'pw', submit: true }])
    expect(pageCalls(ctx).map(stripTrailingSignal)).toEqual([['press', ['e1', 'Enter', 1]]])
    expect(report.outcomes[0].reason).toBe('typed secret pw and pressed Enter')
  })

  it('test_a_refused_secret_types_nothing', async () => {
    const ctx = new FakeContext()
    ctx.typeSecret = async (name, ref) => {
      throw new ActionFailedError(`refused: secret ${name} may not go to ${ref}`)
    }
    const report = await runBatch(parseActions([{ kind: 'type', ref: 'e1', secret: 'pw' }]), ctx, {
      runtime: new TestRuntime()
    })
    expect(pageCalls(ctx)).toEqual([])
    expect(report.outcomes[0].status).toBe('failed')
    expect(report.outcomes[0].reason).toBe('refused: secret pw may not go to e1')
  })

  it('test_cancellation_propagates', async () => {
    const ctx = new FakeContext()
    const started = deferred<void>()
    const page = ctx.page as unknown as FakePage
    page.overrides.click = async (...args: never[]) => {
      started.resolve()
      const options = args[1] as { signal?: AbortSignal } | undefined
      await new Promise<void>((_, reject) => {
        options?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true }
        )
      })
    }
    const controller = new AbortController()
    const promise = runBatch(parseActions([CLICK]), ctx, {
      runtime: new TestRuntime(),
      signal: controller.signal
    })
    await started.promise
    controller.abort()
    let caught: unknown
    try {
      await promise
    } catch (error) {
      caught = error
    }
    expect((caught as Error).name).toBe('AbortError')
  })

  it('test_a_blocked_landing_fails_that_action_and_stops', async () => {
    const ctx = new FakeContext()
    ctx.blockedAfter.set(2, 'it led to c.test, which the policy blocked')
    const [report] = await run([CLICK, { kind: 'wait', seconds: 0.01 }, CLICK], ctx)
    expect(report.outcomes.map((outcome) => outcome.status)).toEqual([DONE, FAILED, SKIPPED])
    expect(report.outcomes[1].reason).toBe('it led to c.test, which the policy blocked')
    expect(report.stopped?.action.index).toBe(1)
    expect(pageCalls(ctx).map((call) => call[0])).toEqual(['click'])
  })

  it('test_the_batch_deadline_fails_the_running_action', async () => {
    const limit = 0.5
    const ctx = new FakeContext()
    const runtime = new TestRuntime()
    const started = deferred<void>()
    const startedArgs: unknown[][] = []
    const page = ctx.page as unknown as FakePage
    page.overrides.hover = async (...args: never[]) => {
      startedArgs.push(args)
      started.resolve()
      const options = args[2] as { signal?: AbortSignal } | undefined
      await new Promise<void>((_, reject) => {
        options?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true }
        )
      })
    }
    const promise = run([CLICK, { kind: 'hover', ref: 'e6' }, CLICK], ctx, [], {
      deadlineS: limit,
      runtime
    })
    await started.promise
    runtime.advance(limit)
    const [report] = await promise
    expect(report.outcomes.map((outcome) => outcome.status)).toEqual([DONE, FAILED, SKIPPED])
    expect(report.outcomes[1].reason).toBe(
      `the batch reached its ${pyFormatG(limit)} s time limit while this action ran`
    )
    expect(report.stopped?.action.index).toBe(1)
    expect(startedArgs).toHaveLength(1)
    expect(pageCalls(ctx).map((call) => call[0])).toEqual(['click'])
  })

  it('test_an_action_due_after_the_deadline_is_not_started', async () => {
    const limit = 0.5
    const ctx = new FakeContext()
    const runtime = new TestRuntime()
    ctx.settle = async () => {
      runtime.time += limit + 0.1
    }
    const [report] = await run([CLICK, CLICK, CLICK], ctx, [], {
      deadlineS: limit,
      runtime
    })
    expect(report.outcomes.map((outcome) => outcome.status)).toEqual([DONE, FAILED, SKIPPED])
    expect(report.outcomes[1].reason).toBe(
      `not started: the batch reached its ${pyFormatG(limit)} s time limit`
    )
    expect(pageCalls(ctx).map((call) => call[0])).toEqual(['click'])
  })

  it('test_the_default_deadline_leaves_room_for_slow_actions', () => {
    expect(batchDeadlineS(5.0)).toBe(BATCH_MIN_S)
    expect(batchDeadlineS(100.0)).toBe(BATCH_SLOW_ACTIONS * (100.0 + WAIT_MAX_S))
  })
})

describe('TestFormatReport', () => {
  it('test_lines', () => {
    const actions = parseActions([CLICK, { kind: 'type', ref: 'e2', text: 'abc' }, CLICK])
    const report = new BatchReport([
      new Outcome(actions[0], DONE),
      new Outcome(actions[1], FAILED, 'ref e2 is stale'),
      new Outcome(actions[2], SKIPPED)
    ])
    expect(formatReport(report)).toBe(
      'Actions: 1 of 3 done; stopped at 2 (failed)\n' +
        '1. click e5: done\n' +
        '2. type e2: failed — ref e2 is stale\n' +
        '3. click e5: not executed'
    )
  })

  it('test_all_done', () => {
    const report = new BatchReport([new Outcome(parseActions([CLICK])[0], DONE, '')])
    expect(formatReport(report)).toBe('Actions: 1 of 1 done\n1. click e5: done')
  })
})

// ------------------------------------------------------------------ own tests (not KT names)

const actionToOracle = (action: Action): Record<string, unknown> => ({
  index: action.index,
  kind: action.kind,
  ref: action.ref,
  x: action.x,
  y: action.y,
  button: action.button,
  double: action.double,
  modifiers: [...action.modifiers],
  text: action.text,
  secret: action.secret,
  submit: action.submit,
  slowly: action.slowly,
  values: [...action.values],
  checked: action.checked,
  key: action.key,
  dx: action.dx,
  dy: action.dy,
  to: action.to,
  to_x: action.toX,
  to_y: action.toY,
  files: [...action.files],
  text_gone: action.textGone,
  seconds: action.seconds,
  accept: action.accept
})

describe('own', () => {
  it('own: parseActions matches Python oracle on 443 samples', () => {
    expect(PARSE_ORACLE.length).toBeGreaterThanOrEqual(300)
    for (const sample of PARSE_ORACLE) {
      const label =
        typeof sample.input === 'string' ? sample.input.slice(0, 120) : JSON.stringify(sample.input)
      let parsed: Action[] | undefined
      let caught: unknown
      try {
        parsed = parseActions(sample.input, {
          files: sample.files,
          secrets: sample.secrets
        })
      } catch (error) {
        caught = error
      }
      if (sample.ok) {
        expect(caught, label).toBeUndefined()
        expect(parsed!.length, label).toBe(sample.actions!.length)
        parsed!.forEach((action, index) => {
          expect(actionToOracle(action), `${label} #${index}`).toEqual(
            sample.actions![index].fields
          )
          expect(action.label, `${label} #${index} label`).toBe(sample.actions![index].label)
        })
      } else {
        expect(caught, label).toBeDefined()
        expect((caught as Error).name, label).toBe(sample.errorName)
        expect((caught as Error).message, label).toBe(sample.message)
        if (sample.errorName === 'ActionSpecError')
          expect(caught, label).toBeInstanceOf(ActionSpecErrorClass)
      }
    }
  })

  it('own: pyFormatG and labels match Python oracle', () => {
    const cases: Array<[number, string]> = [
      [0.0, '0'],
      [-0.0, '-0'],
      [10.5, '10.5'],
      [4.5, '4.5'],
      [600.0, '600'],
      [-100.0, '-100'],
      [100000.0, '100000'],
      [1000000.0, '1e+06'],
      [0.0001, '0.0001'],
      [0.00001, '1e-05'],
      [1.2, '1.2'],
      [0.5, '0.5'],
      [1e20, '1e+20'],
      [1.23456789, '1.23457']
    ]
    for (const [value, expected] of cases) expect(pyFormatG(value)).toBe(expected)
    expect(batchDeadlineS(5.0)).toBe(60.0)
    expect(batchDeadlineS(100.0)).toBe(330.0)
    expect(isNeutral(true, 0)).toBe(false)
    expect(isNeutral(true, true)).toBe(true)
    expect(isNeutral(1, true)).toBe(false)
    expect(isNeutral(' True ', true)).toBe(true)
    expect(isNeutral('0', 0)).toBe(true)
    expect(isNeutral('0.0', 0)).toBe(true)
    expect(isNeutral([], [])).toBe(true)
    expect(isNeutral('[]', [])).toBe(true)
    expect(isNeutral('', [])).toBe(true)
  })

  it('own: Python bool/int/float distinctions and non-finite HTTP values', () => {
    expectSpecError(() => parseActions([{ kind: 'click', x: true, y: 1 }]), 'must be a number')
    expectSpecError(() => parseActions([{ kind: 'click', x: false, y: 1 }]), 'must be a number')
    expectSpecError(
      () => parseActions([{ kind: 'upload', ref: 'e1', files: true }], { files: ['/a'] }),
      "indexes into the call's 'files'"
    )
    expectSpecError(
      () => parseActions([{ kind: 'upload', ref: 'e1', files: [true] }], { files: ['/a'] }),
      'integer indexes'
    )
    expectSpecError(
      () => parseActions('[{"kind":"upload","ref":"e1","files":0.0}]', { files: ['/a'] }),
      "indexes into the call's 'files'"
    )
    expect(
      parseActions('{"kind":"upload","ref":"e1","files":0}', { files: ['/a'] })[0].files
    ).toEqual([0])
    expectSpecError(
      () => parseActions('[{"kind":"click","x":1e400,"y":1}]'),
      'between 0 and 100000'
    )
    let overflow: unknown
    try {
      parseActions('[{"kind":"click","x":' + '9'.repeat(400) + ',"y":1}]')
    } catch (error) {
      overflow = error
    }
    expect(overflow).toBeInstanceOf(Error)
    expect(overflow).not.toBeInstanceOf(ActionSpecError)
    expect((overflow as Error).name).toBe('OverflowError')
    expect((overflow as Error).message).toBe('int too large to convert to float')
    expectSpecError(
      () => parseActions('[{"kind":"click","x":' + '9'.repeat(4301) + ',"y":1}]'),
      'Exceeds the limit \\(4300 digits\\) for integer string conversion: value has 4301 digits'
    )
  })

  it('own: hideTyped counts code points and replaces without regex', () => {
    const action = new Action({
      index: 0,
      kind: 'type',
      text: '😀😀😀😀'
    } as ActionInit)
    expect(hideTyped('page said 😀😀😀😀 twice 😀😀😀😀!', action)).toBe(
      'page said [typed text] twice [typed text]!'
    )
    const short = new Action({ index: 0, kind: 'type', text: '😀😀😀' })
    expect(hideTyped('page said 😀😀😀', short)).toBe('page said 😀😀😀')
    const regexText = new Action({ index: 0, kind: 'type', text: 'a.b*c' })
    expect(hideTyped('x a.b*c y aXbXc', regexText)).toBe('x [typed text] y aXbXc')
  })

  it('own: 100000-character regex and hot paths stay linear (<1000ms)', () => {
    let started = performance.now()
    expect(searchFence('```' + '`a'.repeat(60000))).toBeNull()
    expect(performance.now() - started).toBeLessThan(1000)

    started = performance.now()
    expect(searchFence('`a'.repeat(60000))).toBeNull()
    expect(performance.now() - started).toBeLessThan(1000)

    started = performance.now()
    const fenced = searchFence('```json\n' + 'x'.repeat(120000) + '\n```')
    expect(fenced).toEqual({ body: 'x'.repeat(120000) + '\n' })
    expect(performance.now() - started).toBeLessThan(1000)

    started = performance.now()
    const hugeRef = parseActions('[{"kind":"click","ref":"e' + '１'.repeat(30000) + '"}]')
    expect(hugeRef[0].ref?.length).toBe(30001)
    expect(performance.now() - started).toBeLessThan(1000)

    started = performance.now()
    expect(() => parseActions('"' + 'f' + '1'.repeat(120000) + '"')).toThrow(ActionSpecErrorClass)
    expect(performance.now() - started).toBeLessThan(1000)

    started = performance.now()
    expect(() => parseActions('[' + '1,'.repeat(60000) + '1]')).toThrow(/at most 20 actions/)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('own: timeout and abort stop further driver calls and wait for unwind', async () => {
    type Scenario = {
      name: string
      action: Record<string, unknown>
      files?: string[]
      expectedCalls: string[]
      setup: (
        page: FakePage,
        ctx: FakeContext,
        calls: string[],
        entered: () => void,
        release: Promise<void>
      ) => void
    }
    const scenarios: Scenario[] = [
      {
        name: 'slow checkRef',
        action: CLICK,
        expectedCalls: ['checkRef'],
        setup(_page, ctx, calls, entered, release) {
          ctx.checkRef = async (_ref, _signal) => {
            calls.push('checkRef')
            entered()
            await release
          }
        }
      },
      {
        name: 'fill slow with submit',
        action: { kind: 'type', ref: 'e1', text: 'abc', submit: true },
        expectedCalls: ['fill'],
        setup(page, _ctx, calls, entered, release) {
          page.overrides.fill = async () => {
            calls.push('fill')
            entered()
            await release
          }
          page.overrides.press = async () => {
            calls.push('press')
          }
        }
      },
      {
        name: 'slowly',
        action: { kind: 'type', ref: 'e1', text: 'abcd', slowly: true },
        expectedCalls: ['fill', 'typeText'],
        setup(page, _ctx, calls, entered, release) {
          page.overrides.fill = async () => {
            calls.push('fill')
          }
          page.overrides.typeText = async () => {
            calls.push('typeText')
            entered()
            await release
          }
          page.overrides.press = async () => {
            calls.push('press')
          }
        }
      },
      {
        name: 'upload fallback',
        action: { kind: 'upload', ref: 'e1', files: 0 },
        files: ['/a'],
        expectedCalls: ['setInputFiles'],
        setup(page, _ctx, calls, entered, release) {
          page.overrides.setInputFiles = async () => {
            calls.push('setInputFiles')
            entered()
            await release
            throw new NotFileInputError('not a file input')
          }
          page.overrides.chooseFiles = async () => {
            calls.push('chooseFiles')
          }
        }
      }
    ]
    for (const mode of ['timeout', 'abort'] as const) {
      for (const scenario of scenarios) {
        const label = `${mode} ${scenario.name}`
        const ctx = new FakeContext(scenario.files ?? [])
        const page = ctx.page as unknown as FakePage
        const runtime = new TestRuntime()
        const entered = deferred<void>()
        const release = deferred<void>()
        const calls: string[] = []
        scenario.setup(page, ctx, calls, () => entered.resolve(), release.promise)
        const actions = parseActions([scenario.action], { files: scenario.files ?? [] })
        const controller = new AbortController()
        const outcomePromise = runBatch(actions, ctx, {
          runtime,
          deadlineS: 0.5,
          signal: mode === 'abort' ? controller.signal : undefined
        }).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        )
        await entered.promise
        if (mode === 'timeout') runtime.advance(0.5)
        else controller.abort()
        let settled = false
        void outcomePromise.then(() => {
          settled = true
        })
        await Promise.resolve()
        await Promise.resolve()
        expect(settled, `${label}: runBatch must wait for unwind`).toBe(false)
        release.resolve()
        const result = await outcomePromise
        expect(calls, label).toEqual(scenario.expectedCalls)
        expect(pageCalls(ctx), label).toEqual([])
        if (mode === 'timeout') {
          expect(result.ok, label).toBe(true)
          if (result.ok) {
            expect(result.value.outcomes[0].status).toBe(FAILED)
            expect(result.value.outcomes[0].reason).toBe(
              'the batch reached its 0.5 s time limit while this action ran'
            )
          }
        } else {
          expect(result.ok, label).toBe(false)
          if (!result.ok) expect((result.error as Error).name, label).toBe('AbortError')
        }
      }
    }
  })

  it('own: a driver that never unwinds is treated as disconnected after the bound', async () => {
    const ctx = new FakeContext()
    const runtime = new TestRuntime()
    const entered = deferred<void>()
    const release = deferred<void>()
    const page = ctx.page as unknown as FakePage
    page.overrides.click = async () => {
      entered.resolve()
      await release.promise
    }
    const promise = runBatch(parseActions([CLICK]), ctx, { deadlineS: 0.5, runtime })
    await entered.promise
    runtime.advance(0.5)
    let settled = false
    void promise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    await Promise.resolve()
    expect(settled).toBe(false)
    runtime.advance(ABORT_UNWIND_TIMEOUT_S)
    const report = await promise
    expect(report.lost).toBe(true)
    expect(report.outcomes[0].status).toBe(FAILED)
    expect(report.outcomes[0].reason).toBe('the browser closed unexpectedly')
    release.resolve()
    await Promise.resolve()
  })

  it('own: abort during settle of the last action propagates AbortError', async () => {
    const ctx = new FakeContext()
    const controller = new AbortController()
    const entered = deferred<void>()
    const release = deferred<void>()
    let receivedSignal: AbortSignal | undefined
    ctx.settle = async (signal?: AbortSignal) => {
      receivedSignal = signal
      entered.resolve()
      await release.promise
    }
    const promise = runBatch(parseActions([CLICK]), ctx, {
      runtime: new TestRuntime(),
      signal: controller.signal
    })
    const outcome = promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    )
    await entered.promise
    expect(receivedSignal).toBe(controller.signal)
    controller.abort()
    let settled = false
    void outcome.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    release.resolve()
    const result = await outcome
    expect(result.ok).toBe(false)
    if (!result.ok) expect((result.error as Error).name).toBe('AbortError')

    const ctx2 = new FakeContext()
    const controller2 = new AbortController()
    ctx2.settle = async () => {
      controller2.abort()
    }
    await expect(
      runBatch(parseActions([CLICK]), ctx2, {
        runtime: new TestRuntime(),
        signal: controller2.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('own: defaultBatchRuntime real short timer, long-delay chunking and Infinity', async () => {
    const realStart = Date.now()
    expect(await defaultBatchRuntime.waitFor(new Promise(() => undefined), 0.03)).toEqual({
      status: 'timeout'
    })
    const elapsed = Date.now() - realStart
    expect(elapsed).toBeGreaterThanOrEqual(20)
    expect(elapsed).toBeLessThan(1000)

    vi.useFakeTimers()
    try {
      const spy = vi.spyOn(globalThis, 'setTimeout')
      const controller = new AbortController()
      const pending = defaultBatchRuntime.waitFor(
        new Promise(() => undefined),
        3_000_000,
        controller.signal
      )
      expect(spy.mock.calls[0][1]).toBe(MAX_BATCH_TIMER_MS)
      await vi.advanceTimersByTimeAsync(MAX_BATCH_TIMER_MS)
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(spy.mock.calls[1][1]).toBe(3_000_000_000 - MAX_BATCH_TIMER_MS)
      controller.abort()
      await expect(pending).resolves.toEqual({ status: 'aborted' })
      spy.mockRestore()
    } finally {
      vi.useRealTimers()
    }

    const spy = vi.spyOn(globalThis, 'setTimeout')
    const controller = new AbortController()
    const infinite = defaultBatchRuntime.waitFor(
      new Promise(() => undefined),
      Infinity,
      controller.signal
    )
    expect(spy).not.toHaveBeenCalled()
    controller.abort()
    await expect(infinite).resolves.toEqual({ status: 'aborted' })
    spy.mockRestore()
  })

  it('own: upload index beyond ctx.files throws Python IndexError and propagates', async () => {
    const action = parseActions([{ kind: 'upload', ref: 'e1', files: 1 }], {
      files: ['/a', '/b']
    })[0]
    const ctx = new FakeContext(['/a'])
    await expect(runBatch([action], ctx, { runtime: new TestRuntime() })).rejects.toMatchObject({
      name: 'IndexError',
      message: 'list index out of range'
    })
    expect(pageCalls(ctx)).toEqual([])
  })

  it('own: click options and ordinary call timeout arguments are explicit', async () => {
    const [report, ctx] = await run([
      { kind: 'click', ref: 'e5', button: 'right', double: true, modifiers: ['Shift'] }
    ])
    expect(report.ok).toBe(true)
    expect(ctx.timeouts).toEqual([1])
    const calls = pageCalls(ctx)
    expect(calls).toHaveLength(1)
    expect(calls[0][0]).toBe('click')
    expect(calls[0][1][0]).toBe('e5')
    expect(calls[0][1][1]).toMatchObject({
      button: 'right',
      clickCount: 2,
      modifiers: ['Shift'],
      timeout: 1
    })
    expect((calls[0][1][1] as { signal?: unknown }).signal).toBeInstanceOf(AbortSignal)

    const [, fillCtx] = await run([{ kind: 'type', ref: 'e1', text: 'abc' }])
    expect(fillCtx.timeouts).toEqual([1])
    const fill = pageCalls(fillCtx)[0]
    expect(fill[0]).toBe('fill')
    expect(fill[1].slice(0, 3)).toEqual(['e1', 'abc', 1])
    expect((fill[1][3] as { signal?: unknown }).signal).toBeInstanceOf(AbortSignal)
  })

  it('own: error names and reasonFor survive bundler class renaming', () => {
    const action = parseActions([CLICK])[0]
    const descriptor = Object.getOwnPropertyDescriptor(ActionFailedError, 'name')
    try {
      Object.defineProperty(ActionFailedError, 'name', {
        value: 'ActionFailedError$1',
        configurable: true
      })
      const error = new ActionFailedError('')
      expect(error.name).toBe('ActionFailedError')
      expect(error).toBeInstanceOf(ActionFailedError)
      expect(reasonFor(error, action)).toBe('ActionFailedError')
    } finally {
      if (descriptor) Object.defineProperty(ActionFailedError, 'name', descriptor)
    }
  })

  it('own: Protocol factories fill Python defaults with required fields', () => {
    const nav = navResponse({ url: 'https://x.test' })
    expect(nav).toEqual({
      url: 'https://x.test',
      status: null,
      blocked: null,
      download: false
    })
    expect(Object.keys(nav).sort()).toEqual(['blocked', 'download', 'status', 'url'])
    const content = pageContent({ html: 'h', text: 't', htmlChars: 1, textChars: 2 })
    expect(content.passwords).toEqual([])
    expect(Object.keys(content).sort()).toEqual([
      'html',
      'htmlChars',
      'passwords',
      'text',
      'textChars'
    ])
    const view = frameView({ url: 'https://f.test' })
    expect('doc' in view).toBe(true)
    expect(view.doc).toBeNull()
    expect(probeFrames({ results: [1, 2] })).toEqual({ results: [1, 2], failed: 0 })
    expect(evaluateArgs('() => 1', { timeout: 1 })).toEqual(['() => 1', null, { timeout: 1 }])
  })
})
