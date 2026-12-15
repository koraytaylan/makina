import { expect, test } from "bun:test"
import { chmod, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { buildDirectory } from "../src/execution.ts"
import { PATH_KEY } from "../src/externalKeys.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { cargoShimPath } from "../src/roleCargo.ts"
import { initTestRepository, scratchDirectories, sh } from "./execution.ts"

const scratch = scratchDirectories("role-cargo-")

/** A script its owner can run. */
const RUNNABLE_MODE = 0o700

/** A repository with a linked worktree, a shim homed in the first, and a fake `cargo` that reports what it got. */
async function roamingRole() {
  const home = await realpath(await scratch())
  await initTestRepository(home)
  await sh(home, "git commit --allow-empty -q -m start")
  const visited = join(await realpath(await scratch()), "visited")
  await sh(home, `git worktree add -q ${visited}`)
  const tools = await scratch()
  const fake = join(tools, "cargo")
  await writeFile(
    fake,
    '#!/bin/sh\nprintf "%s|%s|%s|%s" "$CARGO_TARGET_DIR" "$CARGO_BUILD_TARGET_DIR" "$*" "$PATH"\n',
  )
  await chmod(fake, RUNNABLE_MODE)
  const inherited = `${tools}:${hostEnvironment()[PATH_KEY]}`
  const path = await cargoShimPath(home, inherited)
  const run = async (directory: string, words: string) => {
    const { output } = await sh(
      directory,
      `PATH='${path}' CARGO_TARGET_DIR=role-target cargo ${words}`,
    )
    const [target, buildTarget, seen, searched] = output.trim().split("|")
    return { target, buildTarget, seen, searched }
  }
  return { home, visited, inherited, run }
}

test("a role's own checkout keeps its target and a visited one gets its own", async () => {
  const { home, visited, run } = await roamingRole()
  expect(await run(home, "test")).toMatchObject({ target: "role-target", seen: "test" })
  const { target, buildTarget, seen } = await run(visited, "test --workspace")
  expect(target).toStartWith(`${buildDirectory(home)}/checkouts/`)
  expect(buildTarget).toBe(target)
  expect(seen).toBe("test --workspace")
})

test("two visited checkouts never share a target", async () => {
  const { home, visited, run } = await roamingRole()
  const other = `${visited}-other`
  await sh(home, `git worktree add -q ${other}`)
  const [first, second] = await Promise.all([run(visited, "test"), run(other, "test")])
  expect(first.target).not.toBe(second.target)
})

test("a manifest path names the checkout, in either spelling, and a program's arguments do not", async () => {
  const { home, visited, run } = await roamingRole()
  const manifest = join(visited, "Cargo.toml")
  const { target } = await run(visited, "test")
  expect((await run(home, `test --manifest-path ${manifest}`)).target).toBe(target)
  expect((await run(home, `test --manifest-path=${manifest}`)).target).toBe(target)
  expect((await run(home, `run -- --manifest-path ${manifest}`)).target).toBe("role-target")
})

test("outside any repository cargo runs untouched", async () => {
  const { run } = await roamingRole()
  expect((await run(await scratch(), "--version")).target).toBe("role-target")
})

test("a cargo the build starts is the real one", async () => {
  const { home, inherited, run } = await roamingRole()
  expect((await run(home, "test")).searched).toBe(inherited)
})

test("a tool prepending an entry ahead of the cargo shim does not recurse", async () => {
  const { home, visited, inherited } = await roamingRole()
  const path = await cargoShimPath(home, inherited)
  const prepended = `${await scratch()}:${path}`
  const { output, code } = await sh(
    visited,
    `PATH='${prepended}' CARGO_TARGET_DIR=role-target cargo test`,
  )
  expect(code).toBe(0)
  const [target, , seen, searched] = output.trim().split("|")
  expect(target).toStartWith(`${buildDirectory(home)}/checkouts/`)
  expect(seen).toBe("test")
  expect(searched).toBe(`${prepended.split(":")[0]}:${inherited}`)
})
