---- MODULE WaiverBranchOwnership ----
EXTENDS Naturals, Sequences, FiniteSets

VARIABLES edited, advanced, claim, actor, phase, allowed
vars == <<edited,advanced,claim,actor,phase,allowed>>
Ancestors(c) == CASE c="PR" -> {"PR","base"} [] c="main2" -> {"main2","base"} [] OTHER -> {"base"}
Owners(c) == CASE c="base" -> {"alice"} [] c="main2" -> {"carol"} [] edited -> {"bob"} [] OTHER -> {"alice"}
Init == /\ edited \in BOOLEAN /\ advanced \in BOOLEAN /\ claim \in {"base","PR","main2"}
 /\ actor \in {"alice","bob","carol"} /\ phase="review" /\ allowed=FALSE
Review == LET tip == IF advanced THEN "main2" ELSE "base"
              common == Ancestors(tip) \cap Ancestors("PR")
          IN /\ phase="review" /\ phase'="checked"
             /\ allowed'=(common={claim} /\ actor \in Owners(claim))
             /\ UNCHANGED <<edited,advanced,claim,actor>>
Done == phase="checked" /\ UNCHANGED vars
Next == Review \/ Done
BaseOwns == allowed => claim="base" /\ actor \in Owners("base")
RealOwnerAccepted == phase="checked" /\ actor="alice" /\ claim="base" => allowed
====
