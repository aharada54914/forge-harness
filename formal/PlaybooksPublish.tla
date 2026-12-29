---- MODULE PlaybooksPublish ----
EXTENDS Naturals, FiniteSets
CONSTANTS Hosts
VARIABLES phase, published, pointer, conflict
vars == <<phase, published, pointer, conflict>>

Init ==
  /\ phase = "start"
  /\ published = {}
  /\ pointer = "old"
  /\ conflict \in Hosts \cup {"none"}

\* generate() calls preflightHostSkill before any host write or current.json move.
Preflight ==
  /\ phase = "start"
  /\ phase' = IF conflict = "none" THEN "publish" ELSE "failed"
  /\ UNCHANGED <<published, pointer, conflict>>

PublishOne ==
  /\ phase = "publish"
  /\ \E h \in Hosts \ published:
       /\ published' = published \cup {h}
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

Next == Preflight \/ PublishOne \/ AdvancePointer \/ Halt

\* A conflicting host file must fail before current.json moves and before any host skill appears.
NoHalfPublish == phase = "failed" => published = {} /\ pointer = "old"
PointerImpliesAllHosts == pointer = "new" => published = Hosts
ConflictPreventsPublish ==
  conflict # "none" =>
    /\ published = {}
    /\ pointer = "old"
    /\ phase \in {"start", "failed"}
====
