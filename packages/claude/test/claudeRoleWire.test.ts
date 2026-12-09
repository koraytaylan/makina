import { expect, test } from "bun:test"
import { encodedByteLength } from "../src/bridgeGuards.ts"
import { MAX_PAYLOAD_BYTES } from "../src/bridgeProtocol.ts"
import { isHostRequestPayload } from "../src/bridgeRequests.ts"
import { isRoleAgentSpec, isRoleRequestPayload } from "../src/roleWire.ts"
import { parseRoleAnswer } from "../src/roleWireAnswers.ts"
import {
  isRoleWireEvent,
  MAX_ROLE_REPLY_PARTS,
  ROLE_REPLY_PART_UNITS,
  type RoleReplyPart,
  replyParts,
} from "../src/roleWireEvents.ts"

const ADMISSION = "admission-1"
const AGENT = "a0ca25f2c46c5fa89"
const PROMPT = "/state/prompt"
const EMOJI = "😀"
/** A character JSON writes in six bytes, the most one code unit can take. */
const CONTROL_CHARACTER = "\u0001"

const SPAWN = {
  kind: "role.spawn",
  admissionId: ADMISSION,
  type: "makina:r-1234abcd",
  description: "Developer [role]",
  promptFile: PROMPT,
  ceiling: 20,
}
const END = {
  kind: "end",
  admissionId: ADMISSION,
  agentId: AGENT,
  turnId: "turn-1",
  reason: "answer",
  units: 2,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, model: "claude-fake-1" },
  unread: null,
  transcript: null,
}
const SPEC = {
  name: "r-1234abcd",
  description: "Makina role",
  prompt: "",
  tools: ["Read"],
  disallowedTools: ["Agent"],
  model: "sonnet",
  effort: "low",
  permissionMode: "dontAsk",
  omitClaudeMd: true,
  hooks: {},
}

/** One reply part with the given fields over a valid one. */
function part(fields: Partial<RoleReplyPart>): RoleReplyPart {
  return { kind: "part", admissionId: ADMISSION, index: 0, total: 1, text: "x", ...fields }
}

test("a reply's parts join to its exact text, whatever bytes it holds", () => {
  const text = `  leading\r\n<\\/system-reminder>\u001b[0m${EMOJI}\n\n`.repeat(
    ROLE_REPLY_PART_UNITS,
  )
  const parts = replyParts(text)
  expect(parts.length).toBeGreaterThan(1)
  expect(parts.join("")).toBe(text)
})

test("an empty reply has no parts", () => {
  expect(replyParts("")).toEqual([])
})

test("a part never splits a surrogate pair at its bound", () => {
  const text = `${"x".repeat(ROLE_REPLY_PART_UNITS - 1)}${EMOJI}tail`
  const parts = replyParts(text)
  expect(parts[0]).toBe("x".repeat(ROLE_REPLY_PART_UNITS - 1))
  expect(parts[1]?.startsWith(EMOJI)).toBe(true)
})

test("a part of the costliest characters still fits one bridge payload", () => {
  const [text = ""] = replyParts(CONTROL_CHARACTER.repeat(ROLE_REPLY_PART_UNITS))
  const event = part({ text, total: MAX_ROLE_REPLY_PARTS, index: MAX_ROLE_REPLY_PARTS - 1 })
  expect(text.length).toBe(ROLE_REPLY_PART_UNITS)
  expect(encodedByteLength(event)).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES)
})

test("every role request is a host request, and each kind holds exactly its fields", () => {
  const requests = [
    { kind: "role.register", specFile: "/state/spec.json" },
    SPAWN,
    { kind: "role.send", admissionId: ADMISSION, agentId: AGENT, promptFile: PROMPT },
    { kind: "role.stop", agentId: AGENT },
    { kind: "role.list" },
  ]
  for (const request of requests) {
    expect(isRoleRequestPayload(request)).toBe(true)
    expect(isHostRequestPayload(request)).toBe(true)
    expect(isRoleRequestPayload({ ...request, extra: 1 })).toBe(false)
  }
})

test("a role request with a path, agent id or ceiling it cannot mean is refused", () => {
  const refused = [
    { kind: "role.register", specFile: "relative/spec.json" },
    { ...SPAWN, promptFile: "prompt" },
    { ...SPAWN, ceiling: 0 },
    { ...SPAWN, ceiling: 1.5 },
    { kind: "role.send", admissionId: ADMISSION, agentId: "../escape", promptFile: PROMPT },
    { kind: "role.stop", agentId: "" },
    { kind: "role.nothing" },
    "role.list",
  ]
  expect(refused.filter(isRoleRequestPayload)).toEqual([])
})

