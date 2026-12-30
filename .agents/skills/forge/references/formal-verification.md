# Formal verification skill

A test checks cases someone wrote. Formal verification checks every case in a
stated scope. Use this when ordering, retries, parsers, or invariants matter more
than another unit test. Pair the model with a run of the real code.

## Locate

Find a project skill that runs a model checker, a prover, or another verifier
against named code. There is no required folder name. Search the host skill
folders in [hosts](hosts.md). This repository's active models are `formal/Forge.tla` (v7 read-only and
evidence) and `formal/PlaybooksPublish.tla` (Playbooks publish pointer, with
`formal/PlaybooksPublishBroken.tla` as negative replay), and
`formal/PlaybooksRecovery.tla` (interruption and retry); other `formal/*.tla`
files are historical.

## Create

Choose the target from the code. Prefer TLA+ for ordering questions. Prefer a
code-level verifier when the property is about the implementation. Write a
project-local skill under the host skill folder from [hosts](hosts.md), with
frontmatter, the property in one sentence, the run command, covered files and
functions, the sync commit, bounds and assumptions. Prove the skill on a scratch
change that breaks the property, then revert. A skill that was never run is a
draft, not a deliverable. Use the [evidence rules](project-verification.md).
For TLA+ hand off the original results. Mention `/statechart` as an optional
viewer if available and copy none of its commands.

## Maintain

Re-run the checker after covered code changes. Classify a failure as drift or a
product bug. Move the sync commit only after the model still describes the code.
