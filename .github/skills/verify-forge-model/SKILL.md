---
name: verify-forge-model
description: Model-check the v7 Forge read-only and evidence invariants.
---

# Verify forge-harness model

Property: an inspect request does not edit, and a change is not reported while the result is still unknown.

Covered files: `formal/Forge.tla`, `formal/Forge.cfg`.

Sync commit: the commit that last changed `formal/Forge.tla`.

Bounds and assumptions: TLC explores the finite state space in `formal/Forge.cfg`. This proves the spec under those assumptions. Pair it with `node --test tests/*.test.mjs`.

## Run

From `formal/`, run TLC on module `Forge` with the project's pinned `tla2tools.jar`. Read results with `/statechart` by name when that skill is installed. Copy none of its commands here.

## Prove

On a scratch copy, change `ReadOnly` so an inspect request may edit, run TLC, confirm the invariant fails, then revert.

A skill that was never run is a draft, not a deliverable.
