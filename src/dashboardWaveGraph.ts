import type { UnresolvedReason, WaveTask } from "./dashboardWaveTypes.ts"

interface Node<T extends WaveTask = WaveTask> {
  task: T
  reasons: Set<UnresolvedReason>
  dependencies: Node<T>[]
  dependents: Node<T>[]
  wave?: number
}

function indexNodes<T extends WaveTask>(tasks: readonly T[]): Node<T>[] {
  const nodes = tasks.map(
    (task): Node<T> => ({ task, reasons: new Set(), dependencies: [], dependents: [] }),
  )
  const byId = new Map<string, Node<T>[]>()
  for (const node of nodes) {
    const occurrences = byId.get(node.task.id) ?? []
    occurrences.push(node)
    byId.set(node.task.id, occurrences)
  }
  for (const node of nodes) {
    if ((byId.get(node.task.id)?.length ?? 0) > 1) {
      node.reasons.add("duplicate-id")
    }
    connectDependencies(node, byId)
  }
  return nodes
}

function connectDependencies<T extends WaveTask>(
  node: Node<T>,
  byId: Map<string, Node<T>[]>,
): void {
  for (const id of new Set(node.task.dependsOn)) {
    const targets = byId.get(id) ?? []
    if (targets.length === 0) {
      node.reasons.add("unknown-dependency")
    } else if (targets.length > 1) {
      node.reasons.add("ambiguous-dependency")
    } else {
      const [target] = targets
      if (target) {
        node.dependencies.push(target)
        target.dependents.push(node)
      }
    }
  }
}

interface Frame {
  node: Node
  next: number
}

interface Traversal {
  indices: Map<Node, number>
  low: Map<Node, number>
  inProgress: Set<Node>
  component: Node[]
  finished: Node[]
}

function enterNode(node: Node, state: Traversal): void {
  const index = state.indices.size
  state.indices.set(node, index)
  state.low.set(node, index)
  state.inProgress.add(node)
  state.component.push(node)
}

function finishNode(node: Node, state: Traversal): void {
  state.finished.push(node)
  if (state.low.get(node) !== state.indices.get(node)) {
    return
  }
  const members: Node[] = []
  let member: Node | undefined
  do {
    member = state.component.pop()
    if (member) {
      state.inProgress.delete(member)
      members.push(member)
    }
  } while (member && member !== node)
  if (members.length > 1 || node.dependencies.includes(node)) {
    for (const cyclic of members) {
      cyclic.reasons.add("cycle")
    }
  }
}

function finishFrame(stack: Frame[], node: Node, state: Traversal): void {
  finishNode(node, state)
  stack.pop()
  const parent = stack.at(-1)?.node
  if (parent) {
    state.low.set(parent, Math.min(state.low.get(parent) ?? 0, state.low.get(node) ?? 0))
  }
}

function visitChain(root: Node, state: Traversal): void {
  const stack: Frame[] = [{ node: root, next: 0 }]
  enterNode(root, state)
  while (stack.length > 0) {
    const frame = stack.at(-1)
    if (!frame) {
      break
    }
    const dependency = frame.node.dependencies[frame.next]
    frame.next += 1
    if (!dependency) {
      finishFrame(stack, frame.node, state)
    } else if (!state.indices.has(dependency)) {
      enterNode(dependency, state)
      stack.push({ node: dependency, next: 0 })
    } else if (state.inProgress.has(dependency)) {
      state.low.set(
        frame.node,
        Math.min(state.low.get(frame.node) ?? 0, state.indices.get(dependency) ?? 0),
      )
    }
  }
}

function propagateBlocked(nodes: Node[]): void {
  const blocked = nodes.filter((node) => node.reasons.size > 0)
  const queued = new Set(blocked)
  for (const node of blocked) {
    for (const dependent of node.dependents) {
      dependent.reasons.add("upstream-unresolved")
      if (!queued.has(dependent)) {
        queued.add(dependent)
        blocked.push(dependent)
      }
    }
  }
}

function assignWaves(finished: Node[]): number {
  let waveCount = 0
  for (const node of finished) {
    if (node.reasons.size === 0) {
      let wave = 0
      for (const dependency of node.dependencies) {
        wave = Math.max(wave, (dependency.wave ?? 0) + 1)
      }
      node.wave = wave
      waveCount = Math.max(waveCount, wave + 1)
    }
  }
  return waveCount
}

function resolveNodes(nodes: Node[]): number {
  const state: Traversal = {
    indices: new Map(),
    low: new Map(),
    inProgress: new Set(),
    component: [],
    finished: [],
  }
  // Iterative Tarjan traversal finds entire overlapping cycles without a call-stack limit.
  for (const node of nodes) {
    if (!state.indices.has(node)) {
      visitChain(node, state)
    }
  }
  // Propagate only after cycle discovery is complete, never from partial DFS results.
  propagateBlocked(nodes)
  return assignWaves(state.finished)
}

export type { Node }
export { indexNodes, resolveNodes }
