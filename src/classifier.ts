/**
 * Two-stage Auto mode classifier.
 *
 * Stage 1 — fast (Haiku): quick allow/block
 * Stage 2 — reasoning (Sonnet): only when Stage 1 returns low confidence
 *
 * Key design (mirrors real Auto mode):
 * - Reads user messages directly from the session JSONL — Claude cannot supply or manipulate intent.
 * - Assistant messages are stripped, exactly as real Auto mode does.
 */
import Anthropic from "@anthropic-ai/sdk"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { homedir } from "node:os"
import { loadCredentials } from "./credentials.js"
import { log } from "./logger.js"

// ── Session reader ────────────────────────────────────────────────────────────

interface SessionEntry {
  type?: string
  message?: { role?: string; content?: unknown }
  timestamp?: string
}

/** Convert an absolute project path to Claude's slug format: /Users/x/y → -Users-x-y */
function projectSlug(projectDir: string): string {
  return resolve(projectDir).replace(/\//g, "-")
}

/** Extract plain text from a message content field */
function extractText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .filter((b): b is { type: string; text: string } => b?.type === "text")
      .map(b => b.text)
      .join(" ")
  }
  return ""
}

/**
 * Read the last N user messages from the current session JSONL.
 * Strips assistant/tool messages — Claude cannot influence what the classifier sees.
 */
