---- MODULE SideEffectObservation ----
EXTENDS Naturals, Sequences, FiniteSets

VARIABLES pack, phase, t, ids, engine, limits, reviewed
vars == <<pack,phase,t,ids,engine,limits,reviewed>>
Init == /\ pack \in {"SQL","Cloud"} /\ phase=(IF pack="SQL" THEN "UNKNOWN" ELSE "SYNTHESIZED")
 /\ t \in {"old","before","completed","now","future"} /\ engine \in BOOLEAN /\ limits \in BOOLEAN
 /\ ids \in {"exact","prefix","extra","changeRef"} /\ reviewed=FALSE
Move(p) == /\ phase'=p /\ UNCHANGED <<pack,t,ids,engine,limits,reviewed>>
Attest == phase="SYNTHESIZED" /\ Move("ATTESTED")
Preview == phase="ATTESTED" /\ Move("PREVIEW_READY")
Apply == phase="PREVIEW_READY" /\ Move("APPLIED")
Uncertain == phase="APPLIED" /\ Move("UNKNOWN")
Fresh == t \in {"completed","now"}
Observe == /\ ~reviewed /\ phase \in {"UNKNOWN","APPLIED"} /\ reviewed'=TRUE
 /\ UNCHANGED <<pack,t,ids,engine,limits>>
 /\ phase'=(IF pack="Cloud" THEN (IF Fresh /\ ids="exact" THEN "VERIFIED" ELSE "UNKNOWN")
     ELSE IF Fresh /\ engine /\ limits THEN
       CASE ids="exact" -> "IN_SYNC" [] ids="prefix" -> "PENDING" [] OTHER -> "DRIFTED"
     ELSE "UNKNOWN")
Done == reviewed /\ UNCHANGED vars
Next == Attest \/ Preview \/ Apply \/ Uncertain \/ Observe \/ Done
FreshObservation == phase \in {"VERIFIED","IN_SYNC","PENDING"} => Fresh
VerifiedResources == phase="VERIFIED" => ids="exact"
SqlBinding == phase \in {"IN_SYNC","PENDING"} => engine /\ limits
====
