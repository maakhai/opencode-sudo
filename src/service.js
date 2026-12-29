import crypto from "node:crypto"
import { appendAudit } from "./audit.js"
import { displayCommand, formatCommand, hasResetFlag, truncate } from "./command.js"
import { sudoHint } from "./hint.js"
import { resolvePolicy, writePolicyFile } from "./policy.js"
import { parseContext, readArgv, readCwd, runProcess, safeHost, safeUser } from "./proc.js"
import { redactText, redactValue } from "./redact.js"
import { hasSudoSite } from "./scanner.js"

const TUI_TIMEOUT_MS = 5000
const AUTH_FAILURE = /Authentication failed|incorrect password|maximum \d+ incorrect/i

export const NO_TUI_MESSAGE =
  "sudo requires interactive authentication in the OpenCode TUI. Run OpenCode in a terminal (not `opencode run`), or configure NOPASSWD for specific commands."
export const POLICY_OFF_MESSAGE = "sudo is disabled in OpenCode. Use `/sudo on` to enable it."

function safeStringify(value) {
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return ""
  }
}

/**
 * Build the request shown in the TUI from the sudo process argv plus the
 * context captured by the shell hook.
 */
export function buildRequest(request, argv, deps) {
  const context = parseContext(request.context)
  const fullCommand = context.command.trim()
  const command = truncate(
    displayCommand(formatCommand(argv, fullCommand || "sudo"), fullCommand),
    4000,
  )
  const cwd = truncate(deps.readCwd(request.ppid) || context.cwd || "", 500)
  return {
    id: "",
    command,
    cwd,
    sessionID: request.sessionID || context.sessionID,
    prompt: truncate(request.prompt || `[sudo] password for ${deps.user}:`, 500),
    user: deps.user,
    host: deps.host,
    createdAt: deps.now(),
  }
}

/**
 * The sudo domain state machine. It owns policy-driven caching, pending
 * password requests, password validation, redaction and audit logging, and
 * has no direct dependency on OpenCode or on the socket transport.
 *
 * @param {ReturnType<import("./config.js").readConfig>} initialOptions
 * @param {Record<string, any>} [deps]
 */
