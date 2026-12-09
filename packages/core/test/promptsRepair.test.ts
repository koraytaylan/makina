import { expect, test } from "bun:test"
import { CHECKPOINT_FILE } from "../src/checkpoint.ts"
import { FACTORY_STATE_PATH } from "../src/gitStatus.ts"
import { PLAN_RECORDS_ROOT, PLAN_ROLLUP_RECORD } from "../src/planPaths.ts"
import { repairPacket } from "../src/promptsRepair.ts"

test("repair agents keep their scratch work under the private $TMPDIR the host sets, never the hidden home directory", () => {
  const packet = repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" })
  expect(packet).toContain(
    "keep all scratch work under $TMPDIR, which the host sets to private scratch space",
  )
  expect(packet).not.toContain("~/.cache")
})

test("the repair packet names the plan records and the run checkpoint at the paths the host keeps them", () => {
  const packet = repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" })
  expect(packet).toContain(`inventory ${PLAN_RECORDS_ROOT}/ and audit its published plans`)
  expect(packet).toContain(`${PLAN_ROLLUP_RECORD} roll-up row`)
  expect(packet).toContain(
    `the relevant ${FACTORY_STATE_PATH}/<slug>/${CHECKPOINT_FILE} checkpoint`,
  )
  expect(packet).toContain(`manually write ${FACTORY_STATE_PATH} state or locks`)
})
