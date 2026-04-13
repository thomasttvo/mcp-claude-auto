/**
 * Structured logger — writes JSON to stderr so it never pollutes the MCP stdio protocol.
 * Set LOG=1 to enable. Silent by default.
 */

const enabled = Boolean(process.env.LOG)

export type LogEvent =
  | "tool_called"
  | "allowlist_pass"
  | "classify_start"
  | "session_read"
  | "stage1_result"
  | "stage2_triggered"
  | "stage2_result"
  | "classify_done"
  | "rate_limit_retry"
  | "exec_start"
  | "exec_chunk"
  | "exec_done"
  | "exec_error"
  | "write_start"
  | "write_done"
  | "block"
  | "request_meta"
  | "shutdown"

export function log(event: LogEvent, data: Record<string, unknown> = {}): void {
  if (!enabled) return
  process.stderr.write(JSON.stringify({ ts: Date.now(), event, ...data }) + "\n")
}
