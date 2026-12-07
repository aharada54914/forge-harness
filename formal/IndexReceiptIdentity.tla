---- MODULE IndexReceiptIdentity ----
EXTENDS Naturals
\* With all other gates satisfied, resume consumes both receipts at the current inputs.
VARIABLES phase, head, files, staged, cache, verified, prepared
vars == <<phase, head, files, staged, cache, verified, prepared>>

Inputs == <<head, files, staged>>
Snapshot == <<Inputs, cache>>
ReceiptKey(s) == s[1]
\* CI substitutes each faulty key and requires the corresponding counterexample.
RawKey(s) == s
OmitStagedKey(s) == <<s[1][1], s[1][2]>>

Init == /\ phase = "new"
        /\ head = 0 /\ files = 0 /\ staged = 0 /\ cache = 0
        /\ verified = <<>> /\ prepared = <<>>
Verify == /\ phase = "new" /\ phase' = "verified" /\ verified' = Snapshot
          /\ UNCHANGED <<head, files, staged, cache, prepared>>
Prepare == /\ phase = "verified" /\ phase' = "prepared" /\ prepared' = Snapshot
           /\ UNCHANGED <<head, files, staged, cache, verified>>
Change == /\ phase \in {"new", "verified", "prepared"}
          /\ \/ /\ head' = 1-head /\ UNCHANGED <<files, staged, cache>>
             \/ /\ files' = 1-files /\ UNCHANGED <<head, staged, cache>>
             \/ /\ staged' = 1-staged /\ UNCHANGED <<head, files, cache>>
             \/ /\ cache' = 1-cache /\ UNCHANGED <<head, files, staged>>
          /\ UNCHANGED <<phase, verified, prepared>>
Resume == /\ phase = "prepared"
          /\ phase' = IF ReceiptKey(verified) = ReceiptKey(Snapshot)
                         /\ ReceiptKey(prepared) = ReceiptKey(Snapshot)
                      THEN "ready" ELSE "stale"
          /\ UNCHANGED <<head, files, staged, cache, verified, prepared>>
Done == /\ phase \in {"ready", "stale"} /\ UNCHANGED vars
Next == Verify \/ Prepare \/ Change \/ Resume \/ Done

SameInputs == verified[1] = Inputs /\ prepared[1] = Inputs
NoFalseStale == phase = "stale" => ~SameInputs
NoFalseReady == phase = "ready" => SameInputs
====
