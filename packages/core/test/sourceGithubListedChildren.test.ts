import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import { PARENT_ISSUE_URL_KEY, SUB_ISSUES_SUMMARY_KEY } from "../src/externalKeys.ts"
import { githubSource } from "../src/sourceGithub.ts"
import { ItemRetrievalError } from "../src/workSource.ts"
import {
  FIRST,
  issue,
  LABEL,
  PARENT,
  PARENT_PATH,
  parent,
  REPOSITORY,
  SECOND,
  SUB_ISSUES_PATH,
  TOKEN,
} from "./githubPartFixture.ts"
import { FAST_LIMITS, jsonReply, rejectionOf, withService } from "./httpServer.ts"
import { required } from "./required.ts"

test.each([
  { summary: "zero", listed: parent(0), lazy: true },
  { summary: "absent", listed: { ...parent(), [SUB_ISSUES_SUMMARY_KEY]: undefined }, lazy: false },
])(
  "a listed child prompts a fresh read when the parent count is $summary",
  async ({ listed, lazy }) => {
    const child = { ...issue(FIRST), [PARENT_ISSUE_URL_KEY]: issue(PARENT).url }
    await withService(
      (request) => {
        const { pathname } = new URL(request.url)
        if (pathname === SUB_ISSUES_PATH) {
          return jsonReply([child])
        }
        if (pathname === PARENT_PATH) {
          return jsonReply({ ...parent(), title: "Updated parent" })
        }
        return jsonReply([listed, child])
      },
      async (service) => {
        const source = githubSource(
          { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
          { labels: [LABEL] },
          FAST_LIMITS,
        )
        const items = await source.items(undefined, { includeParts: !lazy })
        expect(items).toHaveLength(1)
        const item = required(items[0], "selected parent")
        let result = item
        if (lazy) {
          result = required(await source.withParts?.(item), "refreshed parent")
        }
        expect(service.requests.map(({ target }) => target.split("?")[0])).toEqual([
          `/repos/${REPOSITORY}/issues`,
          PARENT_PATH,
          SUB_ISSUES_PATH,
        ])
        expect(result.title).toBe("Updated parent")
        expect(result.parts?.map((part) => part.key)).toEqual([String(FIRST)])
      },
    )
  },
)

test.each([0, 1])(
  "intake defers a parent with count %i when a listed child is still missing after refresh",
  async (total) => {
    const selected = parent(total)
    const child = { ...issue(FIRST), [PARENT_ISSUE_URL_KEY]: selected.url }
    await withService(
      (request) => {
        const { pathname } = new URL(request.url)
        if (pathname === SUB_ISSUES_PATH) {
          return jsonReply([issue(SECOND)].slice(0, total))
        }
        if (pathname === PARENT_PATH) {
          return jsonReply(selected)
        }
        return jsonReply([selected, child])
      },
      async (service) => {
        const source = githubSource(
          { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
          { labels: [LABEL] },
          FAST_LIMITS,
        )
        const error = await rejectionOf(source.items(), "items")
        expect(error).toBeInstanceOf(ItemRetrievalError)
        expect(errorMessage(error)).toContain(`issue #${PARENT}`)
      },
    )
  },
)
