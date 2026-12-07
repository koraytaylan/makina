/** What the Azure Boards source tests share: a fake service, a source over it and the work items they name. */
import type { AzureSourceSettings } from "../src/sourceAzure.ts"
import { azureSource } from "../src/sourceAzure.ts"
import type { WorkItem } from "../src/workSource.ts"
import {
  FAKE_AZURE_BOARDS_LIMITS,
  type FakeAzureBoards,
  withFakeAzureBoards,
} from "./fakeAzureBoards.ts"

const PROJECT = "Widgets Team"
const TOKEN = "test-token"
const MAKINA = { labels: ["makina"] }

function withAzure<T>(body: (azure: FakeAzureBoards) => Promise<T>): Promise<T> {
  return withFakeAzureBoards({ project: PROJECT, token: TOKEN }, body)
}

function sourceOf(azure: FakeAzureBoards, settings: AzureSourceSettings = MAKINA) {
  return azureSource(azure.connection, settings, FAKE_AZURE_BOARDS_LIMITS)
}

async function titles(azure: FakeAzureBoards, settings: AzureSourceSettings): Promise<string[]> {
  return (await sourceOf(azure, settings).items()).map((item) => item.title)
}

function itemOf(id: number | string): WorkItem {
  return { key: String(id), title: "t", body: "", url: `https://dev.azure.com/org/p/${id}` }
}

function methods(azure: FakeAzureBoards): string[] {
  return azure.requests.map((request) => request.method)
}

export { itemOf, MAKINA, methods, PROJECT, sourceOf, TOKEN, titles, withAzure }
