---- MODULE HostHookAdvisory ----
EXTENDS Naturals, Sequences, FiniteSets

Hosts == {"claude-code","codex","copilot","antigravity"}
Outcomes == {"allow","policyWarning","unknown","daemonTimeout","childHang","malformedStdout","pipeFull"}
VARIABLES host, outcome, boundary, dangerous, phase, warning, validFrame, success, grant
vars == <<host,outcome,boundary,dangerous,phase,warning,validFrame,success,grant>>
Init == /\ host \in Hosts /\ outcome \in Outcomes /\ boundary \in BOOLEAN /\ dangerous \in BOOLEAN
 /\ phase="request" /\ warning=FALSE /\ success=FALSE /\ validFrame=FALSE /\ grant=FALSE
Result(w,f) == /\ phase="request" /\ warning'=w /\ validFrame'=f
 /\ success'=TRUE /\ phase'="returned"
 /\ grant'=(boundary \/ host \notin {"antigravity","copilot"})
 /\ UNCHANGED <<host,outcome,boundary,dangerous>>
Permit == outcome="allow" /\ ~dangerous /\ Result(FALSE,TRUE)
Warn == (dangerous \/ outcome#"allow") /\ outcome#"pipeFull" /\ Result(TRUE,TRUE)
OutputUnavailable == outcome="pipeFull" /\ Result(TRUE,FALSE)
Done == phase="returned" /\ UNCHANGED vars
Next == Permit \/ Warn \/ OutputUnavailable \/ Done
AdvisoryOnly == phase="returned" => (success /\ (warning = (dangerous \/ outcome#"allow")))
AtomicEnvelope == phase="returned" => (validFrame = (outcome#"pipeFull"))
GrantBound == (host \in {"antigravity","copilot"} /\ ~boundary) => ~grant
====
