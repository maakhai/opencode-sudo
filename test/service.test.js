import assert from "node:assert/strict"
import test from "node:test"
import { readConfig } from "../src/config.js"
import {
  NO_TUI_MESSAGE,
  POLICY_OFF_MESSAGE,
  buildRequest,
  createSudoService,
} from "../src/service.js"

const DEFAULT_REQUEST = {
  pid: 99,
  ppid: 10,
  prompt: "[sudo] password for alice:",
  context: JSON.stringify({ sessionID: "ses-ctx", command: "sudo -k true", cwd: "/ctx" }),
  sessionID: "",
  validate: "",
}

const DEFAULT_ARGV = ["/usr/bin/sudo", "-A", "-k", "true"]

function createHarness(overrides = {}) {
  let clock = 1_000_000
  let policy = overrides.policy ?? "on"
  let argv = overrides.argv ?? (() => DEFAULT_ARGV)
  const audits = []
  const runs = []
  const writes = []
  const runtime = {
    dir: "/run/opencode-sudo/instance",
    binDir: "/run/opencode-sudo/instance/bin",
    askpassPath: "/run/opencode-sudo/instance/askpass.py",
    sudoPath: "/usr/bin/sudo",
  }
  const config = readConfig({ audit: true, ...overrides.options })
  let service
  service = createSudoService(config, {
    runtime,
    env: { PATH: "/usr/bin", HOME: "/home/alice" },
    now: () => clock,
    user: "alice",
    host: "workstation",
    readArgv: (pid) => (pid === 10 || pid === 11 ? argv(pid) : []),
    readCwd: (pid) => (pid === 10 || pid === 11 ? "/work" : ""),
    resolvePolicy: () => policy,
    writePolicy: (value) => {
      policy = value
      writes.push(value)
    },
    runProcess: async (command, args, options) => {
      runs.push({ command, args, options })
      if (overrides.runProcess) return overrides.runProcess(command, args, options, service)
      return 0
    },
    audit: (entry) => audits.push(entry),
  })
  return {
    service,
    runtime,
    audits,
    runs,
    writes,
    config,
    tick: (ms) => {
      clock += ms
    },
    setPolicy: (value) => {
      policy = value
    },
    setArgv: (next) => {
      argv = typeof next === "function" ? next : () => next
    },
  }
}

async function seedCache(service, password = "supersecret") {
  const controller = new AbortController()
  const response = service.handleAskpass(DEFAULT_REQUEST, controller.signal)
  const pending = service.pendingRequest()
  const unlocked = await service.unlock(
    { requestID: pending.id, password },
    controller.signal,
  )
  assert.equal(unlocked.ok, true)
  assert.deepEqual(await response, { ok: true, value: password })
}

test("buildRequest prefers the full shell command and falls back to argv", () => {
  const request = buildRequest(
    DEFAULT_REQUEST,
    DEFAULT_ARGV,
    { readCwd: () => "/work", user: "alice", host: "ws", now: () => 123 },
  )
  assert.deepEqual(request, {
    id: "",
    command: "sudo -k true",
    cwd: "/work",
    sessionID: "ses-ctx",
    prompt: "[sudo] password for alice:",
    user: "alice",
    host: "ws",
    createdAt: 123,
  })

  const fallback = buildRequest(
    { ...DEFAULT_REQUEST, context: "", prompt: "" },
    ["/usr/bin/sudo", "-A", "sh", "-c", "echo hi"],
    { readCwd: () => "", user: "bob", host: "ws", now: () => 1 },
  )
  assert.equal(fallback.command, "sudo sh -c 'echo hi'")
  assert.equal(fallback.cwd, "")
  assert.equal(fallback.sessionID, "")
  assert.equal(fallback.prompt, "[sudo] password for bob:")
})

