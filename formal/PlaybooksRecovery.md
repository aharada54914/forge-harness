# Playbooks publication recovery

Run from this revision's `formal/` directory with TLC 1.7.4 and the JAR checksum pinned in [CI](../.github/workflows/tlc-playbooks-recovery.yml).

```sh
java -cp "$TLA2TOOLS" tlc2.TLC PlaybooksRecovery
java -cp "$TLA2TOOLS" tlc2.TLC -config PlaybooksRecoveryBroken PlaybooksRecovery
```

The first run should finish without an invariant violation. The second must return 12 with `PointerImpliesAllHosts` violated when a completed host is edited and the publisher skips readback.

[PlaybooksRecovery.tla](PlaybooksRecovery.tla) extends the preflight model. It covers four hosts, one publisher, one target version, and one previous or absent pointer. The unit of progress is a fully written host. A host with only some files written still needs publication. `Interrupt` keeps the old pointer. `Retry` assumes unchanged inputs and resumes at the remaining hosts. `HandEdit` represents an external edit to a completed host. A conflicting edit requires manual resolution.

| Model | [Implementation](../extensions/forge-playbooks/src/workspace.mjs) |
|---|---|
| Preflight and NoHalfPublish | preflightHostSkill checks existing host conflicts before any publication |
| PublishOne, Interrupt and Retry | publishHostSkill stages files via publishFile and checks existing contents via hostState |
| CheckAndAdvance and PointerImpliesAllHosts | generate calls verifyHosts before the current.json switch |

The final readback and pointer switch are one model step. Another writer acting between those operations, power failures, stale process locks, and eventual progress under repeated faults are outside this model. The [fault-injection tests](../extensions/forge-playbooks/test/publish-recovery.test.mjs) exercise actual file writes and retries.
