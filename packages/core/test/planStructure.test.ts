import { describe, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { SETUP_CHECKS_KEY } from "../src/externalKeys.ts"
import { quotedDataLines } from "../src/intakeText.ts"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { scratchDirectories } from "./execution.ts"
import {
  DONE_WHEN,
  type PacketFile,
  packetBody,
  packetFrontmatter,
  writePlanDirectory,
} from "./planFixture.ts"
import { quotedDigest } from "./quotedFixture.ts"

/** Bytes in a SHA-1 object id, each spelled as two hex digits. */

const scratch = scratchDirectories("makina-plan-test-")

const TASK = (name: string, id: string, overrides: Record<string, string> = {}) => ({
  name,
  frontmatter: packetFrontmatter({ id, ...overrides }, [`src/${id}.rs`]),
  body: DONE_WHEN,
})

/** A minimal authored PLAN.md: authoring validation requires a stated objective. */

const DEFAULT_PLAN = "---\ntoolchains: [bun, git]\nobjective: test the plan\n---\n# scope\n"

/** Write a plan of `tasks`, whose `body` is each packet's `Done when:` proof sentence. */

async function makePlan(
  tasks: readonly PacketFile[],
  extra?: { architecture?: string; plan?: string },
): Promise<string> {
  const planDir = join(await scratch(), "docs", "plans", "0001-test")
  await writePlanDirectory(
    planDir,
    tasks.map((task) => ({ ...task, body: packetBody(task.body) })),
    { architecture: extra?.architecture, plan: extra?.plan ?? DEFAULT_PLAN },
  )
  return planDir
}

/** A directory that can be listed but whose entries cannot be inspected (read without search). */

describe("malformed frontmatter and proof fields", () => {
  test("a comment-only frontmatter block is not a mapping, not invalid YAML", async () => {
    const planDir = await makePlan([{ ...TASK("0101-a.md", "a"), frontmatter: "# comment" }], {
      plan: "---\n# comment\n---\n# scope\n",
    })
    const { issues } = await validatePlan(planDir)
    expect(issues).toEqual(
      expect.arrayContaining([
        "PLAN.md: frontmatter must be a mapping",
        "0101-a.md: frontmatter must be a mapping",
      ]),
    )
    expect(issues.some((issue) => issue.includes("not valid YAML"))).toBe(false)
  })

  test("unparsable frontmatter is still reported as invalid YAML", async () => {
    const planDir = await makePlan([{ ...TASK("0101-a.md", "a"), frontmatter: "id: [a" }], {
      plan: "---\nstatus: [todo\n---\n# scope\n",
    })
    const { issues } = await validatePlan(planDir)
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining("PLAN.md: frontmatter is not valid YAML: "),
        expect.stringContaining("0101-a.md: frontmatter is not valid YAML: "),
      ]),
    )
  })

  test("invalid checks, setup_checks and role are reported separately", async () => {
    const planDir = await makePlan([
      TASK("0101-a.md", "a", { checks: "[]", [SETUP_CHECKS_KEY]: "3", role: "boss" }),
    ])
    const { issues } = await validatePlan(planDir)
    expect(issues.filter((issue) => issue.startsWith("0101-a.md:"))).toEqual([
      "0101-a.md: checks must be a non-empty list of named executable proofs",
      "0101-a.md: setup_checks must be a non-empty list of named executable proofs",
      "0101-a.md: role must be developer or architect",
    ])
  })
})

describe("unknown frontmatter keys", () => {
  test.each(["depend_on", "touch", "check"])(
    "a misspelled task key '%s' is an authoring issue",
    async (key) => {
      const planDir = await makePlan([TASK("0101-a.md", "a", { [key]: "[x]" })])
      const { plan, issues } = await validatePlan(planDir)
      expect(plan).toBeUndefined()
      expect(issues).toEqual([
        expect.stringMatching(new RegExp(`^0101-a\\.md: unknown frontmatter key '${key}'`, "u")),
        "invariant 'INV-1' is declared but no task's Done when proves it",
      ])
    },
  )

  test("a misspelled PLAN.md key is an authoring issue", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      plan: '---\ntoolchains: [bun, git]\nobjective: Prove a\npreflight_check: [{name: p, command: "cargo test"}]\n---\n',
    })
    const { issues } = await validatePlan(planDir)
    expect(issues).toHaveLength(1)
    expect(issues[0]).toStartWith("PLAN.md: unknown frontmatter key 'preflight_check'")
  })

  test("structural loading still accepts an approved plan with an extra key", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a", { owner: "team" })], {
      plan: "---\ntoolchains: [bun, git]\nobjective: Prove a\nnotes: legacy\n---\n",
    })
    expect((await loadPlan(planDir)).tasks[0].id).toBe("a")
    expect((await validatePlan(planDir, { authoring: false })).issues).toEqual([])
  })
})