test("askpass denies headless and disabled requests without opening a dialog", async () => {
  const headless = createHarness()
  const denied = await headless.service.handleAskpass(
    DEFAULT_REQUEST,
    new AbortController().signal,
  )
  assert.deepEqual(denied, { ok: false, error: NO_TUI_MESSAGE })
  assert.equal(headless.service.status().lastError, "no TUI connected")
  assert.equal(headless.service.pendingRequest(), undefined)

  const disabled = createHarness({ policy: "off" })
  disabled.service.markTui()
  const result = await disabled.service.handleAskpass(
    DEFAULT_REQUEST,
    new AbortController().signal,
  )
  assert.equal(result.ok, false)
  assert.match(result.error, /sudo is disabled/)
})

test("askpass creates one pending request, emits it, and cleans up on abort", async () => {
  const harness = createHarness()
  harness.service.markTui()
  const emitted = []
  const unsubscribe = harness.service.onNeed((request) => emitted.push(request))

  const controller = new AbortController()
  const response = harness.service.handleAskpass(DEFAULT_REQUEST, controller.signal)
  assert.equal(emitted.length, 1)
  const request = emitted[0]
  assert.equal(request.command, "sudo -k true")
  assert.equal(request.cwd, "/work")
  assert.equal(request.sessionID, "ses-ctx")
  assert.equal(request.user, "alice")
  assert.equal(request.host, "workstation")
  assert.equal(request.createdAt, 1_000_000)
  assert.equal(harness.service.pendingRequest().id, request.id)
  assert.equal(harness.service.status().pending, 1)
  assert.deepEqual(harness.audits[0], {
    event: "request",
    command: request.command,
    cwd: request.cwd,
    sessionID: request.sessionID,
  })

  controller.abort()
  assert.deepEqual(await response, { ok: false, error: "command ended" })
  assert.equal(harness.service.pendingRequest(), undefined)
  assert.equal(harness.service.status().pending, 0)
  unsubscribe()
})

test("policy on reuses the cache until it expires or sudo resets the timestamp", async () => {
  const harness = createHarness({ options: { validate: false, ttl: 60 } })
  harness.service.markTui()
  await seedCache(harness.service, "cachedpw")
  harness.setArgv(["/usr/bin/sudo", "-A", "true"])

  assert.deepEqual(
    await harness.service.handleAskpass(DEFAULT_REQUEST, new AbortController().signal),
    { ok: true, value: "cachedpw" },
  )
  assert.equal(harness.service.pendingRequest(), undefined)

  harness.setArgv(["/usr/bin/sudo", "-A", "-k", "true"])
  const resetController = new AbortController()
  const resetResponse = harness.service.handleAskpass(DEFAULT_REQUEST, resetController.signal)
  assert.ok(harness.service.pendingRequest())
  resetController.abort()
  assert.deepEqual(await resetResponse, { ok: false, error: "command ended" })

  // Restore the cache, then expire it.
  await seedCache(harness.service, "cachedpw")
  harness.setArgv(["/usr/bin/sudo", "-A", "true"])
  harness.tick(60_001)
  harness.service.markTui()
  assert.equal(harness.service.status().cached, false)
  const expiredController = new AbortController()
  const expiredResponse = harness.service.handleAskpass(
    DEFAULT_REQUEST,
    expiredController.signal,
  )
  assert.ok(harness.service.pendingRequest())
  expiredController.abort()
  await expiredResponse

  // In ask mode the cache is never consulted even when it is valid.
  await seedCache(harness.service, "cachedpw")
  harness.setPolicy("ask")
  const askController = new AbortController()
  const askResponse = harness.service.handleAskpass(DEFAULT_REQUEST, askController.signal)
  assert.ok(harness.service.pendingRequest())
  askController.abort()
  await askResponse
})

