import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function auditFile(env = process.env) {
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  return path.join(base, "opencode-sudo", "audit.jsonl")
}

/**
 * Append one JSON line to the audit log. Best effort: failures never affect
 * command execution.
 *
 * @param {Record<string, unknown>} entry
 * @param {NodeJS.ProcessEnv} [env]
 */
export function appendAudit(entry, env = process.env) {
  const file = auditFile(env)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.appendFileSync(file, JSON.stringify({ ts: Date.now(), ...entry }) + "\n", {
      mode: 0o600,
    })
  } catch {
    // audit is best effort
  }
}
