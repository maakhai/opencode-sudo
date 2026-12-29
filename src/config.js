import { Policies } from "./policy.js"

export const DEFAULT_CONFIG = Object.freeze({
  policy: "on",
  timeout: 120,
  ttl: 900,
  validate: true,
  notify: true,
  audit: false,
  hint: "once",
})

function numberOption(value, fallback, min, max) {
  const parsed = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.floor(parsed)))
}

/**
 * Normalize raw plugin options into a complete, bounded configuration.
 *
 * @param {unknown} raw
 */
export function readConfig(raw) {
  const value = raw && typeof raw === "object" ? /** @type {Record<string, unknown>} */ (raw) : {}
  const policy = value.policy
  const hint = value.hint
  return {
    policy:
      typeof policy === "string" && Policies.includes(/** @type {any} */ (policy))
        ? /** @type {"on" | "ask" | "off"} */ (policy)
        : DEFAULT_CONFIG.policy,
    timeout: numberOption(value.timeout, DEFAULT_CONFIG.timeout, 5, 3600),
    ttl: numberOption(value.ttl, DEFAULT_CONFIG.ttl, 0, 86_400),
    validate: value.validate !== false,
    notify: value.notify !== false,
    audit: value.audit === true,
    hint: hint === false || hint === "off" ? "off" : hint === "always" ? "always" : "once",
  }
}
