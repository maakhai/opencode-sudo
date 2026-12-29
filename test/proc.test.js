import assert from "node:assert/strict"
import test from "node:test"
import { parseContext, readArgv, readCwd, runProcess } from "../src/proc.js"

test("parseContext tolerates missing and malformed data", () => {
  assert.deepEqual(parseContext(JSON.stringify({ sessionID: "s", command: "sudo id", cwd: "/w" })), {
    sessionID: "s",
    command: "sudo id",
    cwd: "/w",
  })
  assert.deepEqual(parseContext("{"), { sessionID: "", command: "", cwd: "" })
  assert.deepEqual(parseContext("null"), { sessionID: "", command: "", cwd: "" })
  assert.deepEqual(parseContext(JSON.stringify({ sessionID: 1 })), {
    sessionID: "",
    command: "",
    cwd: "",
  })
})

test("readArgv and readCwd reject invalid pids and read live processes", () => {
  assert.deepEqual(readArgv(0), [])
  assert.deepEqual(readArgv(99_999_999), [])
  assert.equal(readCwd(0), "")
  assert.equal(readCwd(process.pid), process.cwd())
})

test("runProcess reports exit codes, aborts, and pre-aborted signals", async () => {
  const env = process.env
  const code = await runProcess(process.execPath, ["-e", "process.exit(7)"], {
    env,
    timeout: 5000,
  })
  assert.equal(code, 7)

  const controller = new AbortController()
  controller.abort()
  assert.equal(
    await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      env,
      timeout: 5000,
      signal: controller.signal,
    }),
    130,
  )

  const running = new AbortController()
  setTimeout(() => running.abort(), 20)
  assert.equal(
    await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      env,
      timeout: 5000,
      signal: running.signal,
    }),
    130,
  )

  assert.equal(
    await runProcess("/definitely/not/a/command", [], { env, timeout: 1000 }),
    1,
  )
})
