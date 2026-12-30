# Project verification agreement v1

Use only the parts relevant to the request. No additional plugin, template or
service is required. For inspection only, do not launch the app, create skills,
write files or transmit data.

## Scope and decisions

Read the applicable project instructions first. When a decision matters, cite
the adopted source, revision and scope in the existing task or report. Treat
unapproved targets and edits to the candidate's own criteria as proposals.
Continue against existing requirements when optional guidance is missing or
obsolete. If binding rules conflict after applying scope and precedence, ask
the owner about the affected decision. Never grant permissions or approval.

When handing off approved work, pass the task, applicable decisions and
acceptance criteria explicitly. Reuse evidence only for the same candidate,
conditions and scope. Leave ownership of approval, independent review and
completion with the originating workflow. Do not automatically invoke a peer.

## Discovery and evidence

- In the project's active host skill folders, recognize both `verify/` and
  `verify-<app>/` with Launch and Drive sections in `SKILL.md` and a `features/`
  directory. Compare relative file names and bytes across the entire skill.
  Count identical copies once while keeping their paths. Ask which distinct
  candidate to use. Never replace an existing skill during discovery.
- Use the project's own test tools. Record the criterion, revision, environment,
  action, expected and observed effects, and evidence location. Use `passed`
  only for matching execution evidence. Record a violation as `failed` and
  missing, skipped or inconclusive checks as `not-run` with the reason.
  A required missing result holds the affected decision. If an optional check cannot
  run, record the gap, exclude it from the claim and explicitly continue
  the work without requiring a rerun. A real violation counts even in an optional test.
- For models and proofs check that mapped targets exist at the tested version.
  Record bounds, assumptions and tool version. After creation or material
  changes, run a baseline, detect a deliberate violation for the expected
  reason in isolation, restore and rerun. Pair it with a real implementation
  test or replay. Remap moved code before advancing the recorded revision.
  For Lean 4 build the target module, check `sorry` in dependencies with
  `#print axioms`, disclose additional axioms and compare a satisfiable
  statement with the requirement. A viewer is optional. No implicit installs.

## Risk, performance and integration

For ordinary changes under independent review, withhold the builder's narrative
and check the actual change against the criteria. Recheck fixes in the same
review. For permissions, data loss, migrations or CI verdict changes, include a
negative control and a rollback path. Additional reviewers and competing
builds belong in a separately authorized experiment, outside normal completion.

Measure only when performance matters. Keep clean builds, incremental builds
and runtime separate. Compare baseline and candidate alternately under the same
load, inputs, cache and environment. Check an absolute limit or fixed release
as well as the previous revision. Reject regressions in required correctness
even when faster. A different instrument requires remeasurement for comparisons.

Respect the project's integration rules. Select real operating systems from
the support contract and impact. Shared code with uncertain impact requires
all supported targets. Verify the same integration candidate on each, not the
job label. On a base change regenerate and retest.
For changes across repositories, verify the applied dependency revisions
against the tested set before proceeding. After an ambiguous response,
check the actual target before retrying. Hold dependent steps on mismatch
or missing evidence. Before authorized integration
confirm human permission. Compare the resulting tree with the tested tree
before distribution and recheck artifacts that embed revision metadata.