test("unlock validates the password through the askpass helper before caching it", async () => {
  let helperResponse
  const harness = createHarness({
    options: { ttl: 60 },
    runProcess: async (command, args, options, service) => {
      assert.equal(command, "/usr/bin/sudo")
      assert.deepEqual(args, ["-k", "-A", "-v"])
      assert.equal(options.env.SUDO_ASKPASS, harness.runtime.askpassPath)
      assert.equal(options.env.OPENCODE_SUDO_CONTEXT, "")
      assert.match(options.env.OPENCODE_SUDO_VALIDATE, /^[0-9a-f]{16}$/)
      assert.equal(options.timeout, 20_000)
      helperResponse = await service.handleAskpass(
        { ...DEFAULT_REQUEST, validate: options.env.OPENCODE_SUDO_VALIDATE },
        new AbortController().signal,
      )
      return helperResponse.value === "correct" ? 0 : 1
    },
  })
  harness.service.markTui()

  const controller = new AbortController()
  const response = harness.service.handleAskpass(DEFAULT_REQUEST, controller.signal)
  const pending = harness.service.pendingRequest()

  const invalid = await harness.service.unlock(
    { requestID: pending.id, password: "wrong" },
    controller.signal,
  )
  assert.deepEqual(invalid, { ok: false, reason: "invalid" })
  assert.deepEqual(helperResponse, { ok: true, value: "wrong" })
  assert.equal(harness.service.status().lastError, "incorrect password")
  assert.equal(harness.service.status().cached, false)
  assert.equal(harness.audits.at(-1).event, "invalid")

  const empty = await harness.service.unlock(
    { requestID: pending.id, password: "" },
    controller.signal,
  )
  assert.deepEqual(empty, { ok: false, reason: "empty" })

  const valid = await harness.service.unlock(
    { requestID: pending.id, password: "correct" },
    controller.signal,
  )
  assert.deepEqual(valid, { ok: true, reason: "" })
  assert.deepEqual(await response, { ok: true, value: "correct" })
  const status = harness.service.status()
  assert.equal(status.cached, true)
  assert.equal(status.expiresAt, 1_060_000)
  assert.equal(status.lastError, "")
  assert.equal(harness.audits.at(-1).event, "unlock")
  assert.deepEqual(
    await harness.service.handleAskpass(
      { ...DEFAULT_REQUEST, validate: "unknown-nonce" },
      new AbortController().signal,
    ),
    { ok: false, error: "validation expired" },
  )

  // A pending request that disappears during validation returns expired.
  const controller2 = new AbortController()
  const response2 = harness.service.handleAskpass(DEFAULT_REQUEST, controller2.signal)
  const pending2 = harness.service.pendingRequest()
  controller2.abort()
  await response2
  assert.deepEqual(
    await harness.service.unlock(
      { requestID: pending2.id, password: "correct" },
      new AbortController().signal,
    ),
    { ok: false, reason: "expired" },
  )
})

test("concurrent validations keep their own nonces and passwords", async () => {
  const seen = []
  let release
  const barrier = new Promise((resolve) => {
    release = resolve
  })
  const harness = createHarness({
    options: { ttl: 60 },
    runProcess: async (_command, _args, options, service) => {
      const index = seen.length
      seen.push(null)
      if (seen.length === 2) release()
      await barrier
      const response = await service.handleAskpass(
        { ...DEFAULT_REQUEST, validate: options.env.OPENCODE_SUDO_VALIDATE },
        new AbortController().signal,
      )
      seen[index] = response.value
      return 0
    },
  })
  harness.service.markTui()
  const requests = []
  harness.service.onNeed((request) => requests.push(request))

  const first = harness.service.handleAskpass(DEFAULT_REQUEST, new AbortController().signal)
  const second = harness.service.handleAskpass(
    { ...DEFAULT_REQUEST, ppid: 11 },
    new AbortController().signal,
  )
  const [firstRequest, secondRequest] = requests

  const [firstResult, secondResult] = await Promise.all([
    harness.service.unlock(
      { requestID: firstRequest.id, password: "alpha" },
      new AbortController().signal,
    ),
    harness.service.unlock(
      { requestID: secondRequest.id, password: "beta" },
      new AbortController().signal,
    ),
  ])
  assert.equal(firstResult.ok, true)
  assert.equal(secondResult.ok, true)
  assert.deepEqual(seen, ["alpha", "beta"])
  assert.deepEqual(await first, { ok: true, value: "alpha" })
  assert.deepEqual(await second, { ok: true, value: "beta" })
})

