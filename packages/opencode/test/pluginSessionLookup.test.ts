import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import { sessionLocation } from "@makina/core/sessions.ts"
import {
  cleanUpPluginFixture,
  EDITED_CONCURRENCY,
  fixture,
  HUNG_LOOKUP_TIMEOUT_MS,
  root,
} from "./pluginTestHarness.ts"

afterEach(cleanUpPluginFixture)

test("config tool edits the session's checkout root when root is omitted", async () => {
  const config = await fixture()
  await mkdir(join(root, "src"))
  const written = JSON.parse(
    (await config({ action: "set", values: { concurrency: EDITED_CONCURRENCY } }, "nested-session"))
      .content,
  ) as { ok: boolean }
  expect(written.ok).toBe(true)
  expect(await readFile(join(root, ".makina/factory.toml"), "utf8")).toContain(
    `concurrency = ${EDITED_CONCURRENCY}`,
  )
  const read = JSON.parse((await config({ action: "get" }, "nested-session")).content) as {
    exists: boolean
    config: { concurrency: number }
  }
  expect(read.exists).toBe(true)
  expect(read.config.concurrency).toBe(EDITED_CONCURRENCY)
})

test("config tool reports an existing empty factory.toml as present with default settings", async () => {
  const config = await fixture()
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina/factory.toml"), "")
  const read = JSON.parse((await config({ action: "get", root })).content) as {
    ok: boolean
    exists: boolean
    config: unknown
  }
  expect(read).toEqual({ ok: true, exists: true, config: parseFactoryConfig("") })
  await rm(join(root, ".makina/factory.toml"))
  const missing = JSON.parse((await config({ action: "get", root })).content) as {
    exists: boolean
  }
  expect(missing.exists).toBe(false)
})

test("config tool refuses a subdirectory root instead of writing a config nothing reads", async () => {
  const config = await fixture()
  const nested = join(root, "src")
  await mkdir(nested)
  const results = await Promise.all(
    ["get", "set"].map(
      async (action) =>
        JSON.parse((await config({ action, root: nested, values: {} })).content) as {
          ok: boolean
          error: string
        },
    ),
  )
  for (const result of results) {
    expect(result.ok).toBe(false)
    expect(result.error).toContain(`use ${root}`)
  }
  expect(await Bun.file(join(nested, ".makina/factory.toml")).exists()).toBe(false)
})

test("config tool reports a root it cannot resolve instead of refusing it as another repository", async () => {
  const config = await fixture()
  const loop = join(root, "..", `${basename(root)}-loop`)
  await mkdir(loop)
  try {
    await symlink(join(loop, "b"), join(loop, "a"))
    await symlink(join(loop, "a"), join(loop, "b"))
    const result = JSON.parse(
      (await config({ action: "set", root: join(loop, "a"), values: { concurrency: 2 } })).content,
    ) as { ok: boolean; error: string }
    expect(result.ok).toBe(false)
    expect(result.error).toContain("ELOOP")
    expect(result.error).not.toContain("is not this session's repository root")
  } finally {
    await rm(loop, { recursive: true, force: true })
  }
})

test("config tool refuses another repository's root and a non-Git session", async () => {
  const config = await fixture()
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const other = await mkdtemp(join(fixtureScratchRoot(), "makina-plugin-other-"))
  const outside = join(root, "..", `${basename(root)}-outside`)
  await mkdir(outside)
  try {
    await gitOk(other, ["init", "-q", "-b", "main"])
    const foreign = JSON.parse(
      (await config({ action: "set", root: other, values: { concurrency: 2 } })).content,
    ) as { ok: boolean; error: string }
    expect(foreign.ok).toBe(false)
    expect(foreign.error).toContain("is not this session's repository root")
    expect(await Bun.file(join(other, ".makina/factory.toml")).exists()).toBe(false)
    const unbound = JSON.parse((await config({ action: "get" }, "outside-session")).content) as {
      ok: boolean
      error: string
    }
    expect(unbound.ok).toBe(false)
    // The single documented refusal every command shares, without a tool-specific variant.
    expect(unbound.error).toBe(`refused: ${outside} is not a git repository`)
  } finally {
    await rm(other, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test("a hung host session lookup refuses with a timeout instead of hanging the command", async () => {
  let cancelled = false
  const api = {
    get: (_input: unknown, options?: { signal?: AbortSignal }) => {
      options?.signal?.addEventListener("abort", () => {
        cancelled = true
      })
      return new Promise<never>(() => undefined)
    },
  }
  await expect(
    sessionLocation(api as never, "test-session", undefined, HUNG_LOOKUP_TIMEOUT_MS),
  ).rejects.toThrow("host session lookup timed out")
  expect(cancelled).toBe(true)
})

test("a session lookup honours caller cancellation and reads the neutral directory", async () => {
  const caller = new AbortController()
  caller.abort()
  const never = { get: () => new Promise<never>(() => undefined) }
  await expect(sessionLocation(never as never, "test-session", caller.signal)).rejects.toThrow(
    "interrupted",
  )
  const resolved = await sessionLocation(
    { get: () => Promise.resolve({ directory: "/checkout/a" }) } as never,
    "test-session",
  )
  expect(resolved).toBe("/checkout/a")
  await expect(
    sessionLocation({ get: () => Promise.resolve({}) } as never, "test-session"),
  ).rejects.toThrow("cannot determine the session's repository directory")
})