describe("unknown keys inside proof entries", () => {
  test("a misspelled key inside a PLAN.md proof entry is an authoring issue", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      plan: '---\ntoolchains: [bun, git]\nobjective: Prove a\nchecks: [{name: c, command: "cargo test", scope: integration}]\npreflight_checks: [{name: p, command: "cargo check"}, {name: q, command: "cargo test", timout_ms: 600000}]\nsetup_checks: [{name: s, command: "cargo fetch", input: [Cargo.lock]}]\n---\n',
    })
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toEqual([
      "PLAN.md: preflight_checks[1]: unknown key 'timout_ms' (allowed keys: name, command, scope, inputs, timeout_ms, fix) — a misspelled key silently drops its constraint",
      "PLAN.md: setup_checks[0]: unknown key 'input' (allowed keys: name, command, scope, inputs, timeout_ms, fix) — a misspelled key silently drops its constraint",
    ])
  })

  test("a misspelled key inside a task packet proof entry is an authoring issue", async () => {
    const planDir = await makePlan([
      TASK("0101-a.md", "a", {
        checks: '[{name: t, command: "cargo test -p a", timeout_ms: 1000, inputs: [src/**]}]',
        [SETUP_CHECKS_KEY]: '[{name: s, command: "cargo fetch", scopes: task}]',
      }),
    ])
    const { issues } = await validatePlan(planDir)
    expect(issues.filter((issue) => issue.startsWith("0101-a.md:"))).toEqual([
      "0101-a.md: setup_checks[0]: unknown key 'scopes' (allowed keys: name, command, scope, inputs, timeout_ms, fix) — a misspelled key silently drops its constraint",
    ])
  })

  test("structural loading keeps a proof entry with an extra key loadable", async () => {
    const planDir = await makePlan(
      [TASK("0101-a.md", "a", { checks: '[{name: t, command: "cargo test -p a", note: x}]' })],
      {
        plan: '---\ntoolchains: [bun, git]\nobjective: Prove a\nchecks: [{name: c, command: "cargo test", owner: x}]\n---\n',
      },
    )
    expect((await loadPlan(planDir)).tasks[0].checks?.[0].name).toBe("t")
    expect((await validatePlan(planDir, { authoring: false })).issues).toEqual([])
  })
})

describe("document structure is read from prose, not substrings", () => {
  const architecture = (invariants: string) =>
    `# architecture\n\n${invariants}\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n`
  const row = "| id | invariant |\n|---|---|\n| INV-1 | it works |"

  test.each([
    ["an H3 heading", `### Invariants\n\n${row}`],
    ["a fenced heading", `\`\`\`md\n## Invariants\n\`\`\`\n\n${row}`],
    ["a longer word", `## Invariantsish\n\n${row}`],
  ])("%s does not declare Invariants", async (_label, invariants) => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      architecture: architecture(invariants),
    })
    expect((await validatePlan(planDir)).issues).toContain(
      "ARCHITECTURE.md is missing the '## Invariants' declaration",
    )
  })

  test("invariant rows outside the Invariants section are not declarations", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a", {})], {
      architecture: `${architecture(`## Invariants\n\n${row}`)}\n## Notes\n\n| INV-2 | elsewhere |\n`,
    })
    expect((await validatePlan(planDir)).issues).toEqual([])
  })

  test("a qualified section heading still declares it", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      architecture: architecture(`## Invariants (host-enforced)\n\n${row}`),
    })
    expect((await validatePlan(planDir)).issues).toEqual([])
  })
})

