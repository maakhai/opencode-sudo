import assert from "node:assert/strict"
import test from "node:test"
import { DEFAULT_CONFIG, readConfig } from "../src/config.js"

test("readConfig returns defaults for missing or invalid input", () => {
  assert.deepEqual(readConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(readConfig("nope"), DEFAULT_CONFIG)
  assert.equal(readConfig({ policy: "invalid" }).policy, "on")
})

test("readConfig normalizes numbers and booleans", () => {
  const config = readConfig({
    timeout: "999999",
    ttl: -5,
    validate: false,
    notify: false,
    audit: true,
  })
  assert.equal(config.timeout, 3600)
  assert.equal(config.ttl, 0)
  assert.equal(config.validate, false)
  assert.equal(config.notify, false)
  assert.equal(config.audit, true)
  assert.equal(readConfig({ timeout: "10.9", ttl: "30" }).timeout, 10)
  assert.equal(readConfig({ timeout: 1 }).timeout, 5)
})

test("readConfig normalizes hint modes", () => {
  assert.equal(readConfig({ hint: false }).hint, "off")
  assert.equal(readConfig({ hint: "off" }).hint, "off")
  assert.equal(readConfig({ hint: "always" }).hint, "always")
  assert.equal(readConfig({ hint: "once" }).hint, "once")
  assert.equal(readConfig({ hint: "unknown" }).hint, "once")
})
