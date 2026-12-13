---- MODULE WindowsLaunchIdentity ----
EXTENDS Naturals

\* A path is represented by its resolved directory identity, not its spelling.
\* Directory 1 is the requested project. Directory 2 is unrelated. 0 is missing.
VARIABLES phase, long, alias, granted, started, isolated, accepted
vars == <<phase, long, alias, granted, started, isolated, accepted>>

Init == /\ phase = "resolve"
        /\ long \in BOOLEAN /\ alias \in 0..2
        /\ granted = 0 /\ started = 0 /\ isolated = FALSE /\ accepted = FALSE

Target == IF long THEN alias ELSE 1
Resolve == /\ phase = "resolve"
           /\ granted' = 1
           /\ phase' = IF Target = 1 THEN "prepared" ELSE "blocked"
           /\ UNCHANGED <<long, alias, started, isolated, accepted>>

\* A cached junction can disappear or point elsewhere between invocations.
Retarget == /\ phase = "prepared" /\ long
            /\ alias' \in 0..2
            /\ UNCHANGED <<phase, long, granted, started, isolated, accepted>>

CheckIdentity(actual, expected) == actual = expected
TrustCachedName(actual, expected) == actual # 0
RequireBoundary(ok) == ok
IgnoreBoundary(ok) == TRUE
Launch == /\ phase = "prepared"
          /\ phase' = "checked"
          /\ isolated' \in BOOLEAN
          /\ started' = IF CheckIdentity(Target, granted) THEN Target ELSE 0
          /\ UNCHANGED <<long, alias, granted, accepted>>
Finish == /\ phase = "checked"
          /\ accepted' = (started # 0 /\ RequireBoundary(isolated))
          /\ phase' = "done"
          /\ UNCHANGED <<long, alias, granted, started, isolated>>
Terminal == /\ phase \in {"done", "blocked"} /\ UNCHANGED vars
Next == Resolve \/ Retarget \/ Launch \/ Finish \/ Terminal

SameProject == started # 0 => started = 1 /\ started = granted
FailClosed == accepted => isolated /\ started # 0
Usable == phase = "done" /\ Target = 1 /\ isolated => accepted
====