test("unlock can skip validation when configured", async () => {
  const harness = createHarness({ options: { validate: false } })
  harness.service.markTui()
  const response = harness.service.handleAskpass(DEFAULT_REQUEST, new AbortController().signal)
  const pending = harness.service.pendingRequest()
  const result = await harness.service.unlock(
    { requestID: pending.id, password: "pw" },
    new AbortController().signal,
  )
  assert.equal(result.ok, true)
  assert.equal(harness.runs.length, 0)
  assert.deepEqual(await response, { ok: true, value: "pw" })
})

test("cancel fails the waiting command and lock clears the cache and sudo timestamp", async () => {
  const harness = createHarness({ options: { validate: false } })
  harness.service.markTui()
  const response = harness.service.handleAskpass(DEFAULT_REQUEST, new AbortController().signal)
  const request = harness.service.pendingRequest()
  assert.deepEqual(await harness.service.cancel({ requestID: "missing" }), { ok: false })
  assert.deepEqual(await harness.service.cancel({ requestID: request.id }), { ok: true })
  assert.deepEqual(await response, { ok: false, error: "cancelled by user" })
  assert.equal(harness.service.status().lastError, "cancelled")
  assert.equal(harness.audits.at(-1).event, "cancel")

  await seedCache(harness.service, "cachedpw")
  assert.equal(harness.service.status().cached, true)
  assert.deepEqual(await harness.service.lock(), { ok: true })
  assert.equal(harness.service.status().cached, false)
  assert.equal(harness.service.status().lastError, "")
  assert.deepEqual(harness.runs.at(-1).args, ["-K"])
  assert.equal(harness.audits.at(-1).event, "lock")
})

test("status tracks TUI liveness and setPolicy persists valid policies", async () => {
  const harness = createHarness()
  assert.equal(harness.service.status().tui, false)
  harness.service.markTui()
  harness.tick(4999)
  assert.equal(harness.service.status().tui, true)
  harness.tick(2)
  assert.equal(harness.service.status().tui, false)

  const initial = harness.service.status()
  assert.deepEqual(initial, {
    policy: "on",
    pending: 0,
    cached: false,
    expiresAt: 0,
    tui: false,
    runtime: harness.runtime.dir,
    lastError: "",
  })

  assert.deepEqual(await harness.service.setPolicy({ policy: "nope" }), {
    ok: false,
    policy: "on",
  })
  assert.deepEqual(await harness.service.setPolicy({ policy: "ask" }), {
    ok: true,
    policy: "ask",
  })
  assert.deepEqual(harness.writes, ["ask"])
  assert.equal(harness.service.status().policy, "ask")
  assert.equal(harness.audits.at(-1).event, "policy")
})

test("prepareShell injects the shim, context, and ask-mode reset flag", () => {
  const harness = createHarness()
  const event = {
    command: "sudo -k true",
    cwd: "/project",
    env: { PATH: "/usr/bin", OPENCODE_SESSION_ID: "ses-1" },
  }
  harness.service.prepareShell(event)
  assert.equal(event.env.PATH, `${harness.runtime.binDir}:/usr/bin`)
  assert.equal(event.env.OPENCODE_SUDO_FORCE, "0")
  assert.deepEqual(JSON.parse(event.env.OPENCODE_SUDO_CONTEXT), {
    sessionID: "ses-1",
    command: "sudo -k true",
    cwd: "/project",
  })

  harness.setPolicy("ask")
  harness.service.prepareShell(event)
  assert.equal(event.env.OPENCODE_SUDO_FORCE, "1")
  assert.equal(event.env.PATH, `${harness.runtime.binDir}:/usr/bin`)
})

