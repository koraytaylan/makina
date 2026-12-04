/**
 * The files a GitHub release of makina carries, built from a commit of this checkout into a directory outside it: the
 * packed release as one tarball, its SHA-256, the install script as that commit holds it, and a file naming the tag
 * the release is published under. Nothing is published.
 */
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { refusalOf } from "@makina/core/errorMessage.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { showIfPresent } from "@makina/core/gitTree.ts"
import { runShell } from "@makina/core/runShell.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { CLI_PACKAGE, PACKAGE_MANIFEST, packRelease, readManifest } from "./releasePack.ts"

/** The script people run to install makina, at the root of the checkout. */
const INSTALL_SCRIPT = "install.sh"
/** The packed release, as the install script downloads it. */
const RELEASE_TARBALL = "makina.tar.gz"
/** The tarball's SHA-256 in hexadecimal, which the install script checks the download against. */
const RELEASE_CHECKSUM = `${RELEASE_TARBALL}.sha256`
/** The file naming the tag the assets are published under. */
const RELEASE_TAG = "release-tag"
/** Where the release is packed before it becomes the tarball. */
const PACKAGE_FOLDER = "package"
/** A build number, which makes each push's pre-release its own. */
const BUILD_NUMBER = /^\d+$/u

/** What a release is built for: a pushed version tag, or a numbered build of the development branch. */
type ReleaseRequest =
  | { readonly kind: "tag"; readonly tag: string }
  | { readonly kind: "develop"; readonly build: string }

/** The tag a release is published under and the version it declares. */
interface ReleaseIdentity {
  readonly tag: string
  readonly version: string
}

/**
 * How the release `request` asks for is named, where the commit declares `version`: a version tag must be `v` and
 * that version, and a development build is the pre-release `<version>-dev.<build>`.
 * @throws {Error} A refusal for a tag that names another version, or a build that is no number.
 */
function releaseIdentity(version: string, request: ReleaseRequest): ReleaseIdentity {
  if (request.kind === "tag") {
    if (request.tag !== `v${version}`) {
      throw new Error(
        refusalOf(
          `the tag ${request.tag} does not name the version ${version} that ${join(CLI_PACKAGE, PACKAGE_MANIFEST)} declares; tag that commit v${version}, or commit the new version first`,
        ),
      )
    }
    return { tag: request.tag, version }
  }
  if (!BUILD_NUMBER.test(request.build)) {
    throw new Error(refusalOf(`${request.build} is not a build number`))
  }
  const build = `${version}-dev.${request.build}`
  return { tag: `v${build}`, version: build }
}

/** Packs the release into `target` and turns it into the tarball there. */
async function packTarball(checkout: string, target: string, version: string): Promise<void> {
  await packRelease(checkout, join(target, PACKAGE_FOLDER), version)
  const archived = await runShell(target, `tar -czf ${RELEASE_TARBALL} -C ${PACKAGE_FOLDER} .`)
  if (archived.code !== 0) {
    throw new Error(`could not archive the release: ${archived.output}`)
  }
  await rm(join(target, PACKAGE_FOLDER), { recursive: true, force: true })
}

/**
 * Writes the assets of the release `request` asks for, built from `checkout`'s `HEAD`, into the new directory
 * `target`, which a refused or failed build leaves absent. Returns the release's tag and version.
 * @throws {Error} A refusal for a target that exists, a commit without the install script, a misnamed request, and
 *   everything packRelease refuses.
 */
async function buildReleaseAssets(
  checkout: string,
  target: string,
  request: ReleaseRequest,
): Promise<ReleaseIdentity> {
  if (await pathPresent(target)) {
    throw new Error(refusalOf(`${target} already exists; name a directory that does not exist yet`))
  }
  const manifest = await readManifest(join(checkout, CLI_PACKAGE, PACKAGE_MANIFEST))
  const identity = releaseIdentity(manifest.version ?? "", request)
  const commit = await revParse(checkout, "HEAD")
  const script = await showIfPresent(checkout, commit, INSTALL_SCRIPT)
  if (script === undefined) {
    throw new Error(
      refusalOf(`commit ${commit} holds no ${INSTALL_SCRIPT}, so it cannot be released`),
    )
  }
  try {
    await packTarball(checkout, target, identity.version)
    const digest = sha256Hex(await readFile(join(target, RELEASE_TARBALL)))
    await writeFile(join(target, RELEASE_CHECKSUM), `${digest}\n`)
    await writeFile(join(target, INSTALL_SCRIPT), script)
    await writeFile(join(target, RELEASE_TAG), `${identity.tag}\n`)
  } catch (error) {
    await rm(target, { recursive: true, force: true })
    throw error
  }
  return identity
}

export type { ReleaseRequest }
export {
  buildReleaseAssets,
  INSTALL_SCRIPT,
  RELEASE_CHECKSUM,
  RELEASE_TAG,
  RELEASE_TARBALL,
  releaseIdentity,
}
