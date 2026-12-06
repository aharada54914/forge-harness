---- MODULE JcsCanonicalBijection ----
EXTENDS Naturals, Sequences, FiniteSets

Atoms == {<<"null",0>>,<<"bool",0>>,<<"bool",1>>,<<"num",0>>,<<"num",1>>,<<"str",0>>,<<"str",1>>}
Values == Atoms \cup {<<"arr",x,y>>: x,y \in Atoms} \cup {<<"obj",x,y>>: x,y \in Atoms}
\* Tokens stand for delimited JSON productions; the TS differential checks actual UTF-8 text.
Entries(v,p) == IF p=0 THEN <<<<"a",v[2]>>,<<"b",v[3]>>>> ELSE <<<<"b",v[3]>>,<<"a",v[2]>>>>
Encode(v,p) == IF v[1]#"obj" THEN v ELSE
  LET e == Entries(v,p)
      first == IF e[1][1]="a" THEN 1 ELSE 2
      second == IF first=1 THEN 2 ELSE 1
  IN <<"obj",e[first][2],e[second][2]>>
VARIABLES value, order, encoded, phase
vars == <<value,order,encoded,phase>>
Init == /\ value \in Values /\ order \in 0..1 /\ encoded= <<>> /\ phase="input"
Canonicalize == /\ phase="input" /\ encoded'=Encode(value,order)
 /\ phase'="encoded" /\ UNCHANGED <<value,order>>
Done == phase="encoded" /\ UNCHANGED vars
Next == Canonicalize \/ Done
InsertionOrder == phase="encoded" => encoded=Encode(value,1-order)
Injective == phase="encoded" => \A other \in Values: (Encode(other,0)=encoded) => other=value
====