test("evaluatePermission only gates shell commands with sudo and records the session", () => {
  const harness = createHarness()
  const event = {
    action: "shell",
    resources: ["cd /tmp && sudo id"],
    sessionID: "ses-deny",
    effect: "ask",
  }
  harness.service.evaluatePermission(event)
  assert.equal(event.effect, "deny")
  assert.equal(event.message, NO_TUI_MESSAGE)

  harness.setPolicy("off")
  harness.service.markTui()
  const disabled = {
    action: "shell",
    resources: ["sudo id"],
    sessionID: "ses-off",
    effect: "ask",
  }
  harness.service.evaluatePermission(disabled)
  assert.equal(disabled.effect, "deny")
  assert.equal(disabled.message, POLICY_OFF_MESSAGE)

  const untouched = {
    action: "read",
    resources: ["sudo id"],
    sessionID: "ses-read",
    effect: "ask",
  }
  harness.service.evaluatePermission(untouched)
  assert.equal(untouched.effect, "ask")

  const harmless = {
    action: "shell",
    resources: ["echo sudo"],
    sessionID: "ses-echo",
    effect: "ask",
  }
  harness.service.evaluatePermission(harmless)
  assert.equal(harmless.effect, "ask")
})

test("applyContextHint inserts once per session, updates existing parts, and respects mode", () => {
  const harness = createHarness({ options: { hint: "once" } })
  harness.service.markTui()
  const event = {
    sessionID: "ses-hint",
    tools: { shell: true, bash: false },
    system: [],
  }
  harness.service.applyContextHint(event)
  assert.equal(event.system.length, 1)
  assert.equal(event.system[0].metadata.source, "opencode-sudo")
  assert.match(event.system[0].text, /^sudo:/)

  harness.setPolicy("ask")
  harness.service.applyContextHint(event)
  assert.equal(event.system.length, 1)

  const seen = {
    sessionID: "ses-hint",
    tools: { shell: true, bash: false },
    system: [],
  }
  harness.service.markSession("ses-hint")
  harness.service.applyContextHint(seen)
  assert.equal(seen.system.length, 0)

  const noShell = {
    sessionID: "ses-new",
    tools: { shell: false, bash: false },
    system: [],
  }
  harness.service.applyContextHint(noShell)
  assert.equal(noShell.system.length, 0)
})

test("tool results and prompts are redacted and auth failures clear the cache", async () => {
  const harness = createHarness({ options: { validate: false, ttl: 300 } })
  harness.service.markTui()
  await seedCache(harness.service, "supersecret")

  const completed = {
    tool: "shell",
    status: "completed",
    sessionID: "s",
    result: { output: "password is supersecret", count: 1 },
  }
  harness.service.handleToolAfter(completed)
  assert.equal(completed.result.output, "password is [REDACTED]")
  assert.equal(completed.result.count, 1)

  const failed = {
    tool: "bash",
    status: "error",
    sessionID: "s",
    error: { message: "echo supersecret" },
  }
  harness.service.handleToolAfter(failed)
  assert.equal(failed.error.message, "echo [REDACTED]")

  assert.equal(
    harness.service.redactPromptText("contains supersecret"),
    "contains [REDACTED]",
  )

  const authFailed = {
    tool: "shell",
    status: "completed",
    sessionID: "s-auth",
    result: { output: "sudo: Authentication failed" },
  }
  harness.service.handleToolAfter(authFailed)
  assert.equal(harness.service.status().cached, false)
  assert.equal(harness.service.status().lastError, "authentication failed; unlock again")
  assert.equal(harness.audits.at(-1).event, "auth-failed")
  assert.equal(harness.service.redactPromptText("plain"), "plain")

  const readTool = {
    tool: "read",
    status: "completed",
    sessionID: "s-read",
    result: { text: "Authentication failed" },
  }
  harness.service.handleToolAfter(readTool)
  assert.equal(harness.service.status().lastError, "authentication failed; unlock again")
})

test("dispose settles pending requests and clears state", async () => {
  const harness = createHarness()
  harness.service.markTui()
  await seedCache(harness.service, "pw")
  const response = harness.service.handleAskpass(DEFAULT_REQUEST, new AbortController().signal)
  assert.ok(harness.service.pendingRequest())
  harness.service.dispose()
  assert.deepEqual(await response, { ok: false, error: "plugin stopped" })
  assert.equal(harness.service.pendingRequest(), undefined)
  assert.equal(harness.service.status().cached, false)
})
