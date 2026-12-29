import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { appendAudit, auditFile } from "../src/audit.js"

test("appendAudit writes timestamped JSON lines under XDG_STATE_HOME", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-sudo-audit-"))
  const env = { XDG_STATE_HOME: base }
  try {
    const expected = path.join(base, "opencode-sudo", "audit.jsonl")
    assert.equal(auditFile(env), expected)
    appendAudit({ event: "unlock", command: "sudo id" }, env)
    appendAudit({ event: "lock" }, env)
    const lines = fs.readFileSync(expected, "utf8").trim().split("\n")
    assert.equal(lines.length, 2)
    const first = JSON.parse(lines[0])
    assert.equal(typeof first.ts, "number")
    assert.equal(first.event, "unlock")
    assert.equal(first.command, "sudo id")
    assert.equal(JSON.parse(lines[1]).event, "lock")
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("appendAudit is best effort when the destination is unwritable", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-sudo-audit-file-"))
  try {
    const notDirectory = path.join(base, "file")
    fs.writeFileSync(notDirectory, "x")
    assert.doesNotThrow(() => appendAudit({ event: "lock" }, { XDG_STATE_HOME: notDirectory }))
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})