test("an agent spec is held to exactly the fields a role's type may set", () => {
  expect(isRoleAgentSpec(SPEC)).toBe(true)
  expect(isRoleAgentSpec({ ...SPEC, memory: "user" })).toBe(false)
  expect(isRoleAgentSpec({ ...SPEC, isolation: "worktree" })).toBe(false)
  const { tools: _tools, ...toolless } = SPEC
  expect(isRoleAgentSpec(toolless)).toBe(false)
  expect(isRoleAgentSpec({ ...SPEC, omitClaudeMd: false })).toBe(false)
})

test("a mod's answer is read with its handler left aside, and any other shape is no answer", () => {
  const handledBy = "makina-mod"
  expect(parseRoleAnswer({ handledBy, outcome: "full" })).toEqual({ outcome: "full" })
  expect(parseRoleAnswer({ handledBy, outcome: "spawned", agentId: AGENT, model: "m" })).toEqual({
    outcome: "spawned",
    agentId: AGENT,
    model: "m",
  })
  expect(parseRoleAnswer({ handledBy, outcome: "stopped", status: null })).toEqual({
    outcome: "stopped",
    status: null,
  })
  const refused = [
    null,
    { handledBy, outcome: "logged" },
    { handledBy, outcome: "spawned", agentId: "../x", model: "m" },
    { handledBy, outcome: "stopped", status: "gone" },
    { handledBy, outcome: "unconfirmed", status: null },
    { handledBy, outcome: "full", extra: 1 },
    { handledBy, outcome: "listed", agents: [{ id: AGENT }], omitted: 0 },
    { handledBy, outcome: "listed", agents: [], omitted: -1 },
  ]
  expect(refused.map(parseRoleAnswer).filter((answer) => answer !== undefined)).toEqual([])
})

test("a denied answer states the session's stop as its kind or states none, which an older mod's answer does, and any other kind is no answer", () => {
  const reason = "the session was stopped and nobody has sent input since"
  expect(parseRoleAnswer({ outcome: "denied", reason })).toEqual({ outcome: "denied", reason })
  expect(parseRoleAnswer({ outcome: "denied", reason, kind: "session-stopped" })).toEqual({
    outcome: "denied",
    reason,
    kind: "session-stopped",
  })
  const refused = [
    { outcome: "denied", reason, kind: "other" },
    { outcome: "denied", reason, kind: null },
    { outcome: "denied", kind: "session-stopped" },
    { outcome: "denied", reason, kind: "session-stopped", extra: 1 },
    { outcome: "failed", reason, kind: "session-stopped" },
  ]
  expect(refused.map(parseRoleAnswer).filter((answer) => answer !== undefined)).toEqual([])
})

test("a role event is held to its bounds: a part within its total, a turn end in the host's words", () => {
  expect(isRoleWireEvent(part({}))).toBe(true)
  expect(isRoleWireEvent(END)).toBe(true)
  expect(isRoleWireEvent({ ...END, admissionId: null, usage: null, unread: "denied" })).toBe(true)
  const refused = [
    part({ index: 1 }),
    part({ total: 0 }),
    part({ total: MAX_ROLE_REPLY_PARTS + 1 }),
    part({ text: "x".repeat(ROLE_REPLY_PART_UNITS + 1) }),
    { ...part({}), extra: 1 },
    { ...END, reason: "stopped" },
    { ...END, units: -1 },
    { ...END, turnId: "" },
    { ...END, usage: { input: 1 } },
    { kind: "other" },
  ]
  expect(refused.filter(isRoleWireEvent)).toEqual([])
})

test("the probe's requests take exactly their fields", () => {
  expect(isRoleRequestPayload({ kind: "role.host" })).toBe(true)
  expect(isRoleRequestPayload({ kind: "role.host", extra: 1 })).toBe(false)
  expect(isRoleRequestPayload({ kind: "role.refusals", agentId: AGENT })).toBe(true)
  expect(isRoleRequestPayload({ kind: "role.refusals", agentId: "../escape" })).toBe(false)
  expect(parseRoleAnswer({ outcome: "refusals", count: 2 })).toEqual({
    outcome: "refusals",
    count: 2,
  })
  expect(parseRoleAnswer({ outcome: "refusals", count: -1 })).toBeUndefined()
  expect(parseRoleAnswer({ outcome: "host", release: null })).toEqual({
    outcome: "host",
    release: null,
  })
  expect(parseRoleAnswer({ outcome: "host", release: 2 })).toBeUndefined()
})

test("a turn end's transcript must be an absolute path or null", () => {
  const end = {
    kind: "end",
    admissionId: null,
    agentId: AGENT,
    turnId: "t",
    reason: "error",
    units: 0,
    usage: null,
    unread: null,
  }
  expect(isRoleWireEvent({ ...end, transcript: null })).toBe(true)
  expect(isRoleWireEvent({ ...end, transcript: "/a/b.jsonl" })).toBe(true)
  expect(isRoleWireEvent({ ...end, transcript: "relative.jsonl" })).toBe(false)
  expect(isRoleWireEvent(end)).toBe(false)
})
