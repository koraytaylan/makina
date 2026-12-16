import { expect, test } from "bun:test"
import { itemDigest } from "../src/intakeText.ts"
import { htmlText } from "../src/sourceAzureItem.ts"
import { MAX_ITEM_BODY_CHARACTERS } from "../src/workSource.ts"
import { sourceOf, withAzure } from "./sourceAzureFixture.ts"

const BLANK_LINE_RUN = 4

test("the body is the description, the repro steps and the acceptance criteria as plain text", async () => {
  await withAzure(async (azure) => {
    azure.addWorkItem({
      title: "Rich",
      tags: ["makina"],
      description:
        "<div>Make it <b>blue</b>.<br>Two&nbsp;lines &amp; a &lt;tag&gt;.</div><ul><li>one</li><li>two &#65;&#x42;</li></ul>",
      reproSteps: "<p>Open it</p><p></p><p></p><p>Press &quot;go&quot;</p>",
      acceptanceCriteria: "<div>It is blue</div>",
    })
    azure.addWorkItem({ title: "Only repro", tags: ["makina"], reproSteps: "<p>Open it</p>" })
    const [rich, repro] = await sourceOf(azure).items()
    expect(rich?.body).toBe(
      [
        "Make it blue.\nTwo lines & a <tag>.\n\n- one\n- two AB",
        'Repro steps:\nOpen it\n\nPress "go"',
        "Acceptance criteria:\nIt is blue",
      ].join("\n\n"),
    )
    expect(repro?.body).toBe("Repro steps:\nOpen it")
  })
})

test("a long description is bounded but an edit in the omitted middle changes its digest", async () => {
  await withAzure(async (azure) => {
    const side = "y".repeat(MAX_ITEM_BODY_CHARACTERS)
    for (const middle of ["a", "b"]) {
      azure.addWorkItem({
        title: "Long",
        tags: ["makina"],
        description: `<p>${side}${middle}${side}</p>`,
      })
    }
    const [item, changed] = await sourceOf(azure).items()
    expect(item?.body.length).toBeLessThanOrEqual(MAX_ITEM_BODY_CHARACTERS)
    expect(item?.body).toBe(changed?.body)
    expect(itemDigest(item)).not.toBe(itemDigest(changed))
  })
})

test("html text reads each character reference once and never builds markup from text", () => {
  expect(htmlText("&amp;lt;b&amp;gt; &lt;script&gt; &#38;amp; &unknown; &#x1F600; a < b")).toBe(
    "&lt;b&gt; <script> &amp; &unknown; \u{1F600} a < b",
  )
  expect(htmlText("a&#0;b&#55357;c&#1114112;d&#7;e&#9;f")).toBe("a�b�c�d e\tf")
  const markup = ["<script>x</script>", "<!-- n -->", "<p id='1'>kept</p>"]
  const input = [markup.join(""), "text  "].join("\r\n".repeat(BLANK_LINE_RUN))
  expect(htmlText(input)).toBe(["x<!-- n -->kept", "text"].join("\n\n"))
})
