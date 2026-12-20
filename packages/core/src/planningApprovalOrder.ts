import type { PlanningRecord } from "./planningTypes.ts"

/**
 * Orders batches so each follows the other batches that provide a plan it depends on. A dependency
 * cycle chooses the first remaining batch when no batch is ready, and its refusal then names the
 * dangling plan. The ready queue prioritizes the original listing positions.
 */
function dependencyOrder(batches: PlanningRecord[]): PlanningRecord[] {
  const { remaining, dependents } = batchDependencies(batches)
  const ready = remaining.flatMap((count, index) => {
    if (count === 0) {
      return [index]
    }
    return []
  })
  const ordered: PlanningRecord[] = []
  let first = 0
  while (ordered.length < batches.length) {
    const index = takeReady(ready) ?? first
    ordered.push(batches[index])
    remaining[index] = -1
    for (const dependent of dependents[index]) {
      if (remaining[dependent] > 0) {
        remaining[dependent] -= 1
        if (remaining[dependent] === 0) {
          addReady(ready, dependent)
        }
      }
    }
    while (remaining[first] === -1) {
      first += 1
    }
  }
  return ordered
}

/** All providers of each slug, including duplicate slugs across independently authored batches. */
function batchProviders(batches: PlanningRecord[]): Map<string, number[]> {
  const providers = new Map<string, number[]>()
  for (const [index, batch] of batches.entries()) {
    for (const { slug } of batch.plans) {
      const indexes = providers.get(slug) ?? []
      indexes.push(index)
      providers.set(slug, indexes)
    }
  }
  return providers
}

/** Count each other provider once per batch and index the batches waiting on it. */
function batchDependencies(batches: PlanningRecord[]): {
  remaining: number[]
  dependents: number[][]
} {
  const providers = batchProviders(batches)
  const dependents: number[][] = batches.map(() => [])
  const remaining = batches.map((batch, index) => {
    const dependencies = new Set(batch.plans.flatMap((plan) => plan.dependsOn))
    const required = new Set([...dependencies].flatMap((slug) => providers.get(slug) ?? []))
    let count = 0
    for (const provider of required) {
      if (batches[provider] !== batch) {
        dependents[provider].push(index)
        count += 1
      }
    }
    return count
  })
  return { remaining, dependents }
}

/** Insert a listing position into the ready min-heap. */
function addReady(ready: number[], index: number): void {
  let position = ready.length
  ready.push(index)
  while (position > 0) {
    const parent = Math.floor((position - 1) / 2)
    if (ready[parent] <= index) {
      break
    }
    ready[position] = ready[parent]
    position = parent
  }
  ready[position] = index
}

/** Remove the smallest listing position from the ready min-heap. */
function takeReady(ready: number[]): number | undefined {
  const [first] = ready
  const last = ready.pop()
  if (last === undefined || ready.length === 0) {
    return first
  }
  let position = 0
  for (let left = 1; left < ready.length; left = position * 2 + 1) {
    const right = left + 1
    let child = left
    if (right < ready.length && ready[right] < ready[left]) {
      child = right
    }
    if (last <= ready[child]) {
      break
    }
    ready[position] = ready[child]
    position = child
  }
  ready[position] = last
  return first
}

export { dependencyOrder }
