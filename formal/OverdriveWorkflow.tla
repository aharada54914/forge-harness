---- MODULE OverdriveWorkflow ----
EXTENDS Naturals, Sequences, FiniteSets

VARIABLES phase, tier, mode, independent, grant, door, failures, drift, gate, hotfix, implemented
vars == <<phase,tier,mode,independent,grant,door,failures,drift,gate,hotfix,implemented>>
Terminal == {"DELIVERED","RECONCILED"}
Edges(p) == CASE p="INIT" -> {"SCOPING","HOTFIX_EXPEDITED"}
 [] p="SCOPING" -> {"SPEC_EVALUATING","SPEC_APPROVED","BLOCKED","FAILED"}
 [] p="SPEC_EVALUATING" -> {"SPEC_APPROVED","SCOPING","BLOCKED","FAILED"}
 [] p="SPEC_APPROVED" -> {"IMPLEMENTING","BLOCKED"}
 [] p="IMPLEMENTING" -> {"SELF_CHECKING","BLOCKED","FAILED"}
 [] p="SELF_CHECKING" -> {"EVALUATING","READY_TO_SHIP","IMPLEMENTING","BLOCKED","FAILED","UNKNOWN"}
 [] p="EVALUATING" -> {"READY_TO_SHIP","IMPLEMENTING","BLOCKED","FAILED"}
 [] p="READY_TO_SHIP" -> {"DELIVERED","IMPLEMENTING","BLOCKED"}
 [] p="HOTFIX_EXPEDITED" -> {"RECONCILING","BLOCKED","FAILED","UNKNOWN"}
 [] p="RECONCILING" -> {"RECONCILED","BLOCKED","FAILED"}
 [] p="UNKNOWN" -> {"SELF_CHECKING","RECONCILING","BLOCKED","FAILED"}
 [] p="BLOCKED" -> {"SCOPING","SELF_CHECKING","RECONCILING","FAILED"}
 [] p="FAILED" -> {"SCOPING"}
 [] OTHER -> {}
Issues(p,q) == (p \in {"SCOPING","SPEC_EVALUATING"} /\ q="SPEC_APPROVED")
 \/ (p \in {"HOTFIX_EXPEDITED","BLOCKED"} /\ q="RECONCILING") \/ (p="BLOCKED" /\ q="SELF_CHECKING")
Protected == IF mode="governed" /\ tier=0 THEN {"RECONCILED","RECONCILING","DELIVERED"}
 ELSE {"RECONCILED","RECONCILING","DELIVERED","SPEC_APPROVED","SELF_CHECKING","EVALUATING","READY_TO_SHIP","IMPLEMENTING"}
Healthy == independent /\ ~drift /\ gate="fresh" /\ ~door
Init == /\ phase="INIT" /\ implemented=FALSE /\ tier \in 0..2 /\ mode \in {"overdrive","governed"}
        /\ independent \in BOOLEAN /\ grant \in BOOLEAN /\ door \in BOOLEAN
        /\ failures \in 0..2 /\ drift \in BOOLEAN /\ gate \in {"missing","fresh","stale"}
        /\ hotfix \in (IF tier=2 THEN BOOLEAN ELSE {FALSE})
StepTo(q) == /\ q \in Edges(phase)
  /\ implemented'=(implemented \/ q="IMPLEMENTING")
  /\ (q \in {"HOTFIX_EXPEDITED","RECONCILING","RECONCILED"} => hotfix)
  /\ (hotfix /\ phase="INIT" => q="HOTFIX_EXPEDITED")
  /\ (tier>0 => <<phase,q>> \notin {<<"SCOPING","SPEC_APPROVED">>,<<"SELF_CHECKING","READY_TO_SHIP">>})
  /\ (q="IMPLEMENTING" /\ phase \in {"SELF_CHECKING","EVALUATING"} => failures<2)
  /\ (q \in Protected => grant \/ (mode="overdrive" /\ Issues(phase,q)))
  /\ (q="DELIVERED" => Healthy)
  /\ phase'=q /\ grant'=(q#"BLOCKED" /\ (grant \/ (mode="overdrive" /\ Issues(phase,q))))
  /\ UNCHANGED <<tier,mode,independent,door,failures,drift,gate,hotfix>>
\* unblockTarget reads whether IMPLEMENTING ever occurred in the ledger history.
RecoveryTarget == IF hotfix THEN "RECONCILING" ELSE IF implemented THEN "SELF_CHECKING" ELSE "SCOPING"
RequestFreshGrant(q) == q#"SCOPING" /\ mode="overdrive"
LegacyRequestFreshGrant(q) == q#"SCOPING"
UnblockTo(q) == /\ q=RecoveryTarget /\ failures<2
                /\ (RequestFreshGrant(q) => mode="overdrive")
                /\ (mode="overdrive" /\ q#"SCOPING" => RequestFreshGrant(q))
                /\ StepTo(q)
Advance == \E q \in Edges(phase):
           IF phase="BLOCKED" /\ q#"FAILED" THEN UnblockTo(q) ELSE StepTo(q)
Restore == /\ phase \notin Terminal /\ UNCHANGED implemented
 /\ ((grant#TRUE /\ grant'=TRUE /\ UNCHANGED <<phase,tier,mode,hotfix,independent,door,failures,drift,gate>>) \/
     (independent#TRUE /\ independent'=TRUE /\ UNCHANGED <<phase,tier,mode,hotfix,grant,door,failures,drift,gate>>) \/
     (door#FALSE /\ door'=FALSE /\ UNCHANGED <<phase,tier,mode,hotfix,grant,independent,failures,drift,gate>>) \/
     (failures#0 /\ failures'=0 /\ UNCHANGED <<phase,tier,mode,hotfix,grant,independent,door,drift,gate>>) \/
     (drift#FALSE /\ drift'=FALSE /\ UNCHANGED <<phase,tier,mode,hotfix,grant,independent,door,failures,gate>>) \/
     (gate#"fresh" /\ gate'="fresh" /\ UNCHANGED <<phase,tier,mode,hotfix,grant,independent,door,failures,drift>>))
Done == phase \in Terminal /\ UNCHANGED vars
Next == Advance \/ Restore \/ Done
DeliverySound == phase="DELIVERED" => Healthy
\* The caller reverified isolation and the exit predicate. A governed approval, when needed, is current.
RecoveryAvailable == (phase="BLOCKED" /\ failures<2
                       /\ (mode="overdrive" \/ RecoveryTarget \notin Protected \/ grant))
                     => ENABLED (Advance /\ phase'=RecoveryTarget)
PremiseRequired == (phase="BLOCKED" /\ failures=2) => ~ENABLED (Advance /\ phase'=RecoveryTarget)
====
