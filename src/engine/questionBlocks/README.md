# Question blocks

Builds a verified simulator question from a recipe, without an LLM:

```bash
npm run sim -- build-question --list
npm run sim -- build-question src/engine/questionBlocks/examples/quickcart-flash-sale.recipe.json --out out/q
```

A recipe is `skeleton + blocks + parameters + seed`. The builder:

1. **Plans** the recipe (`compose.ts`): resolves parameters against their ranges,
   checks each block's required roles are provided by the skeleton or an
   earlier block, that every block supports the requested surfaces, that all
   runtime blocks share one evidence mode, and that the rows fit the grading
   budget (≤5 sanity, ≤4 carried forward, ≤6 core, ≤15 total). Every problem is
   reported at once.
2. **Guards the engine** (`build.ts`): the grader picks the discrete or analytic
   engine from the design itself, so the smallest and largest designs must both
   route to the mode the blocks assume.
3. **Solves** every learner decision with the simulator: the smallest value for
   which the reference passes, by binary search per decision (coordinate
   descent across decisions). No answer is hand-computed.
4. **Generates near misses** from each block's declarations (for example one
   server too few) and verifies through the Question Studio compiler and
   verifier that the reference passes and each near miss fails on its intended
   core check, and on Classroom grading when requested.
5. **Emits** the four author-side files. Timestamps come from the recipe, so the
   same recipe always produces the same bytes. Files are written only when the
   question is ready.

The output passes `npm run audit:simulator-question` and the skill's
`validate-artifacts.mjs` unchanged.

## Adding a block

Add a `LessonBlock` in `library/` and register it in `library/index.ts`. A block:

- names its `conceptIds` from the concept registry and its `evidence` mode
  (`static` blocks add structure only and compose with anything);
- declares `requiresRoles` / `providesRoles` and rewrites the graph in `build`
  through roles, never fixed node ids from another block. The `web-app`
  skeleton offers `entry` (the traffic source) and `edge` (the current front of
  the request path). A block that sits in the path, like the API gateway, uses
  `insertAfter` and moves `edge` forward, so block order does not matter;
- declares bounded `parameters` and the count `decisions` the solver searches
  (grading must be monotonic in each count);
- contributes prompt sentences, requirements, tiered grading rows, invariants,
  coverage entries and, for Classroom, givens/objectives/controls/checks;
- declares at least one near miss caught by one of its **core** rows.

Then add a recipe under `examples/` and a test in `build.test.ts` that builds it
ready. If the build reports a blocker, the block's contract is wrong, not the
test.

## Known limits

- One runtime workload per question: rubric checks run on every case, so
  analytic and discrete blocks cannot share a question.
- Classroom's `traffic-flows-through` check compiles to direct edges
  (Users → via → Server), so a chain with two pass-through components (an API
  gateway in front of a load balancer) cannot be graded in Classroom. The
  `api-gateway-entry` block is Architect only until that check accepts paths.
- Near misses are decision shifts or graph rewrites. Parameter jitter for
  per-student variants is not implemented yet.