export function createSudoService(initialOptions, deps = {}) {
  let options = initialOptions
  const runtime = deps.runtime ?? {
    dir: "",
    binDir: "",
    askpassPath: "",
    sudoPath: "/usr/bin/sudo",
  }
  const env = deps.env ?? process.env
  const now = deps.now ?? (() => Date.now())
  const argvOf = deps.readArgv ?? readArgv
  const cwdOf = deps.readCwd ?? readCwd
  const run = deps.runProcess ?? runProcess
  const resolve = deps.resolvePolicy ?? (() => resolvePolicy(options.policy, env))
  const writePolicy = deps.writePolicy ?? ((value) => writePolicyFile(value, env))
  const runAudit = deps.audit ?? ((entry) => appendAudit(entry, env))
  const user = deps.user ?? safeUser()
  const host = deps.host ?? safeHost()

  const state = {
    lastTuiSeen: 0,
    cache: undefined,
    validations: new Map(),
    pending: new Map(),
    sessions: new Set(),
    lastError: "",
  }
  const listeners = new Set()

  const audit = (entry) => {
    if (options.audit) runAudit(entry)
  }

  const hasTui = () => now() - state.lastTuiSeen < TUI_TIMEOUT_MS
  const cacheSecret = () => state.cache?.password
  const markSession = (sessionID) => {
    if (sessionID) state.sessions.add(sessionID)
  }

  async function validatePassword(password, signal) {
    if (!options.validate) return true
    const nonce = crypto.randomBytes(8).toString("hex")
    state.validations.set(nonce, password)
    try {
      const code = await run(runtime.sudoPath, ["-k", "-A", "-v"], {
        env: {
          ...env,
          SUDO_ASKPASS: runtime.askpassPath,
          OPENCODE_SUDO_VALIDATE: nonce,
          OPENCODE_SUDO_CONTEXT: "",
        },
        timeout: 20_000,
        signal,
      })
      return code === 0
    } finally {
      state.validations.delete(nonce)
    }
  }

  async function handleAskpass(request, signal) {
    if (request.validate) {
      if (state.validations.has(request.validate)) {
        return { ok: true, value: state.validations.get(request.validate) }
      }
      return { ok: false, error: "validation expired" }
    }

    if (!hasTui()) {
      state.lastError = "no TUI connected"
      return { ok: false, error: NO_TUI_MESSAGE }
    }

    const currentPolicy = resolve()
    if (currentPolicy === "off") {
      return { ok: false, error: "sudo is disabled in OpenCode (use `/sudo on` to enable it)." }
    }

    const argv = argvOf(request.ppid)
    const resetTimestamp = hasResetFlag(argv)
    if (
      currentPolicy === "on" &&
      !resetTimestamp &&
      state.cache &&
      state.cache.expiresAt > now()
    ) {
      return { ok: true, value: state.cache.password }
    }

    const info = buildRequest(request, argv, { readCwd: cwdOf, user, host, now })
    const id = crypto.randomUUID()
    const pendingRequest = { ...info, id }
    markSession(pendingRequest.sessionID)

    return await new Promise((resolveResponse) => {
      let done = false
      let timer
      const finish = (response) => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
        state.pending.delete(id)
        resolveResponse(response)
      }
      const onAbort = () => finish({ ok: false, error: "command ended" })

      if (signal.aborted) {
        finish({ ok: false, error: "command ended" })
        return
      }

      signal.addEventListener("abort", onAbort, { once: true })
      timer = setTimeout(
        () => finish({ ok: false, error: "timed out" }),
        Math.max(5, options.timeout) * 1000,
      )
      state.pending.set(id, { request: pendingRequest, finish })
      audit({
        event: "request",
        command: pendingRequest.command,
        cwd: pendingRequest.cwd,
        sessionID: pendingRequest.sessionID,
      })
      for (const listener of Array.from(listeners)) {
        try {
          listener(pendingRequest)
        } catch {
          // a location may have gone away
        }
      }
    })
  }

  async function unlock(input, signal) {
    const value = input && typeof input === "object" ? input : {}
    const requestID = typeof value.requestID === "string" ? value.requestID : ""
    const password = typeof value.password === "string" ? value.password : ""
    const pending = state.pending.get(requestID)
    if (!pending) return { ok: false, reason: "expired" }
    if (!password) return { ok: false, reason: "empty" }

    const valid = await validatePassword(password, signal)
    if (!valid) {
      state.lastError = "incorrect password"
      audit({ event: "invalid", requestID, command: pending.request.command })
      return { ok: false, reason: "invalid" }
    }

    if (!state.pending.has(requestID)) return { ok: false, reason: "expired" }

    state.cache = {
      password,
      expiresAt: now() + Math.max(0, options.ttl) * 1000,
    }
    state.lastError = ""
    pending.finish({ ok: true, value: password })
    audit({
      event: "unlock",
      requestID,
      command: pending.request.command,
      cwd: pending.request.cwd,
      sessionID: pending.request.sessionID,
    })
    return { ok: true, reason: "" }
  }

  async function cancel(input) {
    const value = input && typeof input === "object" ? input : {}
    const requestID = typeof value.requestID === "string" ? value.requestID : ""
    const pending = state.pending.get(requestID)
    if (!pending) return { ok: false }
    pending.finish({ ok: false, error: "cancelled by user" })
    state.lastError = "cancelled"
    audit({ event: "cancel", requestID, command: pending.request.command })
    return { ok: true }
  }

  async function lock() {
    state.cache = undefined
    state.lastError = ""
    await run(runtime.sudoPath, ["-K"], { env, timeout: 5000 })
    audit({ event: "lock" })
    return { ok: true }
  }

  function status() {
    return {
      policy: resolve(),
      pending: state.pending.size,
      cached: Boolean(state.cache && state.cache.expiresAt > now()),
      expiresAt: state.cache?.expiresAt ?? 0,
      tui: hasTui(),
      runtime: runtime.dir,
      lastError: state.lastError,
    }
  }

  async function setPolicy(input) {
    const value = input && typeof input === "object" ? input : {}
    const policy = value.policy
    if (policy !== "on" && policy !== "ask" && policy !== "off") {
      return { ok: false, policy: resolve() }
    }
    writePolicy(policy)
    state.lastError = ""
    audit({ event: "policy", policy })
    return { ok: true, policy }
  }

  function handleToolAfter(event) {
    const secret = cacheSecret()
    if (secret) {
      if (event.status === "completed") {
        event.result = redactValue(event.result, secret)
      } else {
        event.error = redactValue(event.error, secret)
      }
    }

    if (event.tool !== "shell" && event.tool !== "bash") return
    const text = safeStringify(event.status === "completed" ? event.result : event.error)
    if (AUTH_FAILURE.test(text)) {
      state.cache = undefined
      state.lastError = "authentication failed; unlock again"
      audit({ event: "auth-failed", sessionID: event.sessionID })
    }
  }

  function prepareShell(event) {
    const basePath =
      event.env.PATH ??
      env.PATH ??
      "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    const alreadyInjected =
      basePath === runtime.binDir || basePath.startsWith(runtime.binDir + ":")
    event.env.PATH = alreadyInjected ? basePath : runtime.binDir + ":" + basePath
    event.env.OPENCODE_SUDO_CONTEXT = JSON.stringify({
      sessionID: event.env.OPENCODE_SESSION_ID ?? "",
      command: truncate(event.command, 4000),
      cwd: event.cwd,
    })
    event.env.OPENCODE_SUDO_FORCE = resolve() === "ask" ? "1" : "0"
  }

  function evaluatePermission(event) {
    if (event.action !== "shell") return
    if (!event.resources.some((resource) => hasSudoSite(resource))) return

    const currentPolicy = resolve()
    if (currentPolicy === "off") {
      markSession(event.sessionID)
      event.effect = "deny"
      event.message = POLICY_OFF_MESSAGE
      return
    }
    if (!hasTui()) {
      markSession(event.sessionID)
      event.effect = "deny"
      event.message = NO_TUI_MESSAGE
    }
  }

  function applyContextHint(event) {
    if (options.hint === "off") return
    if (!event.tools.shell && !event.tools.bash) return
    const text = sudoHint({
      mode: options.hint,
      policy: resolve(),
      tui: hasTui(),
      seen: state.sessions.has(event.sessionID),
    })
    if (!text) return

    const existing = event.system.find((part) => part.metadata?.source === "opencode-sudo")
    if (existing) {
      if (existing.text !== text) existing.text = text
      return
    }
    event.system.push({
      type: "text",
      text,
      metadata: { source: "opencode-sudo" },
    })
  }

  function redactPromptText(text) {
    const secret = cacheSecret()
    return secret ? redactText(text, secret) : text
  }

  function dispose() {
    for (const pending of Array.from(state.pending.values())) {
      pending.finish({ ok: false, error: "plugin stopped" })
    }
    state.pending.clear()
    state.validations.clear()
    state.cache = undefined
    state.sessions.clear()
    listeners.clear()
  }

  return {
    // transport lifecycle
    markTui() {
      state.lastTuiSeen = now()
    },
    hasTui,
    pendingRequest() {
      const first = state.pending.values().next().value
      return first ? first.request : undefined
    },
    onNeed(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    // askpass / RPC operations
    handleAskpass,
    unlock,
    cancel,
    lock,
    status,
    setPolicy,
    // OpenCode hook adapters
    prepareShell,
    evaluatePermission,
    handleToolAfter,
    redactPromptText,
    applyContextHint,
    markSession,
    // configuration / lifecycle
    configure(nextOptions) {
      options = nextOptions
    },
    dispose,
  }
}
