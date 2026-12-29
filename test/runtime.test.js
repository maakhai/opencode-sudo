import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createRuntime, normalizeRequest } from "../src/runtime.js"

function exchange(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    let data = ""
    socket.setEncoding("utf8")
    socket.on("connect", () => socket.write(payload))
    socket.on("data", (chunk) => {
      data += chunk
      if (data.includes("\n")) {
        socket.end()
        resolve(data.trim())
      }
    })
    socket.on("error", reject)
  })
}

function runHelper(file, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [file, ...args], { env: { ...process.env, ...env } })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

async function withRuntimeBase(run) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "os-rt-"))
  const previous = process.env.XDG_RUNTIME_DIR
  process.env.XDG_RUNTIME_DIR = base
  try {
    return await run(base)
  } finally {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = previous
    fs.rmSync(base, { recursive: true, force: true })
  }
}

test("normalizeRequest fills missing fields and keeps strings", () => {
  assert.deepEqual(normalizeRequest(undefined), {
    pid: 0,
    ppid: 0,
    prompt: "",
    context: "",
    sessionID: "",
    validate: "",
  })
  assert.deepEqual(
    normalizeRequest({
      pid: "12",
      ppid: 34,
      prompt: "[sudo] password:",
      context: "ctx",
      sessionID: "s1",
      validate: "n1",
    }),
    {
      pid: 12,
      ppid: 34,
      prompt: "[sudo] password:",
      context: "ctx",
      sessionID: "s1",
      validate: "n1",
    },
  )
})

test("runtime serves normalized requests over a private socket and cleans up", async () => {
  await withRuntimeBase(async () => {
    const requests = []
    const runtime = await createRuntime({
      onRequest: async (request) => {
        requests.push(request)
        if (request.prompt === "deny") return { ok: false, error: "denied" }
        return { ok: true, value: request.validate || "secret" }
      },
    })

    try {
      assert.equal(fs.statSync(runtime.dir).mode & 0o777, 0o700)
      assert.equal(fs.statSync(runtime.binDir).mode & 0o777, 0o700)
      assert.equal(fs.statSync(runtime.socketPath).mode & 0o777, 0o600)
      assert.equal(fs.statSync(runtime.askpassPath).mode & 0o777, 0o700)
      assert.equal(fs.statSync(path.join(runtime.binDir, "sudo")).mode & 0o777, 0o700)

      const shim = fs.readFileSync(path.join(runtime.binDir, "sudo"), "utf8")
      assert.match(shim, /-A "\$@"/)
      assert.match(shim, /-k -A "\$@"/)
      assert.ok(shim.includes(runtime.askpassPath))

      const askpass = fs.readFileSync(runtime.askpassPath, "utf8")
      assert.ok(askpass.includes(runtime.socketPath))
      assert.ok(askpass.includes("OPENCODE_SUDO_VALIDATE"))

      const response = await exchange(
        runtime.socketPath,
        JSON.stringify({ ppid: 42, prompt: "Password:", context: "ctx", sessionID: "sess" }) +
          "\n",
      )
      assert.deepEqual(JSON.parse(response), { ok: true, value: "secret" })
      assert.equal(requests.length, 1)
      assert.equal(requests[0].ppid, 42)
      assert.equal(requests[0].prompt, "Password:")
      assert.equal(requests[0].sessionID, "sess")

      const invalid = await exchange(runtime.socketPath, "{not json}\n")
      assert.deepEqual(JSON.parse(invalid), { ok: false, error: "invalid request" })

      const denied = await exchange(
        runtime.socketPath,
        JSON.stringify({ prompt: "deny" }) + "\n",
      )
      assert.deepEqual(JSON.parse(denied), { ok: false, error: "denied" })
    } finally {
      await runtime.close()
    }

    assert.equal(fs.existsSync(runtime.dir), false)
  })
})

test("askpass helper forwards validation nonces and prints the password", async (t) => {
  if (spawnSync("python3", ["--version"]).status !== 0) {
    t.skip("python3 is required by the askpass helper")
    return
  }

  await withRuntimeBase(async () => {
    const requests = []
    const runtime = await createRuntime({
      onRequest: async (request) => {
        requests.push(request)
        if (request.prompt === "deny") return { ok: false, error: "denied" }
        return { ok: true, value: `pw:${request.validate}` }
      },
    })

    try {
      const helper = await runHelper(runtime.askpassPath, ["Prompt:"], {
        OPENCODE_SUDO_VALIDATE: "nonce-1",
        OPENCODE_SUDO_CONTEXT: "context-1",
        OPENCODE_SESSION_ID: "session-1",
      })
      assert.equal(helper.code, 0)
      assert.equal(helper.stdout, "pw:nonce-1\n")
      assert.equal(requests.length, 1)
      assert.equal(requests[0].validate, "nonce-1")
      assert.equal(requests[0].context, "context-1")
      assert.equal(requests[0].sessionID, "session-1")
      assert.equal(requests[0].prompt, "Prompt:")

      const denied = await runHelper(runtime.askpassPath, ["deny"], {})
      assert.equal(denied.code, 1)
      assert.match(denied.stderr, /opencode-sudo: denied/)
    } finally {
      await runtime.close()
    }
  })
})
