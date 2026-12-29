---
name: verify-forge-model
description: Model-check the v7 Forge read-only and evidence invariants, and the Playbooks publish pointer.
---

# Verify forge-harness model

This skill covers two models. A pass covers the named model under its bounds. It does not prove the product spec right.

## Inventory

CI runs TLC on two active models and one negative replay: `formal/Forge.tla` (`ci.yml`) plus `formal/PlaybooksPublish.tla` and `formal/PlaybooksPublishBroken.tla` (`tlc-playbooks-publish.yml`). Other modules under `formal/` remain as historical records: `FencedEpochProtocol`, `HostHookAdvisory`, `IndexReceiptIdentity`, `InputScopeEquivalence`, `JcsCanonicalBijection`, `OverdriveWorkflow`, `SeatbeltPrivilegeLattice`, `SideEffectObservation`, `WaiverBranchOwnership`, `WindowsLaunchIdentity`. `docs/assurance.md` marks those remaining files as historical records.

## Forge read-only and evidence

Property: an inspect request does not edit, and a change is not reported while the result is still unknown.

Covered files: `formal/Forge.tla`, `formal/Forge.cfg`.

Sync commit: the commit that last changed `formal/Forge.tla`.

Bounds and assumptions: TLC explores the finite state space in `formal/Forge.cfg`. Pair it with `node --test tests/*.test.mjs .github/workflows/scripts/rerun-unassigned.test.mjs`.

### Run

From `formal/`, run TLC on module `Forge` with the project's pinned `tla2tools.jar` (`v1.7.4`, SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`). Read results with `/statechart` by name when that skill is installed. Copy none of its commands here.

### Prove

On a scratch copy, change `ReadOnly` so an inspect request may edit, run TLC, confirm the invariant fails, then revert.

## Playbooks publish pointer

Property: a conflicting host `verify-<app>` file fails before `current.json` moves and before any host skill is written.

Harm: a half-published host skill leaves a retry looking published on one host and missing on another.

Covered files and functions: `extensions/forge-playbooks/src/workspace.mjs` (`preflightHostSkill`, `publishHostSkill`, `generate`), `formal/PlaybooksPublish.tla`, `formal/PlaybooksPublish.cfg`. The broken replay is `formal/PlaybooksPublishBroken.tla`.

Sync commit: `d28d53a` (update only after re-verifying the model against `extensions/forge-playbooks/src/workspace.mjs`).

Past bug: `d28d53a` moved the host-skill preflight before the version pointer. Before that commit, `publishHostSkill` wrote hosts one by one, so a later conflict left an earlier host already written.

Bounds and assumptions: two host roots, one static file conflict or none, one publish attempt. preflightHostSkill also checks ancestor directories for symlinks and non-directories before writing; mid-write I/O failures and concurrent edits remain out of scope of this model. TLC does not read the JavaScript. Pair it with `npm --prefix extensions/forge-playbooks test`.

### Run

From `formal/`, run TLC on module `PlaybooksPublish` and negative replay `PlaybooksPublishBroken` with the same pinned jar. `.github/workflows/tlc-playbooks-publish.yml` runs both checks. Read results with `/statechart` by name when that skill is installed.

### Prove

Run TLC on `PlaybooksPublishBroken` and confirm exit code `12` with `Invariant NoHalfPublish is violated`: one host is published, then the conflicting host fails. Then run TLC on `PlaybooksPublish` and confirm all three invariants (`NoHalfPublish`, `PointerImpliesAllHosts`, `ConflictPreventsPublish`) hold. On scratch copies of `PlaybooksPublish.tla`, changing `Preflight` to always enter `"publish"` must violate `ConflictPreventsPublish`, and advancing `pointer` before all hosts are published must violate `PointerImpliesAllHosts`.

A skill that was never run is a draft, not a deliverable.
