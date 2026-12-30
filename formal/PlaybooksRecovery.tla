---- MODULE PlaybooksRecovery ----
EXTENDS PlaybooksPublish
CONSTANT CheckHosts

\* A version is usable only once current.json points at it. "old" includes no pointer.
\* A host is in published once every file matches. An interrupted host needs a retry.
Interrupt ==
  /\ (phase = "publish" \/ (phase = "advance" /\ published = Hosts))
  /\ phase' = "incomplete"
  /\ UNCHANGED <<published, pointer, conflict>>

Retry ==
  /\ phase = "incomplete"
  /\ phase' = IF published = Hosts THEN "advance" ELSE "publish"
  /\ UNCHANGED <<published, pointer, conflict>>

\* A hand edit after preflight can invalidate a completed host.
HandEdit ==
  /\ phase \in {"publish", "advance", "incomplete"}
  /\ \E h \in published:
       /\ published' = published \ {h}
  /\ phase' = IF phase = "advance" THEN "advance" ELSE "blocked"
  /\ UNCHANGED <<pointer, conflict>>

CheckAndAdvance ==
  /\ phase = "advance"
  /\ IF CheckHosts /\ published # Hosts
        THEN /\ phase' = "blocked"
             /\ UNCHANGED <<published, pointer, conflict>>
        ELSE AdvancePointer

RecoveryNext ==
  \/ Preflight
  \/ PublishOne
  \/ Interrupt
  \/ Retry
  \/ HandEdit
  \/ CheckAndAdvance
  \/ Halt
  \/ (phase = "blocked" /\ UNCHANGED vars)

IncompleteKeepsPointer == phase # "done" => pointer = "old"
====
