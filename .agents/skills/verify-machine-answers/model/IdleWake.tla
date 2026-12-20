----------------------------- MODULE IdleWake -----------------------------
EXTENDS Holds

CONSTANT Automatic
VARIABLE idleStopped
waking == <<all, idleStopped>>

CanWake == idleStopped /\ row.desired = "stopped" /\ row.state = "made.settled"

Visit(i) ==
  /\ holds[i] # "new"
  /\ Submit(i, "running", FALSE, NoProbe, CanWake)

NewCommand ==
  \E k \in Everyone : requests[k].pc = "idle" /\ requests'[k].pc \in {"wait", "ready"}

WakeNext ==
  /\ IF requests[Automatic].pc = "idle"
     THEN /\ Submit(Automatic, "stopped", FALSE, NoProbe, TRUE)
          /\ idleStopped' = TRUE
     ELSE \/ /\ Change \/ (\E i \in Tokens : Visit(i))
             /\ idleStopped' = IF NewCommand THEN FALSE ELSE idleStopped
          \/ /\ Drive \/ (\E i \in Tokens : Hold(i) \/ Release(i))
             /\ UNCHANGED idleStopped
  /\ Track

WakeSpec ==
  /\ HeldInit /\ vm = "running" /\ idleStopped = FALSE
  /\ [][WakeNext]_waking

Accepted(k) == k \in Pending \/ requests[k].vmAt # None

IdleOrigin ==
  idleStopped = (Accepted(Automatic) /\ ~Accepted(Creator) /\ (\A i \in Tokens : ~Accepted(i)))

IdleAdmission ==
  [][ \A i \in Tokens : requests[i].pc = "idle" /\ requests'[i].pc # "idle" =>
        IF i \notin Renewable THEN requests'[i].res = "holdLost"
        ELSE IF Busy THEN requests'[i].res = "busy"
        ELSE IF AtRest /\ row.desired = "stopped" /\ idleStopped
             THEN i \in Pending'
             ELSE requests'[i].res = "notIdle"
    ]_waking
=============================================================================
