---- MODULE SeatbeltPrivilegeLattice ----
EXTENDS Naturals, Sequences, FiniteSets

Rights == {"project","harness","extra","write","localhost","modelCLI"}
Options == [readOnly:BOOLEAN,isolated:BOOLEAN,local:BOOLEAN,denyLoop:BOOLEAN,cli:BOOLEAN,write:BOOLEAN,read:BOOLEAN]
Perm(o) == {"project"} \cup (IF o.isolated THEN {} ELSE {"harness"})
 \cup (IF o.read THEN {"extra"} ELSE {}) \cup (IF o.write /\ ~o.readOnly THEN {"write"} ELSE {})
 \cup (IF o.local /\ ~o.denyLoop THEN {"localhost"} ELSE {}) \cup (IF o.cli THEN {"modelCLI"} ELSE {})
VARIABLES outer, effective, previous, ended
vars == <<outer,effective,previous,ended>>
Init == /\ outer \in Options /\ effective=Perm(outer) /\ previous=effective /\ ended=FALSE
Nest == \E child \in Options:
  /\ ~ended /\ ~outer.cli /\ ~child.cli /\ effective'=effective \cap Perm(child) /\ previous'=effective /\ UNCHANGED <<outer,ended>>
Finish == /\ ~ended /\ ended'=TRUE /\ UNCHANGED <<outer,effective,previous>>
Done == ended /\ UNCHANGED vars
Next == Nest \/ Finish \/ Done
Contained == effective \subseteq previous /\ previous \subseteq Perm(outer)
====
