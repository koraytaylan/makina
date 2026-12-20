import { expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import { TOOLCHAIN_HOMES, toolchainFacts } from "@makina/core/toolchains.ts"
import { programStub } from "./programStub.ts"

/** A home holding the program `homeTool` and a `PATH` of it and of a program `systemTool` outside the home. */
async function machine(): Promise<{ variables: Record<string, string> }> {
  const homeBin = await realpath(await programStub("home-tool", "exit 0"))
  const systemBin = await realpath(await programStub("system-tool", "exit 0"))
  const home = dirname(homeBin)
  return {
    variables: Object.fromEntries([
      ["HOME", home],
      ["PATH", [homeBin, systemBin].join(":")],
    ]),
  }
}

test("the facts name a declared toolchain no program resolves", async () => {
  const { variables } = await machine()
  const facts = await toolchainFacts(
    { toolchains: ["home-tool", "no-such-tool"], commands: [] },
    variables,
  )
  expect(facts).toEqual({ unresolved: ["no-such-tool"], undeclared: [] })
})

test("the facts name each undeclared program installed under the home, with the first check that runs it", async () => {
  const { variables } = await machine()
  const commands = [
    { name: "first", command: "home-tool one && system-tool two" },
    { name: "second", command: "home-tool three" },
  ]
  const facts = await toolchainFacts({ toolchains: [], commands }, variables)
  expect(facts).toEqual({
    unresolved: [],
    undeclared: [{ program: "home-tool", check: "first" }],
  })
  const declared = await toolchainFacts({ toolchains: ["home-tool"], commands }, variables)
  expect(declared.undeclared).toEqual([])
})

test("toolchain checks distinguish quoted commands from arguments and comments", async () => {
  const { variables } = await machine()
  const commands = [
    { name: "text", command: "echo 'x; home-tool run' # comment; home-tool" },
    { name: "check", command: 'if ! system-tool; then true; else "home-tool"; fi' },
  ]
  expect(await toolchainFacts({ toolchains: [], commands }, variables)).toEqual({
    unresolved: [],
    undeclared: [{ program: "home-tool", check: "check" }],
  })
})

test("TOOLCHAIN_HOMES binds platform Go cache and dedicated uv/pip/pnpm cache directories", () => {
  const homes = new Map(TOOLCHAIN_HOMES)
  let expectedGoCache = join(".cache", "go-build")
  if (process.platform === "darwin") {
    expectedGoCache = join("Library", "Caches", "go-build")
  }
  expect(homes.get("GOCACHE")).toBe(expectedGoCache)
  expect(homes.get("UV_CACHE_DIR")).toBe(join(".cache", "uv"))
  expect(homes.get("UV_PYTHON_INSTALL_DIR")).toBe(join(".local", "share", "uv"))
  expect(homes.get("PIP_CACHE_DIR")).toBeDefined()
  expect(homes.get("PNPM_HOME")).toBeDefined()
  expect(homes.get("npm_config_store_dir")).toBeDefined()
})
