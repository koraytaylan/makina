import { expect, test } from "bun:test"
import { type GraphTask, taskDependencies } from "../src/itemRecordGraph.ts"

function task(key: string, overrides: Partial<GraphTask> = {}): GraphTask {
  return { key, blockedBy: [], dependsOn: [], touches: [`src/${key}.ts`], ...overrides }
}

test("what the tracker and the reader name is joined, in the order of the tasks", () => {
  const graph = taskDependencies([
    task("a"),
    task("b"),
    task("c", { blockedBy: ["b"], dependsOn: ["a"] }),
  ])
  expect(graph).toEqual([[], [], ["a", "b"]])
})

test("a key that is no other task's, and a task's own key, wait for nothing", () => {
  expect(
    taskDependencies([task("a", { blockedBy: ["a", "closed"], dependsOn: ["ghost"] })]),
  ).toEqual([[]])
})

test("a repeated key is one dependency", () => {
  expect(taskDependencies([task("a"), task("b", { blockedBy: ["a"], dependsOn: ["a"] })])).toEqual([
    [],
    ["a"],
  ])
})

test("two tasks that change one file are ordered, the earlier first", () => {
  expect(
    taskDependencies([
      task("a", { touches: ["src/x.ts"] }),
      task("b", { touches: ["src/y.ts", "src/x.ts"] }),
    ]),
  ).toEqual([[], ["a"]])
})

test("a file shared along a chain adds no redundant edge", () => {
  const graph = taskDependencies([
    task("a", { touches: ["src/x.ts"] }),
    task("b", { touches: ["src/x.ts"], dependsOn: ["a"] }),
    task("c", { touches: ["src/x.ts"] }),
  ])
  // c shares x with b and a; b already follows a, so c waits for b alone.
  expect(graph).toEqual([[], ["a"], ["b"]])
})

test("tasks already ordered through a chain are not ordered again", () => {
  const graph = taskDependencies([
    task("a", { touches: ["src/x.ts"] }),
    task("b", { touches: ["src/y.ts"], dependsOn: ["a"] }),
    task("c", { touches: ["src/x.ts"], dependsOn: ["b"] }),
  ])
  expect(graph).toEqual([[], ["a"], ["b"]])
})

test("a lockfile two tasks change orders neither", () => {
  expect(
    taskDependencies([
      task("a", { touches: ["package.json", "bun.lock"] }),
      task("b", { touches: ["Cargo.lock"] }),
      task("c", { touches: ["bun.lock"] }),
    ]),
  ).toEqual([[], [], []])
})

test("the order added follows the topological order, not the order of the item", () => {
  const graph = taskDependencies([
    task("a", { touches: ["src/x.ts"], dependsOn: ["b"] }),
    task("b", { touches: ["src/x.ts"] }),
  ])
  expect(graph).toEqual([["b"], []])
})

test("a cycle among the tracker's own edges is refused naming its keys", () => {
  expect(() =>
    taskDependencies([task("a", { blockedBy: ["b"] }), task("b", { blockedBy: ["a"] }), task("c")]),
  ).toThrow("a -> b -> a")
})

test("a cycle that does not include the first waiting task names only its own keys", () => {
  expect(() =>
    taskDependencies([
      task("a", { blockedBy: ["b"] }),
      task("b", { blockedBy: ["c"] }),
      task("c", { blockedBy: ["b"] }),
    ]),
  ).toThrow("b -> c -> b")
})

test("an edge only a reader named is dropped when it closes a cycle with the tracker's edges", () => {
  const graph = taskDependencies([
    task("a", { dependsOn: ["b"] }),
    task("b", { blockedBy: ["a"] }),
    task("c"),
  ])
  expect(graph).toEqual([[], ["a"], []])
})

test("readers' edges that cross each other keep the earlier task's and drop the later's", () => {
  const graph = taskDependencies([task("a", { dependsOn: ["b"] }), task("b", { dependsOn: ["a"] })])
  expect(graph).toEqual([["b"], []])
})

test("an edge a reader named is dropped when it closes a longer cycle", () => {
  const graph = taskDependencies([
    task("a", { dependsOn: ["c"] }),
    task("b", { blockedBy: ["a"] }),
    task("c", { blockedBy: ["b"] }),
  ])
  expect(graph).toEqual([[], ["a"], ["b"]])
})

test("one scan of each task's files orders only the nearest independent owners", () => {
  const reads: string[] = []
  const claimed = (key: string, touches: string[]): GraphTask => ({
    ...task(key),
    get touches() {
      reads.push(key)
      return touches
    },
  })
  const graph = taskDependencies([
    claimed("a", ["src/x.ts", "src/y.ts"]),
    claimed("b", ["src/z.ts"]),
    claimed("c", ["./src/x.ts"]),
    claimed("d", ["src/y.ts", "src/z.ts", "src/x.ts", "./src/x.ts"]),
  ])
  expect(graph).toEqual([[], [], ["a"], ["b", "c"]])
  expect(reads).toEqual(["a", "b", "c", "d"])
})
