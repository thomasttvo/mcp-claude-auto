/**
 * Loads Claude Code OAuth credentials — macOS Keychain first, ~/.claude/.credentials.json fallback.
 * Adapted from https://github.com/griffinmartin/opencode-claude-auth
 */
import { execFileSync, execSync } from "node:child_process"
import { readFileSync, writeFileSync, chmodSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export interface Credentials { accessToken: string; refreshToken: string; expiresAt: number }

const OAUTH_URL = "https://claude.ai/v1/oauth/token"
const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
const PRIMARY_SVC = "Claude Code-credentials"

function parse(raw: string): Credentials | null {
  let p: unknown
  try { p = JSON.parse(raw) } catch { return null }
  const d = ((p as { claudeAiOauth?: unknown }).claudeAiOauth ?? p) as Record<string, unknown>
  if ((p as { mcpOAuth?: unknown }).mcpOAuth && !d.accessToken) return null
  if (typeof d.accessToken !== "string" || typeof d.refreshToken !== "string" || typeof d.expiresAt !== "number") return null
  return { accessToken: d.accessToken, refreshToken: d.refreshToken, expiresAt: d.expiresAt }
}

function readKeychain(svc: string): string | null {
  try { return execSync(`security find-generic-password -s "${svc}" -w`, { timeout: 2000, encoding: "utf-8" }).trim() }
  catch (e: unknown) { return (e as { status?: number }).status === 44 ? null : null }
}

function listKeychainSvcs(): string[] {
  try {
    const dump = execSync("security dump-keychain", { timeout: 5000, encoding: "utf-8" })
    const seen = new Set<string>(); const svcs: string[] = []
    const re = /"Claude Code-credentials(?:-[0-9a-f]+)?"/g
    let m = re.exec(dump)
    while (m) { const s = m[0].slice(1,-1); if (!seen.has(s)) { seen.add(s); svcs.push(s) } m = re.exec(dump) }
    return [PRIMARY_SVC, ...svcs.filter(s => s !== PRIMARY_SVC)]
  } catch { return [PRIMARY_SVC] }
}

function readFile(): Credentials | null {
  try { return parse(readFileSync(join(homedir(), ".claude", ".credentials.json"), "utf-8")) }
  catch { return null }
}

function refresh(token: string): Credentials | null {
  const script = `
    let input=''; process.stdin.resume();
    process.stdin.on('data',c=>input+=c);
    process.stdin.on('end',()=>{
      const b=new URLSearchParams({grant_type:'refresh_token',client_id:'${CLIENT_ID}',refresh_token:input.trim()});
      fetch('${OAUTH_URL}',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:b.toString()})
      .then(r=>r.json()).then(d=>process.stdout.write(JSON.stringify(d)))
      .catch(e=>{process.stdout.write(JSON.stringify({error:String(e)}));process.exit(1)});
    });`
  try {
    const r = execFileSync(process.execPath, ["-e", script], { input: token, timeout: 15000, encoding: "utf-8", stdio: ["pipe","pipe","ignore"] })
    const d = JSON.parse(r) as { access_token?: string; refresh_token?: string; expires_in?: number }
    if (!d.access_token) return null
    return { accessToken: d.access_token, refreshToken: d.refresh_token ?? token, expiresAt: Date.now() + (d.expires_in ?? 36000) * 1000 }
  } catch { return null }
}

function writeback(creds: Credentials): void {
  try {
    const p = join(homedir(), ".claude", ".credentials.json")
    const parsed = JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>
    const target = (parsed.claudeAiOauth as Record<string, unknown> | undefined) ?? parsed
    Object.assign(target, { accessToken: creds.accessToken, refreshToken: creds.refreshToken, expiresAt: creds.expiresAt })
    writeFileSync(p, JSON.stringify(parsed, null, 2), { encoding: "utf-8", mode: 0o600 })
    if (process.platform !== "win32") chmodSync(p, 0o600)
  } catch { /* non-fatal */ }
}

let _cache: { creds: Credentials; at: number } | null = null

export function loadCredentials(): Credentials {
  const now = Date.now()
  if (_cache && now - _cache.at < 30000 && _cache.creds.expiresAt > now + 60000) return _cache.creds

  let creds: Credentials | null = null
  if (process.platform === "darwin") {
    for (const svc of listKeychainSvcs()) {
      const raw = readKeychain(svc)
      if (raw) { creds = parse(raw); if (creds) break }
    }
  }
  if (!creds) creds = readFile()
  if (!creds) throw new Error("No Claude credentials found. Run `claude` to authenticate.")

  if (creds.expiresAt <= now + 60000) {
    const fresh = refresh(creds.refreshToken)
    if (fresh) { writeback(fresh); creds = fresh }
  }

  _cache = { creds, at: now }
  return creds
}
