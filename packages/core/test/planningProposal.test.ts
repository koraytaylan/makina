import { expect, test } from "bun:test"
import { MAX_ROLE_SUMMARY_CHARACTERS } from "../src/excerpt.ts"
import { discoveryCorrectionPrompt, discoveryPrompt } from "../src/planningPrompts.ts"
import {
  declaresRejection,
  MAX_PROPOSED_OBJECTIVE_CHARACTERS,
  MAX_PROPOSED_PLANS,
  parseDiscoveryProposal,
  proposalFormatIssue,
} from "../src/planningProposal.ts"
import {
  MAX_DECISION_HEADER_CHARACTERS,
  MAX_DECISION_OPTIONS,
  MAX_PLANNING_DECISIONS,
  MIN_DECISION_OPTIONS,
} from "../src/planningQuestion.ts"

const plans = [
  { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
  { slug: "math-ui", objective: "Display the sum", dependsOn: ["math-core", "0007-shared"] },
]
const decision = {
  question: "Which integer width?",
  header: "Width",
  options: ["32-bit", "64-bit"],
  recommended: 1,
}

/** The snake_case spelling of `dependsOn`, which a brief may not carry. */
const SNAKE_CASE_DEPENDS_ON = "depends_on"

function reply(fields: Record<string, unknown>): string {
  return JSON.stringify({ slug: "math-tools", plans, decisions: [], ...fields })
}

test("a valid proposal parses with its slug, unnumbered plans and decisions", () => {
  expect(
    parseDiscoveryProposal(`Proposal:\n\`\`\`json\n${reply({ decisions: [decision] })}\n\`\`\``),
  ).toEqual({
    kind: "proposal",
    slug: "math-tools",
    plans,
    decisions: [decision],
  })
})

test("a rejected goal parses as a decline with its reason", () => {
  expect(parseDiscoveryProposal(JSON.stringify({ rejected: "already implemented" }))).toEqual({
    kind: "rejected",
    reason: "already implemented",
  })
  expect(() => parseDiscoveryProposal(JSON.stringify({ rejected: " " }))).toThrow(
    "rejected must be a nonempty reason",
  )
})

test("a reply that is not exactly one JSON object fails closed", () => {
  for (const text of ["no json here", `${reply({})}\n${reply({})}`, "[1, 2]", "{ broken"]) {
    expect(() => parseDiscoveryProposal(text)).toThrow(
      "discovery reply is not exactly one JSON object",
    )
  }
})

test("too many decisions, too few or too many options and a long header fail closed", () => {
  const cases: [Record<string, unknown>, string][] = [
    [
      { decisions: Array.from({ length: MAX_PLANNING_DECISIONS + 1 }, () => decision) },
      `decisions must list at most ${MAX_PLANNING_DECISIONS} entries`,
    ],
    [
      { decisions: [{ ...decision, options: ["only"], recommended: 0 }] },
      `options must list ${MIN_DECISION_OPTIONS} to ${MAX_DECISION_OPTIONS} labels`,
    ],
    [
      {
        decisions: [
          {
            ...decision,
            options: Array.from({ length: MAX_DECISION_OPTIONS + 1 }, (_, i) => `o${i}`),
          },
        ],
      },
      `options must list ${MIN_DECISION_OPTIONS} to ${MAX_DECISION_OPTIONS} labels`,
    ],
    [
      { decisions: [{ ...decision, header: "h".repeat(MAX_DECISION_HEADER_CHARACTERS + 1) }] },
      `decision 1 header must be at most ${MAX_DECISION_HEADER_CHARACTERS} characters`,
    ],
    [{ decisions: [{ ...decision, recommended: 2 }] }, "recommended must index one of its options"],
    [{ decisions: [{ ...decision, options: ["a", "a"] }] }, "options must not repeat a label"],
    [{ decisions: [{ ...decision, extra: true }] }, "decision 1 has unknown key(s) extra"],
    [{ decisions: "none" }, "decisions must be an array"],
  ]
  for (const [fields, message] of cases) {
    expect(() => parseDiscoveryProposal(reply(fields))).toThrow("discovery proposal is invalid: ")
    expect(() => parseDiscoveryProposal(reply(fields))).toThrow(message)
  }
})

test("a header counts characters, not UTF-16 units", () => {
  const header = "é".repeat(MAX_DECISION_HEADER_CHARACTERS)
  const parsed = parseDiscoveryProposal(reply({ decisions: [{ ...decision, header }] }))
  expect(parsed.kind === "proposal" && parsed.decisions[0]?.header).toBe(header)
})

test("an invalid slug, plan list or unknown key fails closed", () => {
  expect(() => parseDiscoveryProposal(reply({ slug: "Not A Slug" }))).toThrow(
    "planning slug must contain one to three lowercase hyphen-separated words",
  )
  expect(() => parseDiscoveryProposal(reply({ plans: [] }))).toThrow(
    "at least one plan is required",
  )
  expect(() =>
    parseDiscoveryProposal(reply({ plans: [plans[0], { ...plans[0], dependsOn: [] }] })),
  ).toThrow("plan math-core: plan slugs must be unique")
  expect(() =>
    parseDiscoveryProposal(
      reply({
        plans: [
          { slug: "a", objective: "A", dependsOn: ["b"] },
          { slug: "b", objective: "B", dependsOn: ["a"] },
        ],
      }),
    ),
  ).toThrow("cyclic plan dependencies")
  expect(() => parseDiscoveryProposal(reply({ notes: "x" }))).toThrow(
    "discovery proposal has unknown key(s) notes",
  )
})

test("a plan brief with an unknown key, too many plans or a long objective fails closed", () => {
  expect(() =>
    parseDiscoveryProposal(reply({ plans: [{ ...plans[0], [SNAKE_CASE_DEPENDS_ON]: ["other"] }] })),
  ).toThrow("plan 1 has unknown key(s) depends_on")
  const many = Array.from({ length: MAX_PROPOSED_PLANS + 1 }, (_, index) => ({
    slug: `plan-${index}`,
    objective: "Scope",
    dependsOn: [],
  }))
  expect(() => parseDiscoveryProposal(reply({ plans: many }))).toThrow(
    `plans must list at most ${MAX_PROPOSED_PLANS} entries`,
  )
  expect(parseDiscoveryProposal(reply({ plans: many.slice(1) }))).toMatchObject({
    kind: "proposal",
  })
  const objective = "x".repeat(MAX_PROPOSED_OBJECTIVE_CHARACTERS + 1)
  expect(() => parseDiscoveryProposal(reply({ plans: [{ ...plans[0], objective }] }))).toThrow(
    `plan math-core objective must be at most ${MAX_PROPOSED_OBJECTIVE_CHARACTERS} characters`,
  )
})

test("the default discovery prompt is byte-identical to the prose request, and only the structured format appends its contract", () => {
  const pending = [{ branch: "plans/x", plans: [plans[0]] }]
  const prose = discoveryPrompt("Build math", pending)
  expect(discoveryPrompt("Build math", pending, {})).toBe(prose)
  expect(
    prose.endsWith(
      "Do not author task packets, review every implementation detail, edit files, commit, delegate, or implement.",
    ),
  ).toBe(true)
  const structured = discoveryPrompt("Build math", pending, { format: "structured" })
  expect(structured.startsWith(`${prose}\n`)).toBe(true)
  expect(structured).toContain('"decisions":[]')
  expect(structured).toContain(`at most ${MAX_PLANNING_DECISIONS} decisions`)
  expect(prose).not.toContain('"decisions"')
})

test("only the structured discovery names the pending branches with no reviewed head", () => {
  const pending = [{ branch: "plans/x", plans: [plans[0]] }]
  const unreviewed = ["plans/x"]
  const rule = 'The pending branches ["plans/x"] have no reviewed head'
  expect(discoveryPrompt("Build math", pending, { unreviewed })).toBe(
    discoveryPrompt("Build math", pending),
  )
  expect(discoveryPrompt("Build math", pending, { format: "structured" })).not.toContain(rule)
  expect(discoveryPrompt("Build math", pending, { format: "structured", unreviewed })).toContain(
    rule,
  )
})

test("a discovery correction names the refusal and the contract, and bounds a long refusal", () => {
  const correction = discoveryCorrectionPrompt("decision 1 header is too long")
  expect(correction).toContain("your reply was refused: decision 1 header is too long")
  expect(correction).toContain('"decisions":[')
  expect(
    discoveryCorrectionPrompt("x".repeat(MAX_ROLE_SUMMARY_CHARACTERS * 2)).length,
  ).toBeLessThan(MAX_ROLE_SUMMARY_CHARACTERS * 2)
})

test("a declared rejection is seen in any top-level object, and only a meaningful one counts", () => {
  expect(declaresRejection('{"rejected":"duplicate","notes":"x"}')).toBe(true)
  expect(declaresRejection('Prose {"rejected":"no"} and {"slug":"x"}')).toBe(true)
  expect(declaresRejection('{"rejected":null,"slug":"x"}')).toBe(false)
  expect(declaresRejection("prose")).toBe(false)
})

test("a proposal's format issue is its parse error, and a valid reply has none", () => {
  expect(proposalFormatIssue(reply({}))).toBeUndefined()
  expect(proposalFormatIssue("prose")).toBe("discovery reply is not exactly one JSON object")
})
