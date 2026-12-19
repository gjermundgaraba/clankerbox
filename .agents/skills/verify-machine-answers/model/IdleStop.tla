----------------------------- MODULE IdleStop -----------------------------
EXTENDS Holds

CONSTANT Unscheduled
VARIABLES leases, due, quiet
timed == <<all, leases, due, quiet>>
Timeout == 2

IdleInit ==
  /\ HeldInit /\ vm = "running"
  /\ leases = [i \in Tokens |-> 0]
  /\ due = Timeout /\ quiet = 0

Refresh(i) ==
  /\ row.desired = "running"
  /\ \/ Hold(i)
     \/ planeUp /\ i \in Renewable /\ Release(i)
     \/ Promote(i) \/ ConfirmExit(i)
  /\ leases' = [leases EXCEPT ![i] = IF i \in Renewable' THEN 2 ELSE 0]
  /\ due' = IF commands' # {} THEN Unscheduled
            ELSE Timeout + (IF leases'[1] > leases'[2] THEN leases'[1] ELSE leases'[2])
  /\ quiet' = 0

Tick ==
  /\ leases' = [i \in Tokens |-> IF leases[i] = 0 THEN 0 ELSE leases[i] - 1]
  /\ holds' = [i \in Tokens |-> IF leases[i] = 1 THEN "ended" ELSE holds[i]]
  /\ due' = IF due \in {Unscheduled, 0} THEN due ELSE due - 1
  /\ quiet' = IF Live = {} /\ quiet < Timeout THEN quiet + 1 ELSE quiet
  /\ UNCHANGED <<vars, commands, probe>>

Record(k, d) ==
  /\ Accept(k, [Empty EXCEPT !.d = d, !.pc = "wait"], FALSE)
  /\ UNCHANGED <<planeUp, inputsAvailable, read, knownHostBoot, hostReachable,
                 deliveries, cancelsInFlight, nextOp, hostVars, worldVars, probe, leases, quiet>>

Join(k) ==
  /\ Admit /\ row.desired = "running" /\ requests[k].pc = "idle"
  /\ Record(k, "running") /\ UNCHANGED due

Sweep ==
  /\ planeUp /\ AtRest /\ row.desired = "running"
  /\ due = 0 /\ Live = {}
  /\ Record(Creator, "stopped") /\ due' = Unscheduled

IdleNext ==
  /\ \/ \E i \in Tokens : Refresh(i)
     \/ Tick
     \/ \E k \in Clients : Join(k)
     \/ Sweep
     \/ Drive /\ UNCHANGED <<leases, due, quiet>>
  /\ Track

IdleSpec ==
  /\ IdleInit /\ [][IdleNext]_timed
  /\ FairDriver /\ WF_<<leases, due, quiet>>(Tick) /\ WF_vars(Sweep)

Countdown ==
  /\ commands # {} \/ row.desired = "stopped" => due = Unscheduled
  /\ Live = {} /\ row.desired = "running" => due = Timeout - quiet

IdleOnly ==
  [][ (Creator \in Pending' \ Pending) =>
       /\ AtRest /\ row.desired = "running" /\ requests[Creator].pc = "idle"
       /\ quiet = Timeout /\ Live = {} /\ UNCHANGED usage
       /\ ~requests'[Creator].force /\ row'.desired = "stopped"
    ]_timed

IdleAdmitted ==
  (AtRest /\ row.desired = "running" /\ Live = {}) ~> Creator \in Pending \/ Live # {}

IdleCompleted == Creator \in Pending ~> requests[Creator].pc = "ready"
=============================================================================
