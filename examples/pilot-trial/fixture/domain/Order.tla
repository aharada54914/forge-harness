---- MODULE Order ----
VARIABLE status
Init == status = "Open"
Confirm == status = "Open" /\ status' = "Confirmed"
Complete == status = "Confirmed" /\ status' = "Completed"
Finish == status = "Completed" /\ UNCHANGED status
Next == Confirm \/ Complete \/ Finish
OrderStatusSafe == status \in {"Open", "Confirmed", "Completed"}
====
