import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { canonicalPath } from "../src/fsCanonicalPath.ts"
import { hostRefusal, unsupportedHostRefusal, windowsDriveRefusal } from "../src/hostSupport.ts"
import { scratchDirectories } from "./execution.ts"

const fixture = scratchDirectories("makina-host-support-")

/** A WSL 2 mount table: the Linux root, a Windows drive, and a Linux disk mounted inside that drive. */
const WSL_MOUNTS = [
  "/dev/sdc / ext4 rw,relatime 0 0",
  "C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:;uid=1000 0 0",
  "/dev/sdd /mnt/c/linux\\040disk ext4 rw,relatime 0 0",
  "tmpfs /mnt/wsl tmpfs rw,relatime 0 0",
  "",
].join("\n")

test("makina runs on Linux, under WSL and on macOS", () => {
  expect(unsupportedHostRefusal("linux")).toBeUndefined()
  expect(unsupportedHostRefusal("wsl")).toBeUndefined()
  expect(unsupportedHostRefusal("macos")).toBeUndefined()
})

test("Windows itself is refused with the way to run makina there", () => {
  expect(unsupportedHostRefusal("windows")).toBe(
    "refused: makina does not run on Windows itself, because its sandbox, its process control and its private files need Linux or macOS — install WSL 2 (wsl --install), then run OpenCode or Claude Code inside it with the repository in the Linux filesystem",
  )
})

test("any other system is refused by name of what makina runs on", () => {
  expect(unsupportedHostRefusal("other")).toBe(
    "refused: makina runs on Linux, on macOS and on Windows under WSL 2, and this system is none of them",
  )
})

test("a repository on a Windows drive is refused, naming the drive's mount and where to clone instead", () => {
  expect(windowsDriveRefusal("/mnt/c/Users/you/repo", WSL_MOUNTS)).toBe(
    "refused: /mnt/c/Users/you/repo is on a Windows drive mounted into WSL (/mnt/c), which keeps no file permissions, so a run's private state would not be private there, and where Git is slow — clone the repository into the Linux filesystem (for example under ~/) and run makina there",
  )
  expect(windowsDriveRefusal("/mnt/c", WSL_MOUNTS)).toContain("(/mnt/c)")
})

test("a WSL 1 drive is refused like a WSL 2 one", () => {
  const table = "rootfs / lxfs rw,noatime 0 0\nC: /mnt/c drvfs rw,noatime,uid=1000 0 0\n"
  expect(windowsDriveRefusal("/mnt/c/repo", table)).toContain("is on a Windows drive")
})

test("a repository in the Linux filesystem is not refused, whatever else is mounted", () => {
  expect(windowsDriveRefusal("/home/you/repo", WSL_MOUNTS)).toBeUndefined()
  expect(windowsDriveRefusal("/mnt/wsl/repo", WSL_MOUNTS)).toBeUndefined()
  // A path that only begins like the drive's mount point lies outside it.
  expect(windowsDriveRefusal("/mnt/cache/repo", WSL_MOUNTS)).toBeUndefined()
})

test("the longest mount point decides, and an escaped space in it is read back", () => {
  expect(windowsDriveRefusal("/mnt/c/linux disk/repo", WSL_MOUNTS)).toBeUndefined()
})

test("a later mount at the same point covers an earlier one", () => {
  const covered = "C: /mnt/c drvfs rw 0 0\n/dev/sdd /mnt/c ext4 rw 0 0\n"
  expect(windowsDriveRefusal("/mnt/c/repo", covered)).toBeUndefined()
  const exposed = "/dev/sdd /mnt/c ext4 rw 0 0\nC: /mnt/c drvfs rw 0 0\n"
  expect(windowsDriveRefusal("/mnt/c/repo", exposed)).toContain("is on a Windows drive")
})

test("a mount table with a malformed line and no mount of the path refuses nothing", () => {
  expect(windowsDriveRefusal("/home/you/repo", "garbage\n\n")).toBeUndefined()
})

test("outside WSL no mount table is read, so Linux and macOS work wherever the repository lies", async () => {
  expect(await hostRefusal("/mnt/c/repo", "linux", "/nonexistent/mounts")).toBeUndefined()
  expect(await hostRefusal("/mnt/c/repo", "macos", "/nonexistent/mounts")).toBeUndefined()
})

test("an unsupported system is refused before any repository is looked at", async () => {
  expect(await hostRefusal("/anywhere", "windows", "/nonexistent/mounts")).toBe(
    unsupportedHostRefusal("windows"),
  )
})

test("under WSL the repository's real location decides, through a link into a Windows drive too", async () => {
  const directory = await canonicalPath(await fixture())
  const drive = join(directory, "drive")
  await mkdir(join(drive, "repo"), { recursive: true })
  const table = join(directory, "mounts")
  await writeFile(table, `/dev/sdc / ext4 rw 0 0\nC: ${drive} 9p rw 0 0\n`)
  expect(await hostRefusal(join(drive, "repo"), "wsl", table)).toContain(
    `${join(drive, "repo")} is on a Windows drive mounted into WSL (${drive})`,
  )
  expect(await hostRefusal(directory, "wsl", table)).toBeUndefined()
})

test("under WSL a mount table that cannot be read refuses, since the drive is unknown", async () => {
  const directory = await fixture()
  const missing = join(directory, "mounts")
  expect(await hostRefusal(directory, "wsl", missing)).toBe(
    `refused: ${missing} could not be read, so makina cannot tell whether ${directory} lies on a Windows drive, where it does not work`,
  )
})
