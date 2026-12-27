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