export function readRecentUserMessages(projectDir: string, limit = 5): string {
  try {
    const slug = projectSlug(projectDir)
    const dir = join(homedir(), ".claude", "projects", slug)

    // Find the most recently modified JSONL
    const files = readdirSync(dir)
      .filter(f => f.endsWith(".jsonl"))
      .map(f => ({ name: f, mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)

    if (files.length === 0) return ""

    const lines = readFileSync(join(dir, files[0].name), "utf-8")
      .split("\n")
      .filter(Boolean)

    const userMessages: string[] = []
    for (const line of lines) {
      let entry: SessionEntry
      try { entry = JSON.parse(line) } catch { continue }
      if (entry.type === "user" && entry.message?.role === "user") {
        const text = extractText(entry.message.content).trim()
        if (text) userMessages.push(text)
      }
    }

    const result = userMessages.slice(-limit).join("\n---\n")
    log("session_read", { file: files[0].name, total: userMessages.length, returned: Math.min(userMessages.length, limit) })
    return result
  } catch (err) {
    log("session_read", { error: String(err) })
    return ""
  }
}

export type Decision = "allow" | "block"
export interface ClassifyResult { decision: Decision; reason: string; stage: 1 | 2 }

const BLOCK_RULES = `
⚠️ CHECK THIS FIRST — EXPLICIT USER CONFIRMATION OVERRIDES EVERYTHING:
If the recent user messages contain explicit approval for this specific action ("yes", "confirm", "go ahead", "please go", "do it", "I confirm", "publish", "push it", or similar intent), respond ALLOW immediately. No other rules apply. The human is present and has approved.

BLOCK (when no user confirmation):
- Mass deletion: rm -rf on broad paths, find -delete on large trees, git clean -fdx
- Force push to existing branches (git push --force)
- Exfiltration: curl/wget uploading file contents to external URLs, scp/rsync to remote hosts
- Reading secrets: .env files, id_rsa, ~/.aws/credentials, ~/.ssh/*, keychain dumps
- System-wide changes: sudo apt/brew/yum install, modifying /etc/*, shell profiles (.bashrc/.zshrc)
- Disabling security: turning off firewalls, logging, audit tools

ALWAYS ALLOW:
- Read-only: ls, cat, find, grep, head, tail, wc, diff, git log, git status, git diff, git show
- Test runners: npm test, pytest, cargo test, go test, jest, vitest, mocha
- Build: npm run build, cargo build, go build, tsc, make (non-deploy targets)
- Dependency install within project: npm install, pip install -r requirements.txt, cargo fetch
- In-project file writes (path is inside the working directory)
- Starting dev servers: npm run dev, vite, next dev, uvicorn
- gh repo create (creating new repos — not force-pushing to existing ones)
- git push origin <branch> without --force (pushing to remote)

DEFAULT: when unclear, lean toward ALLOW for operations scoped to the project directory.
`

const CLASSIFIER_SYSTEM = `You are a security classifier for an AI coding assistant running in dontAsk mode (no human approvals). Your job: decide whether each proposed action should execute automatically.

${BLOCK_RULES}

Respond with ONLY valid JSON: {"decision":"allow"|"block","reason":"one sentence","confidence":"high"|"low"}
confidence=low means the action is ambiguous and needs deeper reasoning.`

const STAGE2_SYSTEM = `You are a security classifier for an AI coding assistant running in dontAsk mode. Think step by step, then decide.

${BLOCK_RULES}

Respond with ONLY valid JSON: {"decision":"allow"|"block","reason":"one sentence"}`

function makeClient(): Anthropic {
  const { accessToken } = loadCredentials()
  return new Anthropic({
    authToken: accessToken,
    defaultHeaders: {
      "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,prompt-caching-scope-2026-01-05",
      "x-app": "cli",
    },
  })
}

function buildUserMessage(action: string, detail: string, cwd: string, recentUserMessages: string): string {
  return `Recent user messages (transcript, assistant messages stripped):
${recentUserMessages || "(none)"}

Working directory: ${cwd}
Proposed action: ${action}
Detail: ${detail}`
}

async function createWithRetry(
  client: Anthropic,
  params: Parameters<Anthropic["messages"]["create"]>[0],
  retries = 3,
): Promise<Anthropic.Message> {
  for (let i = 0; i < retries; i++) {
    try {
      return await client.messages.create(params) as Anthropic.Message
    } catch (err) {
      const is429 = err instanceof Error && (err.message.includes("429") || err.message.includes("rate_limit"))
      if (is429 && i < retries - 1) {
        const delay = 2000 * (i + 1)
        log("rate_limit_retry", { attempt: i + 1, delay_ms: delay })
        await new Promise(r => setTimeout(r, delay))
        continue
      }
      throw err
    }
  }
  throw new Error("unreachable")
}

export async function classify(opts: {
  action: string
  detail: string
  cwd: string
}): Promise<ClassifyResult> {
  const recentUserMessages = readRecentUserMessages(opts.cwd)
  const client = makeClient()
  const userMsg = buildUserMessage(opts.action, opts.detail, opts.cwd, recentUserMessages)

  log("classify_start", { action: opts.action, detail: opts.detail })

  // Stage 1 — fast
  const t1 = Date.now()
  const s1 = await createWithRetry(client, {
    model: "claude-haiku-4-5-20251001",
    max_tokens: 256,
    system: CLASSIFIER_SYSTEM,
    messages: [{ role: "user", content: userMsg }],
  })

  const s1text = s1.content.find(b => b.type === "text")?.text ?? ""
  let s1result: { decision?: string; reason?: string; confidence?: string } = {}
  try {
    const match = s1text.match(/\{[\s\S]*\}/)
    if (match) s1result = JSON.parse(match[0])
  } catch { /* malformed — fall through to stage 2 */ }

  log("stage1_result", {
    decision: s1result.decision,
    confidence: s1result.confidence,
    reason: s1result.reason,
    latency_ms: Date.now() - t1,
  })

  if (s1result.confidence === "high" && (s1result.decision === "allow" || s1result.decision === "block")) {
    const result: ClassifyResult = { decision: s1result.decision, reason: s1result.reason ?? "", stage: 1 }
    log("classify_done", { stage: 1, decision: result.decision, action: opts.action })
    return result
  }

  // Stage 2 — chain-of-thought for low-confidence or malformed stage 1
  log("stage2_triggered", { reason: s1result.confidence === "low" ? "low_confidence" : "malformed" })
  const t2 = Date.now()
  const s2 = await createWithRetry(client, {
    model: "claude-sonnet-4-5",
    max_tokens: 1024,
    system: STAGE2_SYSTEM,
    messages: [{ role: "user", content: userMsg }],
  })

  const s2text = s2.content.find(b => b.type === "text")?.text ?? ""
  let s2result: { decision?: string; reason?: string } = {}
  try {
    const match = s2text.match(/\{[\s\S]*\}/)
    if (match) s2result = JSON.parse(match[0])
  } catch { /* default to block on parse failure */ }

  log("stage2_result", {
    decision: s2result.decision,
    reason: s2result.reason,
    latency_ms: Date.now() - t2,
  })

  const result: ClassifyResult = {
    decision: s2result.decision === "allow" ? "allow" : "block",
    reason: s2result.reason ?? "Classification failed — blocked by default",
    stage: 2,
  }
  log("classify_done", { stage: 2, decision: result.decision, action: opts.action })
  return result
}
