# Contributing

Thanks for helping improve opencode-makina. Keep changes focused, preserve the
plugin's host-owned safety boundaries, and add or update tests for behavior
changes.

## Development setup

Use Bun, then install the project dependencies:

```sh
bun install
```

The project uses TypeScript and Bun's test runner. Tests use mocks and local
fixtures; they should not make model or network calls.

## Checks

Run these before submitting a change:

```sh
bun run check
bun run test
bunx --no-install tsc --noEmit
```

`bun run check` runs Biome's formatter and linter. The project enables Biome's
full lint-rule preset at error severity, including complexity rules, and
explicitly rejects magic numbers. The runtime-target rules that prohibit Node.js
and Bun built-ins are inapplicable to this Bun-hosted plugin and its Bun test
suite; those two rules alone are scoped out in Biome configuration. Do not add
inline suppressions or broaden these exceptions. Framework-specific Qwik rules
are outside the project’s Solid/OpenTUI domain.

`bun run test` runs the complete Bun test suite and requires at least 80%
aggregate line and function coverage. Add meaningful assertions for new
behavior rather than tests that only execute code. Run `bun run format` to
apply formatting; review its diff before committing.

## Code conventions

- Prefer small functions with straightforward control flow; simplify deeply
  nested branches and loops, and keep cognitive complexity within Biome's
  configured rule limit.
- Replace unexplained numeric literals with named constants that describe
  their purpose; do not suppress the magic-number rule just to retain a
  literal.
- Keep validation fail-closed for untrusted input and preserve host-owned
  filesystem, Git, session, and factory lifecycle boundaries.
- Keep tests deterministic, isolated, and fast; use temporary fixtures and
  clean them up after each test.
- Use Biome for formatting and linting; do not introduce ESLint, Prettier, or
  a parallel style tool without first discussing the need.

## Documentation comments

Biome checks JSDoc formatting but does not require documentation comments, so
reviewers must check these manually:

- Add JSDoc to exported APIs and public class methods when their purpose,
  contract, side effects, errors, or lifecycle behavior is not obvious from
  the signature and implementation.
- Document classes and object-shaped public contracts when they represent a
  meaningful concept; describe the contract as a whole and comment individual
  members only when their meaning or constraints are not self-evident.
- For internal methods and local objects, add comments only where they explain
  non-obvious behavior or an important invariant; do not restate the code or
  duplicate parameter and return types that TypeScript already expresses.
- Keep comments accurate when behavior changes, and prefer a concise rationale
  or invariant over a line-by-line description.

## Changes and commits

Use focused commits with Conventional Commit subjects, such as
`fix(factory): refuse invalid task transitions` or
`test(plan): cover dependency validation`.
