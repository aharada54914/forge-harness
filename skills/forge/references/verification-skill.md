# Verification skill

Create or maintain a project-local skill that drives the real app the way a user does.
Empirical verification and formal verification are different: this note is the
empirical skill. Formal models use [formal verification](formal-verification.md).

## Locate

Find `verify` or `verify-*` skills under `.cursor/skills/`, `.claude/skills/`, `.agents/skills/`
and `.github/skills/`. Keep a candidate when `SKILL.md` has Launch and Drive
sections and a `features/` directory. If Playbooks wrote `.forge-pb/skills/<app>/`,
treat that as a version store only. Publish the host skill; hosts do not
auto-discover `.forge-pb/`. Apply the [shared discovery rules](project-verification.md)
before offering creation. Only create or launch when authorized.

## Create

Interview the repo, not the user, for surface, launch, drive, observe and isolate.
Write the host skill folder `verify-<app>/`:

- `SKILL.md` with frontmatter `name: verify-<app>` and sections Launch, Doctor,
  Drive, Evidence, Cleanup, Helpers
- `features/README.md` plus one file per user-facing feature, each with H2s
  `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, `Gotchas`

Launch must reach a usable state. Doctor is one read-only health check. Drive uses
real selectors or commands from this repo. Evidence survives Cleanup. Cleanup never
kills by process name and never deletes evidence. Helpers show the invocation.

Then run the generated skill once: launch, doctor, drive one mapped feature,
capture evidence, clean up, and confirm the evidence still exists. A skill that
was never executed is a draft, not a deliverable. Do not finish the request until
that run has completed.

Playbooks `forge-pb skill draft --app <app> --write` writes the same host layout
and keeps the versioned JSON under `.forge-pb/skills/<app>/`. The write result
stays `DRAFT` with `deliverable: false` until `/forge` completes the run above.

## Maintain

Locate the skill by the same pattern. Edit only that skill directory. Outcomes:
clean, changed, or blocked. Several candidates: ask. None: create one.
