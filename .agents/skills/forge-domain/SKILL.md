---
name: forge-domain
description: Strategic DDD with the canonical domain/domain.yaml graph (lite/standard/full tiers) — validate referential integrity, run two-perspective domain review, lock autonomously as Verified-Locked (Overdrive) or Locked (governed), and render TLA+ / Lean 4 specs as operator-vocabulary Mermaid with planted-mutation sensitivity proofs.
license: Apache-2.0
compatibility: Node.js >= 24.22.3; optional Java + tla2tools.jar (FORGE_TLA2TOOLS_JAR) and Lean 4 lake for full-tier checks
metadata:
  pack: pack-ddd
  version: 6.0.0
---

# forge-domain

`domain/domain.yaml` is the single source of truth. Markdown and diagrams are derived views.
Never hand-edit `meta.status`, `meta.lock_proof` or `meta.approval`.

## Pick the tier
| Tier | Use for | Required |
|---|---|---|
| `lite` | CLI, PoC, utility | contexts + terms |
| `standard` | web API, business app | + aggregates, relations, concepts |
| `full` | finance, health, high concurrency | + state machines (formal_verification: required) + events |

## Workflow
1. Edit the graph through the change worktree, then `forge domain validate`.
   - Checks schema, context-map references, concept self/unknown references,
     term vs forbidden-synonym collisions, unreachable states, PII/Secret/Financial retention,
     and lock-proof hash freshness (a stale hash demotes the graph to Draft).
2. Launch `domain-reviewer-a` (strategic) and `domain-reviewer-b` (tactical) in isolated contexts.
   Both are read-only and return a verdict as text. `domain/reviews/<role>.json` must be a signed receipt with
   `verdict`, `content_sha256`, `actor`, `run_id` and `read_only: true`. Plain JSON counts as missing. You cannot
   sign it: hand both verdicts to the trusted signer and stop.
3. `forge domain review` confirms both verdicts bind to the current content hash.
4. Lock:
   - Overdrive: `forge domain lock --overdrive` → `Verified-Locked` + `lock_proof`.
   - Governed: `forge domain lock --governed --approver <login> --approval-ref <pr-review-url>` → `Locked`.
     Without `--governed` the lock is Overdrive, even with an approver. A governed lock also needs
     `domain/reviews/human-approval.json`, a receipt signed by the trusted signer with `verified: true`, `approved_by`,
     `approval_ref` and `content_sha256`. `approved_by` equals `<login>` and `approval_ref` equals `<pr-review-url>`.
   Lock refuses when a reviewer FAILed, a concept test is `defer`/`reject`, or (full tier)
   a required state machine lacks a passing statechart evidence file.

## Concept tests
- Record decisions in `domain/concept-tests.yaml` (`distinguish|merge|defer|reject`).
- Measurable disputes are settled with `forge compare`, never by asking a human.

## Formal specs → plain diagrams
- Open `references/verification.md` before you write or check a TLA+ or Lean 4 spec, or call a property verified.
- `forge domain model-check <spec.tla|file.lean> [--view labels.json] [--mutations spec.mutations]`
- TLA+: extracts Init / Next / actions / invariants and model-checks the extracted machine
  (TLC is used when `FORGE_TLA2TOOLS_JAR` is set).
- Lean 4: theorem / def / axiom tree; any `sorry`, `admit` or non-standard axiom is drawn as
  `BROKEN_UNSOUND` and the verdict becomes `UNPROVEN`. Nothing is ever hidden.
- `--view` may only rename 1:1; hiding or merging states exits `2`.
- `.mutations` (JSON Lines, >= 3 valid): `{"id","kind","find","replace","expected_violated_invariant"}`.
  KILLED only when the expected invariant breaks; syntax errors are INVALID_MUTANT;
  any SURVIVED mutant means GATE_INSENSITIVE (exit `1`).
- `--terminal S1,S2` (else `terminal_states`, else TLA `TERMINAL_STATES`) proves `AG EF Terminal`; overflow is `RESOURCE_EXHAUSTED` (exit `2`), never PASS.
- `forge domain codegen [--check]` writes pure `domain/generated/*.machine.ts` from a locked graph; `forge domain audit-boundary` flags impure domain code, scattered status writes and spec/code transition drift.

## Exit codes
`0` pass · `1` validation/review/mutation failure · `2` invalid input, missing tool, governed approval missing.
