---- MODULE InputScopeEquivalence ----
EXTENDS Naturals, Sequences, FiniteSets

Ordinary == {"tracked","untracked","literal-runtime"}
Metadata == {"git","nested-git","DS_Store","env","forge-bin","forge-cache","forge-run","forge-stage","forge-evidence","change-state"}
Dependencies == {"package","package-cache"}
Links == {"relative","absolute"}
Paths == Ordinary \cup Metadata \cup Dependencies \cup Links \cup {"external"}
VARIABLES path,phase,work,dep,copy,seatbelt,bwrap
vars == <<path,phase,work,dep,copy,seatbelt,bwrap>>
Init == /\ path \in Paths /\ phase="input" /\ work=FALSE /\ dep=FALSE /\ copy=FALSE /\ seatbelt=FALSE /\ bwrap=FALSE
Scan == /\ phase="input" /\ path#"external" /\ phase'="checked" /\ path'=path
 /\ work'=(path \in Ordinary \cup Links) /\ dep'=(path \in Dependencies)
 /\ copy'=(path \notin Metadata) /\ seatbelt'=(path \notin Metadata) /\ bwrap'=(path \notin Metadata)
RejectAlias == /\ phase="input" /\ path="external" /\ phase'="rejected"
 /\ UNCHANGED <<path,work,dep,copy,seatbelt,bwrap>>
Done == phase \in {"checked","rejected"} /\ UNCHANGED vars
Next == Scan \/ RejectAlias \/ Done
SourceBytesAgree == phase="checked" => ((work \/ dep)=copy /\ copy=seatbelt /\ seatbelt=bwrap)
BwrapPathOpen == bwrap \/ (phase="checked" /\ path="env")
PathReadAgreement == phase="checked" => (BwrapPathOpen=((work \/ dep) \/ path="env"))
ExternalRejected == phase="rejected" => path="external"
====
