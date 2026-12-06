---- MODULE HostHookFailClosed ----
EXTENDS Naturals, Sequences, FiniteSets

Hosts == {"claude-code","codex","copilot","antigravity"}
Outcomes == {"allow","policyDeny","daemonTimeout","childHang","malformedStdout","pipeFull"}
VARIABLES host, outcome, boundary, dangerous, phase, allow, validFrame, success, grant
vars == <<host,outcome,boundary,dangerous,phase,allow,validFrame,success,grant>>
Init == /\ host \in Hosts /\ outcome \in Outcomes /\ boundary \in BOOLEAN /\ dangerous \in BOOLEAN
 /\ phase="request" /\ allow=FALSE /\ success=FALSE /\ validFrame=FALSE /\ grant=FALSE
Result(a,f) == /\ phase="request" /\ allow'=a /\ validFrame'=f
 /\ success'=(f /\ (a \/ host="antigravity")) /\ phase'="returned"
 /\ grant'=(boundary \/ host \notin {"antigravity","copilot"})
 /\ UNCHANGED <<host,outcome,boundary,dangerous>>
Permit == outcome="allow" /\ ~dangerous /\ Result(TRUE,TRUE)
Deny == (dangerous \/ outcome#"allow") /\ outcome#"pipeFull" /\ Result(FALSE,TRUE)
OutputUnavailable == outcome="pipeFull" /\ Result(FALSE,FALSE)
Done == phase="returned" /\ UNCHANGED vars
Next == Permit \/ Deny \/ OutputUnavailable \/ Done
DangerDenied == dangerous => ~allow
AtomicEnvelope == (host="antigravity" /\ success) => validFrame
GrantBound == (host \in {"antigravity","copilot"} /\ ~boundary) => ~grant
====
