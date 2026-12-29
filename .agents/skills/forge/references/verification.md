# Drive the changed surface

Find the project's own launch and test instructions. Inspect scripts for side
effects before running them. Use an isolated fixture, avoid shared sessions,
and clean up only resources you created.

- CLI: invoke the real entry with valid and invalid input. Capture stdout,
  stderr, exit status and files. Repeat to detect unintended duplicate effects.
- Library: call the public import from a consumer, checking values and errors.
  Use the project's test runner and type or build checks where present.
- HTTP: start a local test instance on an unused port, wait for readiness,
  send a request and read back persisted state. Check status and error payload.
- UI: drive the actual screen with the existing browser or device harness.
  Check the rendered result after interaction and reload, keyboard access,
  narrow layout and console errors. A build alone cannot confirm interaction.
- Workflow: check event filters and token permissions. Exercise both success
  and intentional failure on disposable inputs. Distinguish local simulation
  from a hosted run.

Record the command or action, fixture, expected observation, actual observation
and status for each decisive check. If no driver exists, use a minimal manual
reproduction and state what remains untested.

Tests the agent writes in the same session as the implementation are supporting
evidence only. Combine them with an acceptance-derived observation of the real
UI, CLI or API result, or with an independent review against the acceptance
criteria. Review does not replace required interface checks. Never change
expectations to fit output. If a test was rewritten to match the implementation,
say so in the report.

If a project verification skill exists, follow it. Create one with
[verification skill](verification-skill.md) when the same surface will be
driven again.

## Plan coverage and improve test design

Before execution, map each acceptance condition to a user journey, observable
result and failure case. Prioritize critical and frequent journeys.

Before editing, list affected consumers, callers and adjacent features, choose
the regression scope (minimal, targeted or full) and state what will not be
checked. Minimal covers the changed behavior, targeted adds the listed items,
and full runs the whole project suite.

### Layer selection

Choose the layer by what hurts if the surface breaks. The same split applies to
CLI, public API, library and mobile work, not only to browsers.

- User-facing entries (UI screens, CLI commands, public APIs): protect with
  entry-level smoke and the core user journeys.
- Contracts behind those entries: protect with integration tests.
- Pure logic: protect with boundary cases and property-based testing.

### Journey coverage

Use the user journeys derived from acceptance criteria as the denominator.
Report `reached / target` and list unreached journeys separately from page or
API coverage. Derive in-scope page and API inventories from the current router
and contracts. Report distinct exercised IDs over that inventory, list
unvisited IDs and separate mocked requests from real responses. If a
denominator is unknown, report the gap and never emit a percentage.

### Exploratory findings

Record newly discovered cases as candidates. Do not count a finding as proof
until it is reproduced and fixed into an automated check or test.

### Review-fix feedback

After review, compare each correction with the generation-time requirements
and rules. Use the human fix commit's before/after diff as evidence, not review
comments alone. Separate omissions, changed requirements, test instability and
uncertain causes. Exclude mistakes already caught by lint, types or other
static analysis. Keep unresolved cases visible.

For a repeated mistake, prefer a failing check, type or lint and prove it
catches the past case. Prefer updating an existing rule or check over adding a
new one. When a prose rule is required, write the situation, the instruction
and the reason, and omit feature-specific names. Keep one commit per rule or
check proposal so a rejected proposal can be dropped with `git revert`.

Run the old and proposed checks on the same reference cases. Classify each
diff as an intended fix, a regression or a paraphrase, and record cost. Ask
before making a warning mandatory. A human decides adoption.

Record each recurring past defect in one consistent shape: symptom, trigger
condition, root-cause location, fix, and recurrence prevention (rule or test).
Keep the record in the report or an existing project note. Do not maintain an
auto-updated ledger.
