import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import { parseArgv } from "./command.js"

/**
 * Read the command line of a process from procfs.
 *
 * @param {number} ppid
 * @returns {string[]}
 */
export function readArgv(ppid) {
  if (!Number.isFinite(ppid) || ppid <= 0) return []
  try {
    return parseArgv(fs.readFileSync(`/proc/${ppid}/cmdline`))
  } catch {
    return []
  }
}

/**
 * Read the working directory of a process from procfs.
 *
 * @param {number} ppid
 * @returns {string}
 */
export function readCwd(ppid) {
  if (!Number.isFinite(ppid) || ppid <= 0) return ""
  try {
    return fs.readlinkSync(`/proc/${ppid}/cwd`)
  } catch {
    return ""
  }
}

/**
 * Parse the JSON context the shell hook passes to the shim.
 *
 * @param {string} text
 */
export function parseContext(text) {
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== "object") return { sessionID: "", command: "", cwd: "" }
    return {
      sessionID: typeof value.sessionID === "string" ? value.sessionID : "",
      command: typeof value.command === "string" ? value.command : "",
      cwd: typeof value.cwd === "string" ? value.cwd : "",
    }
  } catch {
    return { sessionID: "", command: "", cwd: "" }
  }
}

export function safeUser() {
  try {
    return os.userInfo().username
  } catch {
    return "user"
  }
}

export function safeHost() {
  try {
    return os.hostname()
  } catch {
    return "host"
  }
}

/**
 * Run a short-lived process without pipes. Resolves with its exit code (or a
 * conventional timeout/abort code) and never rejects.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ env: NodeJS.ProcessEnv, timeout: number, signal?: AbortSignal }} options
 * @returns {Promise<number>}
 */
export function runProcess(command, args, options) {
  return new Promise((resolve) => {
    let settled = false
    let timer
    /** @type {ReturnType<typeof spawn> | undefined} */
    let child

    const done = (code) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      resolve(code)
    }

    const kill = (code) => {
      try {
        child?.kill("SIGKILL")
      } catch {
        // ignore
      }
      done(code)
    }

    const onAbort = () => kill(130)

    if (options.signal?.aborted) {
      done(130)
      return
    }

    try {
      child = spawn(command, args, {
        stdio: ["ignore", "ignore", "ignore"],
        env: options.env,
      })
    } catch {
      done(1)
      return
    }

    timer = setTimeout(() => kill(124), Math.max(1000, options.timeout))
    options.signal?.addEventListener("abort", onAbort, { once: true })
    child.on("error", () => done(1))
    child.on("close", (code) => done(code ?? 1))
  })
}
