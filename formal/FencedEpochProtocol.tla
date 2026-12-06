---- MODULE FencedEpochProtocol ----
EXTENDS Naturals, Sequences, FiniteSets

Workers == {"A","B"}
MaxLeases == 5
VARIABLES owner, phase, log, projection, expired, claims, seq
vars == <<owner,phase,log,projection,expired,claims,seq>>
Max(a,b) == IF a>b THEN a ELSE b
Last(l) == CHOOSE k \in 0..Len(l):
  /\ (k=0 \/ l[k].kind="commit") /\ \A i \in (k+1)..Len(l): l[i].kind="evict"
Init == /\ owner="none" /\ phase="idle" /\ log= <<>> /\ projection=0 /\ expired=FALSE /\ claims= <<>> /\ seq=0
\* token.seq is a durable high-water mark: each acquisition reserves Max(seq, Len(log))+1 before the lease exists.
Acquire == /\ owner="none" /\ Len(log)<3 /\ seq<MaxLeases /\ owner' \in Workers /\ phase'="held"
 /\ seq'=Max(seq,Len(log))+1 /\ claims'=Append(claims, <<owner',seq',Len(log)>>) /\ UNCHANGED <<log,projection,expired>>
Release == /\ phase="held" /\ owner'="none" /\ phase'="idle" /\ expired'=FALSE /\ UNCHANGED <<log,projection,claims,seq>>
Expire == /\ owner#"none" /\ ~expired /\ expired'=TRUE /\ UNCHANGED <<owner,phase,log,projection,claims,seq>>
Evict == /\ expired /\ Len(log)<3 /\ log'=Append(log,[kind |-> "evict", prev |-> Last(log), link |-> Len(log)])
 /\ owner'="none" /\ phase'="idle" /\ expired'=FALSE /\ UNCHANGED <<projection,claims,seq>>
StageEpoch == /\ phase="held" /\ ~expired /\ phase'="staged" /\ UNCHANGED <<owner,log,projection,expired,claims,seq>>
LinkEpoch == /\ phase="staged" /\ ~expired /\ Len(log)<3
 /\ log'=Append(log,[kind |-> "commit", prev |-> Last(log), link |-> Len(log)]) /\ phase'="linked"
 /\ UNCHANGED <<owner,projection,expired,claims,seq>>
CrashBeforeLink == /\ phase="staged" /\ phase'="crashed" /\ expired'=TRUE /\ UNCHANGED <<owner,log,projection,claims,seq>>
CrashAfterLink == /\ phase="linked" /\ phase'="crashed" /\ expired'=TRUE /\ UNCHANGED <<owner,log,projection,claims,seq>>
WriteState == /\ phase="linked" /\ ~expired /\ phase'="idle" /\ owner'="none" /\ projection'=Last(log)
 /\ UNCHANGED <<log,expired,claims,seq>>
Recover == /\ owner="none" /\ projection<Last(log) /\ projection'=Last(log) /\ UNCHANGED <<owner,phase,log,expired,claims,seq>>
Done == /\ (Len(log)=3 \/ seq=MaxLeases)
        /\ ((owner="none" /\ projection=Last(log)) \/ (owner#"none" /\ expired))
        /\ UNCHANGED vars
Next == Acquire \/ Release \/ Expire \/ Evict \/ StageEpoch \/ LinkEpoch \/ CrashBeforeLink \/ CrashAfterLink \/ WriteState \/ Recover \/ Done
UniqueAcquisitionToken == \A i,j \in 1..Len(claims): i<j => claims[i][2]<claims[j][2]
TokenAboveSlots == \A i \in 1..Len(claims): claims[i][2]>claims[i][3] /\ claims[i][2]<=seq
CommittedChain == \A i \in 1..Len(log): log[i].prev=Last(SubSeq(log,1,i-1))
WholeEpochHash == \A i \in 1..Len(log): log[i].link=i-1
ProjectionSafe == projection<=Last(log)
====
