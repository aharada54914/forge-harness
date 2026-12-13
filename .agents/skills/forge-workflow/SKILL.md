---
name: forge-workflow
description: Single entry for Forge Harness delivery work — Day 1 plan, Day 2+ change, Overdrive autonomous runs, arena experiments, run-proven interrogation, hillclimb, ablation, retro/WFI, morning ketchup and the DADS status dashboard. Use whenever a feature, bugfix, refactor, hotfix or harness improvement is requested.
license: Apache-2.0
compatibility: Node.js >= 24.22.3 (recommended >= 26.13.1); hosts claude-code, codex, copilot, antigravity
metadata:
  pack: forge-core
  version: 6.0.0
---

# forge-workflow

Drive every change through the `forge` CLI. Never edit `changes/*/state.json`,
`decisions.tsv`, `approval`, `autonomy_grant` or generated host files by hand.

## 1. Start
- New goal, autonomous (default): `forge overdrive "<goal>" --check "<cmd>" [--check "<cmd>"] --summary "<done when>"`
  - The exit predicate must be command-checkable. Wall-clock goals ("run 4 hours") are rejected.
- Resume after a wake-up: `forge overdrive --resume CHG-NNN`
- Governed (human approval) repos: `change.yaml` carries `execution_mode: governed`; same commands.

## 2. Loop contract (Overdrive)
1. Read the JSON result of `forge overdrive`. `next_command` tells you the single next action.
2. Ambiguous but measurable choice (`OQ-*`)? Settle it: `forge arena "<question>" --candidates <file.json>`.
   Unmeasurable spec choice: `forge adr record CHG-NNN ... --provisional ID` and continue (`--irreversible` waits); humans `adr resolve`, you `adr reconcile`; `forge brief CHG-NNN` writes the review guide.
   `--max-review-wip N` returns `BACKPRESSURE` while N changes await review: work the WFI/hardening lane instead.
3. Implement only inside the change worktree reported in the result.
4. Self-check: `forge verify`. On FAIL fix the root cause, then re-run `forge overdrive --resume CHG-NNN`.
5. Two consecutive failures of the same gate return `PREMISE_ATTACK_REQUIRED`:
   run `forge diagnose "<symptom>" --attack-premise --change CHG-NNN --gate <id> --premise "<belief>" --probe "<cmd>"`.
6. Gate evaluation: launch `gate-evaluator-a`/`b` subagents, then `forge eval --phase gate --change CHG-NNN`.
7. Adversarial panel: launch `adversary-breaker` + `comment-sicko`, then
   `forge interrogate --findings <candidates.json> --change CHG-NNN`. Only run-proven findings survive.
8. Stop only on `IRREVERSIBLE_BOUNDARY_PAUSE` (merge to shared branch, cloud apply,
   live DB write, unconsented egress) or a falsified-premise dead end. Report and wait.

## 3. Quality and evidence
- `forge verify` — deterministic sensors (manifest drift, domain, SQL, cloud).
- `forge eval --phase spec|gate|visual --change CHG-NNN` — aggregates isolated reviewer verdicts.
- `forge fuzz [--target all|NAME|FILE] [--runs N] [--save-corpus] [--replay-only]` — mutation/adversarial fuzzing with regression corpus.
- `forge oracle run|readme|gaps` — model-based behavioral laws, executable README specs, and mutation gap proofs.
- `forge ui-pbt [--url URL | --dashboard] [--emit-playwright FILE]` — Accessibility-Tree property-based UI exploration and shrinking.
- `forge hillclimb --metric "<cmd>" --target lower|higher --candidates <file.json> [--min-runs 5]`
- `forge ablate --target <skill-or-doc> --tasks <file.json> --arm-command "<cmd {arm} {task}>"`
- A gate counts only after planted-mutation calibration (every valid mutant KILLED).

## 4. Day 2+ and recovery
- `forge unblock CHG-NNN --reverify` re-runs isolation preflight and issues a fresh grant.
- `forge reconcile CHG-NNN --prepare` stages the Living Spec merge proposal.
- `forge ketchup --change CHG-NNN` audits `decisions.tsv` against transcript and commits.
- `forge retro` drafts WFI proposals from recurring evidence; `forge wfi audit WFI-NNN`.
- Prose (AGENTS.md, SKILL.md, pitfalls) is never written by agents: human PR only.

## 5. Visibility
- `forge dashboard start` — authenticated 127.0.0.1 DADS 7-view dashboard (read-only).
- `forge dashboard html --parent <claude|codex|antigravity|copilot|local>` — static snapshot.
- `forge dashboard verify-app <app>` — scaffolds `verify-<app>` Feature Map + `.mutations`.

## 6. Environment
- `forge doctor [--isolation-preflight] [--hygiene] [--cloud]` before any autonomous run (checks isolation, pointer hygiene, ADR rules, and `forge.config.json` stack packs).
- `forge hook pre|post|stop` enforces config protection, `--no-verify` blocking, Plankton PostToolUse auto-format/lint feedback, and Stop completion gating.
- `forge manifest sync --check` must report zero drift before shipping.
- `forge daemon start` keeps a warm kernel; `forge build-fast` builds the native client.

## Exit codes
`0` pass · `1` fixable failure · `2` blocked (boundary, preflight, premise) ·
`3` unknown side effect (observe before retry) · `78` auth/config error.
