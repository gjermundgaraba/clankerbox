------------------------------- MODULE Holds -------------------------------
EXTENDS MachineAnswers

VARIABLES holds, commands, revision, readAt, probe, reversedAt
usage == <<holds, commands>>
all == <<vars, usage, revision, readAt, probe, reversedAt>>

Empty == Idle @@ [force |-> FALSE]
NoProbe == [at |-> 0, seen |-> None, force |-> FALSE]
Tokens == 1..2
Renewable == {i \in Tokens : holds[i] = "live"}
Live == Renewable \cup commands
Busy == Pending # {} \/ Phase(row) \notin Resting
Admit == planeUp /\ ~Busy /\ row.desired # "deleted"
AtRest == Phase(row) = "settled" /\ Pending = {}

HeldInit ==
  /\ \E power \in {"running", "stopped"} :
       Initial([Absent EXCEPT !.state = "made.settled", !.desired = power,
                !.confirmed = TRUE, !.prepared = power = "running"], power, Empty)
  /\ holds = [i \in Tokens |-> "new"]
  /\ commands = {}
  /\ revision = 1
  /\ reversedAt = 0
  /\ readAt = 0
  /\ probe = NoProbe

Hold(i) ==
  /\ \/ Admit /\ holds[i] = "new" /\ (i = 1 \/ holds[1] # "new")
     \/ planeUp /\ i \in Renewable
  /\ holds' = [holds EXCEPT ![i] = "live"]
  /\ UNCHANGED <<vars, probe, commands>>

Release(i) ==
  /\ i \in Live
  /\ UNCHANGED commands
  /\ holds' = IF i \in Renewable THEN [holds EXCEPT ![i] = "ended"] ELSE holds
  /\ UNCHANGED <<vars, probe>>

Promote(i) ==
  /\ Admit /\ i \in Renewable
  /\ commands' = commands \cup {i}
  /\ holds' = [holds EXCEPT ![i] = "consumed"]
  /\ UNCHANGED <<vars, probe>>

ConfirmExit(i) ==
  /\ planeUp /\ i \in commands
  /\ commands' = commands \ {i}
  /\ holds' = [holds EXCEPT ![i] = "ended"]
  /\ UNCHANGED <<vars, probe>>

Refuse(k, q, reason) ==
  /\ requests' = [requests EXCEPT ![k] = [q EXCEPT !.pc = "done", !.res = reason]]
  /\ UNCHANGED <<row, usage>>

Accept(k, q, noop) ==
  LET event == IF q.d = "deleted" THEN "delete" ELSE "ask:" \o q.d
      asked == Row(row, event, NoOp)
  IN /\ row' = IF noop THEN Row(asked, "read:stopped", NoOp) ELSE asked
     /\ requests' = [requests EXCEPT ![k] = Outcome(q, row')]
     /\ IF q.force /\ ~noop
        THEN /\ holds' = [i \in Tokens |-> IF i \in Live THEN "ended" ELSE holds[i]]
             /\ commands' = {}
        ELSE UNCHANGED usage

