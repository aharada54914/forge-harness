---- MODULE Forge ----
VARIABLES intent, phase, edited, result
Init == /\ intent \in {"inspect", "change"}
        /\ phase = "scope"
        /\ edited = FALSE
        /\ result = "unknown"
Next == \/ /\ phase = "scope"
           /\ phase' = IF intent = "inspect" THEN "report" ELSE "check"
           /\ edited' = (intent = "change")
           /\ UNCHANGED <<intent, result>>
        \/ /\ phase = "check"
           /\ result' \in {"pass", "fail", "blocked"}
           /\ phase' = IF result' = "fail" THEN "diagnose" ELSE "report"
           /\ UNCHANGED <<intent, edited>>
        \/ /\ phase = "diagnose"
           /\ phase' \in {"check", "report"}
           /\ UNCHANGED <<intent, edited, result>>
        \/ /\ phase = "report"
           /\ UNCHANGED <<intent, phase, edited, result>>
ReadOnly == intent = "inspect" => ~edited
Evidence == phase = "report" /\ edited => result # "unknown"
====
