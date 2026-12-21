/**
 * A setup on the Now view of a repository that already exists: that it waits for an answer in a
 * dialog, or checks the services the settings name. Reporting never changes the setup.
 */
import { basename } from "node:path"
import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import type { InitOptions } from "./initSettings.ts"
import { type Operation, startOperation } from "./operation.ts"

const WORKING_NOTE = "Checking the repository and the services its settings name."
const ASKING_NOTE = "makina asks how to set up this repository: answer in the dialog."

async function openShown(root: string): Promise<Operation | undefined> {
  try {
    return await startOperation(
      root,
      {
        name: "Setup",
        running: "Setting up",
        title: basename(root),
        note: WORKING_NOTE,
        keeps: false,
        // Its dialog is what ends it.
        stoppable: false,
      },
      appendDiagnostic,
    )
  } catch (error) {
    appendDiagnostic(`could not show the setup of ${root}: ${errorMessage(error)}`)
    return undefined
  }
}

/** `options` whose wizard says on `operation` when it waits for an answer. */
function asking(options: InitOptions, operation: Operation): InitOptions {
  const { wizard } = options
  if (wizard === undefined) {
    return options
  }
  return {
    ...options,
    wizard: {
      ...wizard,
      ask: async (...question) => {
        operation.doing({ note: ASKING_NOTE, state: "person" })
        try {
          return await wizard.ask(...question)
        } finally {
          operation.doing({ note: WORKING_NOTE, state: "working" })
        }
      },
    },
  }
}

/** Run a setup with it on the view of `root`; `shown` is false for a folder that is no repository yet. */
async function shownSetup<Value>(
  { root, shown }: { root: string; shown: boolean },
  options: InitOptions,
  work: (options: InitOptions) => Promise<Value>,
): Promise<Value> {
  let operation: Operation | undefined
  if (shown) {
    operation = await openShown(root)
  }
  if (operation === undefined) {
    return await work(options)
  }
  try {
    return await work(asking(options, operation))
  } finally {
    await operation.settle()
  }
}

export { shownSetup }
