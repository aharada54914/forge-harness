# DOMAINS verification pitfalls

Use only disposable examples under the permissions in the parent guidance. Check local tool versions first.

## False passes in TLA+
| It looks green because | Detect it |
|---|---|
| deadlock checking is off (`-deadlock`, or `CHECK_DEADLOCK FALSE`) | search the command and the `.cfg`. If the machine may stop, write a `Terminating` action instead |
| a `CONSTRAINT` or `ACTION_CONSTRAINT` cuts off states | state it with the result. Rerun with a looser one; the invariant must still hold and the distinct state count must grow |
| `Init` or `Next` can never be true | the run finds 0 or 1 distinct states |
| an action never fires | `-coverage 1`; every action has a count above 0 |
| the invariant is not in the `.cfg` | the log lists what was checked. Plant `Inv == FALSE` once; it must fail |
| the invariant is an implication whose left side never holds | add the left side negated as an invariant. TLC must violate it |
| the constants are too small for the bug | two processes cannot show a bug that needs three. Justify each constant |
| liveness holds only because of strong fairness | drop to `WF_vars`. If it breaks, the implementation must really give strong fairness |
| symmetry, or a state or action constraint, together with a liveness property | TLC warns that both combinations are dangerous. Remove them for the liveness run |
| `-simulate` found nothing | it samples. It never supports "verified" |
| the run was stopped, or memory or the depth ran out | only "Model checking completed" counts. Everything else is UNKNOWN |

TLC exit codes: 0 no error, 10 assumption, 11 deadlock, 12 safety violation, 13 liveness violation, 14 assertion, 75 to 77 evaluation failure, 150 parse error, 151
config error, 152 state space too large, 153 system error. A planted mutant counts as killed only for 11 to 14 with the expected invariant named. Code 75 or 150 is a broken mutant.

## Apalache: bounded and inductive
A plain run is a bounded result. Write "no violation within N steps". For a result at any depth prove three things:
```
apalache-mc check --init=Init   --inv=IndInv --length=0 Spec.tla
apalache-mc check --init=IndInv --inv=IndInv --length=1 Spec.tla
apalache-mc check --init=IndInv --inv=Safety --length=0 Spec.tla
```
- All three must pass. The second fails when the invariant is too weak: strengthen it, do not raise the length.
- `IndInv` must fix the type of every variable. If it is unsatisfiable, the last two pass for nothing. Check `--init=IndInv --inv=FalseInv --length=0` with
  `FalseInv == FALSE`; it must report a violation.
- `--no-deadlock` turns off deadlock reports.

## Lean 4
| It looks green because | Detect it |
|---|---|
| `sorry` compiles with only a warning | `lake build --wfail`; report remaining placeholders as unproven |
| the `sorry` sits in a lemma, not in the theorem | `#print axioms Theorem` follows dependencies. `sorryAx` means incomplete |
| a new `axiom` states the conclusion | the same command. Only `propext`, `Classical.choice` and `Quot.sound` are standard |
| `native_decide` trusts the compiler | an axiom with `_native` in its name appears. Name it in the report |
| the file is not part of a default target | `lake build` and `lake check` look at default targets only. Build the module by name |
| the hypotheses contradict each other | prove an example that satisfies all of them |
| the theorem is weaker than the requirement | a person who knows the domain compares it with the sentence in the requirement. No tool can |
| the definition is trivial (a `Prop` that unfolds to `True`) | prove that a known bad case does **not** satisfy it |

- Pin the axioms in the file, so a later change breaks the build:
```lean
/-- info: 'Ledger.balance_nonneg' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms Ledger.balance_nonneg
```
- Building Lean projects runs code. Use only trusted inputs and the project’s authorized verification environment. Check the local lake check version and report any non-standard axioms.
- For a proof written by an agent, `lake comparator` checks that its statement equals a trusted challenge file. The human owns that file.

## The model against the code
A verified model says nothing about code that differs from it.
1. Map each spec action to one function and each spec variable to one field. An action without code, or a write to the state without an action, is a finding.
2. Check generated types against the model and test boundary imports.
3. Turn each counterexample and each killed mutant into a unit test on the code.
4. Replay traces: drive the real code with random action sequences and check the same invariants after each step (property test).
5. List what the model leaves out: time, retries, message loss, partial failure, more than one node, integer limits. Each is an open risk.

## Mutants worth planting
- Remove one guard from an action, for example `balance >= amount`. The safety invariant must be the one that fails.
- Swap two writes, or split one atomic action into two steps. If nothing fails, the model does not show the interleaving you worry about.

## Words to use in the report
| Result | Say |
|---|---|
| TLC completed | "holds in all N distinct states with these constants and constraints" |
| Apalache bounded | "no violation within N steps" |
| inductive invariant | "holds at any depth for these constants" |
| Lean, standard axioms only | "proved, from these axioms, for this statement" |
| stopped, out of memory, simulation | "unknown" |