Submit(k, d, force, sample, eligible) ==
  /\ planeUp
  /\ UNCHANGED <<planeUp, inputsAvailable, read, knownHostBoot, hostReachable,
                 deliveries, nextOp, hostVars, worldVars>>
  /\ LET q == [Empty EXCEPT !.d = d, !.pc = "wait", !.pre = drift, !.force = force]
         checking == sample.at # 0
         needsProbe == d = "stopped" /\ Live # {} /\ ~checking
     IN IF requests[k].pc # "idle"
        THEN UNCHANGED <<requests, row, usage>>
        ELSE IF d = "running" /\ k \notin Renewable THEN Refuse(k, q, "holdLost")
        ELSE IF row.state = "absent" THEN Refuse(k, q, "notFound")
        ELSE IF Busy \/ (row.desired = "deleted" /\ d # "deleted")
             THEN Refuse(k, q, "busy")
        ELSE IF ~eligible THEN Refuse(k, q, "notIdle")
        ELSE IF needsProbe THEN probe = NoProbe /\ UNCHANGED <<requests, row, usage>>
        ELSE IF checking /\ sample.at # revision THEN Refuse(k, q, "conflict")
        ELSE IF sample.seen = "unknown" THEN Refuse(k, q, "checkFailed")
        ELSE IF sample.seen = "stopped" THEN Accept(k, q, TRUE)
        ELSE IF d # "running" /\ ~force /\ (Live # {} \/ checking)
             THEN Refuse(k, q, "held")
        ELSE Accept(k, q, FALSE)
  /\ IF sample.at # 0 THEN probe' = NoProbe
     ELSE IF requests[k].pc = "idle" /\ requests'[k].pc = "idle"
     THEN \E seen \in Observations \cup {"unknown"} :
            probe' = [at |-> revision, seen |-> seen, force |-> force]
     ELSE UNCHANGED probe

Change ==
  \/ \E d \in Desires, f \in BOOLEAN : Submit(Creator, d, f, NoProbe, TRUE)
  \/ /\ probe # NoProbe
     /\ Submit(Creator, "stopped", probe.force, probe, TRUE)

Arrive ==
  \/ Change
  \/ /\ holds[1] # "new"
     /\ \E k \in Clients : Submit(k, "running", FALSE, NoProbe, TRUE)

Reverse ==
  /\ vm = "stopped" /\ reversedAt = 0
  /\ \/ AtRest /\ row.desired = "stopped"
     \/ row.state = "made.failed" /\ drift = DriftRead
  /\ read = NoRead /\ probe = NoProbe
  /\ vm' = "running" /\ drift' = "reversed"
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot, hostReachable,
                 hostBoot, highestSeqThisBoot, hostOperation, deliveries,
                 vmChangesPerOp, requests, nextOp, faults, crashes, partitions, restarts,
                 drops, late, hostKeepsTombstone, usage, probe>>

Apply ==
  /\ planeUp /\ read # NoRead
  /\ IF readAt # revision
        \/ (AtRest /\ row.desired = "stopped" /\ read.seen \in {"running", "restricted"} /\ Live # {})
     THEN /\ read' = NoRead
          /\ UNCHANGED <<row, planeUp, inputsAvailable, knownHostBoot, hostReachable,
                         deliveries, requests, nextOp, hostVars, worldVars>>
     ELSE Decide

Drive ==
  \/ /\ Crash /\ probe' = NoProbe /\ UNCHANGED usage
  \/ /\ UNCHANGED <<usage, probe>>
     /\ \/ AtRest /\ probe = NoProbe /\ Drift
        \/ Read /\ Phase(row) # "failed" /\ faults' = faults
        \/ Apply \/ Revive
        \/ Send \/ Deliver \/ HostStep \/ Collect
        \/ HostFail /\ Pending # {}
        \/ \E k \in Everyone : Answer(k)

Track ==
  /\ revision' = IF row' = row THEN revision ELSE revision + 1
  /\ reversedAt' = IF drift # "reversed" /\ drift' = "reversed" THEN revision ELSE reversedAt
  /\ readAt' = IF read' = NoRead THEN 0 ELSE IF read = NoRead THEN revision ELSE readAt

FairDriver ==
  /\ WF_vars(Apply) /\ WF_vars(Revive)
  /\ WF_vars(Read /\ Phase(row) # "failed" /\ faults' = faults)
  /\ WF_vars(Send) /\ WF_vars(Deliver) /\ WF_vars(HostStep) /\ WF_vars(Collect)

HeldNext ==
  /\ \/ \E i \in Tokens : Hold(i) \/ Release(i) \/ Promote(i) \/ ConfirmExit(i)
     \/ Arrive
     \/ Reverse
     \/ Drive
  /\ Track

HeldSpec ==
  /\ HeldInit /\ [][HeldNext]_all
  /\ FairDriver

Reversed == reversedAt = revision /\ row.desired = "stopped" /\ vm = "running"

HeldRestTrue == RestTrue \/ Reversed

Shown(seen) ==
  IF AtRest /\ seen = "missing" THEN "lost"
  ELSE IF AtRest /\ (seen = "restricted" \/ row.err \/ (seen \in {"stopped", "running"} /\ seen # row.desired))
  THEN "failed" ELSE Phase(row)

Ready(seen) ==
  AtRest /\ row.prepared /\ row.desired = "running" /\ row.startup = None /\ ~row.err /\ seen = "running"

ViewTrue ==
  /\ AtRest => Shown("missing") = "lost" /\ ~Ready("missing")
  /\ \A seen \in Observations :
       /\ Shown(seen) = "settled" /\ vm \in {"stopped", "running"} => row.desired = vm
       /\ AtRest /\ (seen = "restricted" \/ row.err) => Shown(seen) = "failed" /\ ~Ready(seen)

StrictSuccess ==
  \A k \in Everyone : requests[k].res = "ok" => Matches(requests[k].d, requests[k].vmAt)

CommandRows == commands = {i \in Tokens : holds[i] = "consumed"}

Conversion ==
  [][ commands' \ commands # {} =>
        ~Busy /\ commands' \ commands \subseteq Renewable /\ Live' = Live ]_all

NoHeldLease == row.op.kind \in {"stop", "remove"} => Live = {}

ConditionalWake ==
  [][ \A k \in Clients : k \in Pending' \ Pending => 1 \in Renewable ]_all

ForceOnly ==
  [][ /\ Pending' \ Pending # {} => ~Busy
      /\ Creator \in Pending' \ Pending =>
           /\ Live = {} \/ (requests'[Creator].force /\ Live' = {})
           /\ probe # NoProbe /\ probe' = NoProbe => requests'[Creator].force /\ probe.seen \in {"running", "restricted"}
      /\ probe.seen = "restricted" /\ probe.at = revision /\ probe' = NoProbe
         /\ planeUp' /\ ~Busy /\ requests[Creator].pc = "idle" =>
           IF probe.force THEN Creator \in Pending' ELSE requests'[Creator].res = "held"
      /\ requests' # requests /\ Creator \notin Pending' \ Pending => UNCHANGED usage
    ]_all

NoResurrection ==
  [][ \A i \in Tokens : holds[i] = "ended" => holds'[i] = "ended" ]_all

Frozen ==
  [][ \A k \in Everyone :
       /\ requests[k].pc \in {"ready", "done"} =>
            requests'[k] = requests[k] \/ requests'[k] = [requests[k] EXCEPT !.pc = "done"]
       /\ requests[k].pc = "wait" =>
            /\ requests'[k].pc \in {"wait", "ready"}
            /\ requests'[k].d = requests[k].d /\ requests'[k].force = requests[k].force
    ]_all

Fresh ==
  [][ /\ read # NoRead /\ read' = NoRead /\ row' # row => readAt = revision
      /\ probe # NoProbe /\ probe' = NoProbe /\ probe.at # revision =>
           /\ row' = row
           /\ requests'[Creator] # requests[Creator] =>
                requests'[Creator].res \in {"conflict", "notFound", "busy"}
    ]_all

RepairRequired ==
  [][ reversedAt # 0 /\ row.state = "made.checkingStart" /\ readAt = revision
      /\ read.seen = "running" /\ read' = NoRead /\ planeUp' =>
        row'.op.kind = "start" /\ ~row'.booting /\ Delivery(row').kind = "repair" ]_all

HeldWake == [][WakeAllowed \/ Reverse]_all

Corrected ==
  (Reversed /\ Live = {})
    ~> Live # {} \/ vm = "stopped" \/ row.desired # "stopped" \/ Phase(row) = "failed"
=============================================================================
