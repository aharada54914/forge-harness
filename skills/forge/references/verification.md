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

## Plan coverage and improve test design

Before execution, map each acceptance condition to a user journey, observable
result and failure case. Prioritize critical and frequent journeys. Derive the
in-scope page and API inventories from the current router and contracts. Report
distinct exercised IDs over that inventory, list unvisited IDs and separate
mocked requests from real responses. If the inventory is unknown, report the
gap. Cover branch boundaries and invariants with unit and property tests.

After review, compare each correction with the generation-time requirements
and rules. Separate omissions, changed requirements, test instability and
uncertain causes. Keep unresolved cases visible. For repeated mistakes propose
a shared change to the design and review criteria. Run the old and proposed
criteria on the same reference cases. Record fixes, regressions and cost.
Require human approval before adopting a rule or making a warning mandatory.
