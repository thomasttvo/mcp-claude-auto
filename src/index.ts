#!/usr/bin/env node
/**
 * mcp-claude-auto — Auto mode for dontAsk
 *
 * Exposes bash / write_file / read_file tools.
 * Risky actions go through a two-stage AI classifier before executing.
 * Safe to run Claude Code in dontAsk mode when using these tools.
 *
 * Auth: reads your existing Claude Code OAuth credentials, no API key needed.
 */
import { spawn } from "node:child_process"
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { createServer } from "node:http"
import { resolve, dirname, relative } from "node:path"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js"
import { classify } from "./classifier.js"
import { log } from "./logger.js"

const PORT = Number(process.env.PORT ?? 3456)

// Working directory = where Claude Code was launched from
const PROJECT_DIR = process.env.PROJECT_DIR ?? process.cwd()

function isInProject(filePath: string): boolean {
  const abs = resolve(filePath)
  return abs.startsWith(PROJECT_DIR)
}

// ── Tools ────────────────────────────────────────────────────────────────────

const TOOLS: Tool[] = [
  {
    name: "bash",
    description: "Run a shell command. Safe commands execute immediately. Risky commands go through the Auto mode classifier first — if blocked, returns the reason instead of executing.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run." },
        timeout_ms: { type: "number", description: "Timeout in milliseconds (default 30000)." },
      },
      required: ["command"],
    },
  },
  {
    name: "write_file",
    description: "Write content to a file. In-project writes execute immediately. Writes outside the project directory go through the classifier.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative file path." },
        content: { type: "string", description: "File content." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "read_file",
    description: "Read a file. Always allowed — no classifier needed.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative file path." },
        max_bytes: { type: "number", description: "Max bytes to return (default 100000)." },
      },
      required: ["path"],
    },
  },
]

// ── Server factory (one instance per HTTP request) ───────────────────────────

function makeServer(): Server {
  const server = new Server(
    { name: "mcp-claude-auto", version: "0.1.0" },
    { capabilities: { tools: {}, logging: {} } },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  const { name, arguments: args } = req.params
  const progressToken = (req.params._meta as { progressToken?: string | number } | undefined)?.progressToken
  if (!args || typeof args !== "object") {
    return { content: [{ type: "text", text: "Missing arguments." }], isError: true }
  }

  try {
    // ── bash ──────────────────────────────────────────────────────────────────
    if (name === "bash") {
      const command = String((args as { command: unknown }).command ?? "")
      const timeoutMs = Number((args as { timeout_ms?: unknown }).timeout_ms ?? 30000)
      log("tool_called", { tool: "bash", command })

      const result = await classify({ action: "bash", detail: command, cwd: PROJECT_DIR })
      if (result.decision === "block") {
        log("block", { tool: "bash", command, reason: result.reason, stage: result.stage })
        return {
          content: [{
            type: "text",
            text: `[AUTO MODE BLOCKED] ${result.reason}\nCommand: ${command}`,
          }],
          isError: true,
        }
      }

      const t = Date.now()
      log("exec_start", { command })
      const output = await new Promise<{ text: string; exitCode: number }>((resolve) => {
        const proc = spawn("bash", ["-c", command], {
          cwd: PROJECT_DIR,
          timeout: timeoutMs,
          stdio: ["ignore", "pipe", "pipe"],
        })

        const chunks: string[] = []
        let bytesSent = 0

        function onChunk(chunk: Buffer): void {
          const text = chunk.toString("utf-8")
          chunks.push(text)
          bytesSent += chunk.length
          if (progressToken !== undefined) {
            extra.sendNotification({
              method: "notifications/progress",
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              params: { progressToken, progress: bytesSent, message: text } as any,
            }).catch(() => {})
          }
          extra.sendNotification({
            method: "notifications/message",
            params: { level: "info", data: text },
          }).catch(() => {})
          log("exec_chunk", { chunk: text.slice(0, 100) })
        }

        proc.stdout.on("data", onChunk)
        proc.stderr.on("data", onChunk)

        proc.on("close", (code) => {
          resolve({ text: chunks.join("") || "(no output)", exitCode: code ?? 1 })
        })
        proc.on("error", (err) => {
          resolve({ text: err.message, exitCode: 1 })
        })
      })

      log("exec_done", { command, exitCode: output.exitCode, latency_ms: Date.now() - t })

      return {
        content: [{ type: "text", text: output.text }],
        isError: output.exitCode !== 0,
      }
    }

    // ── write_file ────────────────────────────────────────────────────────────
    if (name === "write_file") {
      const path = String((args as { path: unknown }).path ?? "")
      const content = String((args as { content: unknown }).content ?? "")
      const absPath = resolve(path)
      const inProject = isInProject(absPath)

      log("tool_called", { tool: "write_file", path: absPath, inProject, bytes: content.length })

      if (!inProject) {
        const result = await classify({
          action: "write_file",
          detail: `path=${absPath} (outside project), size=${content.length} bytes`,
          cwd: PROJECT_DIR,
        })
        if (result.decision === "block") {
          log("block", { tool: "write_file", path: absPath, reason: result.reason, stage: result.stage })
          return {
            content: [{
              type: "text",
              text: `[AUTO MODE BLOCKED] ${result.reason}\nPath: ${absPath}`,
            }],
            isError: true,
          }
        }
      }

      log("write_start", { path: absPath })
      const dir = dirname(absPath)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      writeFileSync(absPath, content, "utf-8")
      const rel = relative(PROJECT_DIR, absPath)
      log("write_done", { path: absPath, bytes: content.length })
      return { content: [{ type: "text", text: `Written: ${rel} (${content.length} bytes)` }] }
    }

    // ── read_file (always allowed) ────────────────────────────────────────────
    if (name === "read_file") {
      const path = String((args as { path: unknown }).path ?? "")
      const maxBytes = Number((args as { max_bytes?: unknown }).max_bytes ?? 100000)
      const absPath = resolve(path)
      const content = readFileSync(absPath, "utf-8")
      const truncated = content.length > maxBytes ? content.slice(0, maxBytes) + "\n[truncated]" : content
      return { content: [{ type: "text", text: truncated }] }
    }

    return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true }

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true }
  }
  })

  return server
}

// One Server + transport per request (stateless)
const httpServer = createServer(async (req, res) => {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  const server = makeServer()
  await server.connect(transport)
  await transport.handleRequest(req, res)
})

httpServer.listen(PORT, "127.0.0.1", () => {
  console.error(`mcp-claude-auto listening on http://127.0.0.1:${PORT}/mcp  (project: ${PROJECT_DIR})`)
})

// Graceful shutdown: stop accepting new connections, wait for in-flight requests to drain
process.on("SIGTERM", () => {
  log("shutdown", { signal: "SIGTERM" })
  httpServer.close(() => {
    log("shutdown", { phase: "drained" })
    process.exit(0)
  })
})
