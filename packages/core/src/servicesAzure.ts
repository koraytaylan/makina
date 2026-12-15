/**
 * The Azure DevOps forge and work source of the factory settings: where the collection, project and
 * repository are, from the settings or from a remote on Azure DevOps Services, and the token read from
 * the environment. `packages/core/src/services.ts` builds them through these.
 */
import { asRefusal } from "./errorMessage.ts"
import { azureForge } from "./forgeAzure.ts"
import { remoteFetchUrl } from "./gitRemote.ts"
import {
  type AzureLocation,
  azureLocation,
  parseRemoteUrl,
  type RemoteRepository,
} from "./remoteRepository.ts"
import { configuredToken, tokenAccess } from "./serviceCredential.ts"
import type { ResolvedForge, ResolvedTracker, ServiceInputs } from "./services.ts"
import { azureSource } from "./sourceAzure.ts"
import type { AzureSettings, SourceSettings } from "./types.ts"
import { trackerDestination } from "./workSource.ts"

/** The Azure DevOps settings a location is made of, each as the settings or the remote named it. */
interface AzurePlace {
  readonly apiUrl: string | undefined
  readonly project: string | undefined
  readonly repository: string | undefined
}

/**
 * Where the Azure DevOps collection, project and repository are: each setting that names one, else the
 * remote's own address when its host is Azure DevOps Services. A remote's collection is used only when
 * the settings' `api_url` is that collection or absent, so one collection's project is never asked of
 * another.
 */
function azurePlace(settings: AzureSettings, remote: RemoteRepository | undefined): AzurePlace {
  let located: AzureLocation | undefined
  if (remote !== undefined) {
    located = azureLocation(remote)
  }
  if (
    settings.apiUrl !== undefined &&
    located !== undefined &&
    located.apiUrl.toLowerCase() !== settings.apiUrl.toLowerCase()
  ) {
    located = undefined
  }
  return {
    apiUrl: settings.apiUrl ?? located?.apiUrl,
    project: settings.project ?? located?.project,
    repository: settings.repository ?? located?.repository,
  }
}

/** The names, among `needed`, whose value is absent. */
function absentSettings(needed: readonly (readonly [string, string | undefined])[]): string[] {
  return needed.filter(([, value]) => value === undefined).map(([name]) => name)
}

/** The refusal of a remote that supplies none of the Azure DevOps settings `missing` names. */
function missingAzureSettings(remoteName: string, missing: readonly string[]): Error {
  return new Error(
    asRefusal(
      `the remote ${remoteName} is not an Azure DevOps Services address that names the location, so factory.toml must set ${missing.join(", ")}`,
    ),
  )
}

/**
 * The Azure DevOps repository the settings or remote name, before reading its token.
 * @throws {Error} A refusal when there is no `[azure]` table or a location is unnamed.
 */
function azureDeliveryForge(
  inputs: ServiceInputs,
  remoteName: string,
  remote: RemoteRepository | undefined,
): ResolvedForge {
  const { config, limits } = inputs
  const settings = config.azure
  if (settings === undefined) {
    throw new Error(
      asRefusal(
        `the remote ${remoteName} is on Azure DevOps, but factory.toml has no [azure] table to reach it with`,
      ),
    )
  }
  const { apiUrl, project, repository } = azurePlace(settings, remote)
  if (apiUrl === undefined || project === undefined || repository === undefined) {
    const needed = [
      ["azure.api_url", apiUrl],
      ["azure.project", project],
      ["azure.repository", repository],
    ] as const
    throw missingAzureSettings(remoteName, absentSettings(needed))
  }
  return {
    apiUrl,
    path: [project, repository],
    connect: async () => {
      const token = await configuredToken("azure", settings, apiUrl, tokenAccess(inputs))
      return azureForge({ apiUrl, project, repository, token }, settings.reviewers, limits)
    },
  }
}

/**
 * The collection and project an Azure Boards source reads: the settings' own, else those of the
 * remote's address, which the repository's name is not needed for.
 */
async function azureSourceLocation(
  inputs: ServiceInputs,
  settings: AzureSettings,
  remoteName: string,
): Promise<{ readonly apiUrl: string; readonly project: string }> {
  let place = azurePlace(settings, undefined)
  if (place.apiUrl === undefined || place.project === undefined) {
    const remote = parseRemoteUrl(await remoteFetchUrl(inputs.root, remoteName))
    place = azurePlace(settings, remote)
  }
  const { apiUrl, project } = place
  if (apiUrl === undefined || project === undefined) {
    const needed = [
      ["azure.api_url", apiUrl],
      ["azure.project", project],
    ] as const
    throw missingAzureSettings(remoteName, absentSettings(needed))
  }
  return { apiUrl, project }
}

/**
 * Resolve the Azure Boards collection and project before the token is read.
 * @param remoteName The remote a source whose settings name no location reads it from.
 * @throws {Error} A refusal when there is no `[azure]` table, or the location is unnamed.
 */
async function azureWorkSource(
  inputs: ServiceInputs,
  source: Extract<SourceSettings, { kind: "azure" }>,
  remoteName: string,
): Promise<ResolvedTracker> {
  const { config, limits } = inputs
  const settings = config.azure
  if (settings === undefined) {
    throw new Error(asRefusal("factory.toml: source.kind 'azure' needs a [azure] table"))
  }
  const location = await azureSourceLocation(inputs, settings, remoteName)
  return {
    target: trackerDestination("azure", location.apiUrl, location.project),
    connect: async () => {
      const token = await configuredToken("azure", settings, location.apiUrl, tokenAccess(inputs))
      return azureSource({ ...location, token }, source, limits)
    },
  }
}

export { azureDeliveryForge, azureWorkSource }
