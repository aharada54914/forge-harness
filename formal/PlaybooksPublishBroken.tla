---- MODULE PlaybooksPublishBroken ----
EXTENDS Naturals, FiniteSets
CONSTANTS Hosts
VARIABLES phase, published, pointer, conflict
vars == <<phase, published, pointer, conflict>>

Init ==
  /\ phase = "publish"
  /\ published = {}
  /\ pointer = "old"
  /\ conflict \in Hosts \cup {"none"}

\* Pre-d28d53a: publishHostSkill wrote hosts one by one with no preflight.
PublishOne ==
  /\ phase = "publish"
  /\ \E h \in Hosts \ published:
       /\ IF conflict = h
            THEN /\ phase' = "failed"
                 /\ UNCHANGED published
            ELSE /\ published' = published \cup {h}
                 /\ phase' = IF published' = Hosts THEN "advance" ELSE "publish"
  /\ UNCHANGED <<pointer, conflict>>

AdvancePointer ==
  /\ phase = "advance"
  /\ pointer' = "new"
  /\ phase' = "done"
  /\ UNCHANGED <<published, conflict>>

Halt ==
  /\ phase \in {"done", "failed"}
  /\ UNCHANGED vars

Next == PublishOne \/ AdvancePointer \/ Halt

NoHalfPublish == phase = "failed" => published = {} /\ pointer = "old"
PointerImpliesAllHosts == pointer = "new" => published = Hosts
====