describe("proof-field errors name the authored key", () => {
  test("PLAN.md preflight and setup check errors name their own field", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      plan: '---\npreflight_checks: [{name: "", command: "bun test"}]\nsetup_checks: [{name: s, command: "true"}]\n---\n# Scope\n',
    })
    const { issues } = await validatePlan(planDir)
    expect(issues).toContain("PLAN.md: preflight_checks[0] needs a non-empty name")
    expect(issues).toContain(
      "PLAN.md: setup_checks[0] (s) must prove an outcome, not run a no-op command",
    )
    expect(issues.some((issue) => issue.includes(": checks"))).toBe(false)
  })
})

describe("task body structure ignores fenced examples", () => {
  /** Write one task packet with an exact body under the shared valid frontmatter. */
  async function planWithBody(body: string): Promise<string> {
    const task = TASK("0101-a.md", "a")
    const planDir = await makePlan([task])
    await writeFile(join(planDir, "tasks", task.name), `---\n${task.frontmatter}\n---\n${body}`)
    return planDir
  }

  test("a Done when only inside a fence is missing", async () => {
    const planDir = await planWithBody(
      "# title\n\n**Steps:**\n1. step.\n\n```md\n- **Done when:** `cargo test -p a` passes. [INV-1]\n```\n",
    )
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toContain("0101-a.md: missing a '- **Done when:**' criterion")
  })

  test("a fenced Done when example does not count as a second criterion", async () => {
    const planDir = await planWithBody(
      "# title\n\n**Steps:**\n1. step.\n\n```md\n- **Done when:** example only\n```\n\n- **Done when:** `cargo test -p a` passes and proves the module. [INV-1]\n",
    )
    const { plan, issues } = await validatePlan(planDir)
    expect(issues).toEqual([])
    expect(plan?.tasks[0].doneWhen).toContain("cargo test -p a")
  })

  test("a fenced '# comment' cannot end Steps and hide extra steps", async () => {
    const steps = Array.from({ length: 8 }, (_, index) => `${index + 1}. step.`).join("\n")
    const planDir = await planWithBody(
      `# title\n\n**Steps:**\n\n\`\`\`sh\n# comment\nrun\n\`\`\`\n\n${steps}\n\n- **Done when:** \`cargo test -p a\` passes and proves the module. [INV-1]\n`,
    )
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toContain("task 'a' has 8 numbered steps — more than 6 is too coarse; split it")
  })

  test("Steps only inside a fence are missing", async () => {
    const planDir = await planWithBody(
      "# title\n\n```md\n**Steps:**\n1. step.\n```\n\n- **Done when:** `cargo test -p a` passes and proves the module. [INV-1]\n",
    )
    const { issues } = await validatePlan(planDir)
    expect(issues).toContain("0101-a.md: missing ordered '**Steps:**'")
  })
})

describe("invariant references inside quoted data", () => {
  const Frame = quotedDataLines("TASK", quotedDigest("frame"), {
    body: "mentions [INV-9], which this plan never declares",
  })

  async function planWithBody(extra: string): Promise<string> {
    const planDir = join(await scratch(), "docs", "plans", "0001-test")
    await writePlanDirectory(
      planDir,
      [
        {
          name: "0101-a.md",
          frontmatter: packetFrontmatter({ id: "a" }),
          body: `${packetBody()}\n${extra}\n`,
        },
      ],
      { plan: DEFAULT_PLAN },
    )
    return planDir
  }

  test("an invariant a framed quotation cites is no citation of its task", async () => {
    const { issues } = await validatePlan(await planWithBody(Frame.join("\n")))
    expect(issues).toEqual([])
  })

  test("the same citation outside a frame is still refused", async () => {
    const { issues } = await validatePlan(
      await planWithBody("It mentions [INV-9] in its own words."),
    )
    expect(issues).toEqual([expect.stringContaining("INV-9")])
  })

  test("a frame that nothing closes hides nothing", async () => {
    const { issues } = await validatePlan(await planWithBody(Frame.slice(0, 2).join("\n")))
    expect(issues).toEqual([expect.stringContaining("INV-9")])
  })
})
