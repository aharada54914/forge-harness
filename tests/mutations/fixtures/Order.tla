---- MODULE Order ----
VARIABLE state
Init == state = "new"
Ship == state = "new" /\ state' = "shipped"
Close == state = "shipped" /\ state' = "closed"
Done == state = "closed" /\ state' = "closed"
Next == Ship \/ Close \/ Done
OrderSafety == state \in {"new", "shipped", "closed"}
====
