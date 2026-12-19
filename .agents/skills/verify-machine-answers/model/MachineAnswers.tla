---------------------------- MODULE MachineAnswers ----------------------------
EXTENDS Naturals, FiniteSets, Sequences, Chart

CONSTANTS Clients, Creator, Desires, Initialize, Restricts, Drifts, LandsLate,
          MaxFaults, MaxCrashes, MaxPartitions, MaxRestarts, MaxDrops, MaxOps

None == "none"
DriftUnread == "unread"
DriftRead == "read"
LateMayLand == "mayLand"
LateLanded == "landed"
LateSwept == "swept"
Everyone == Clients \cup {Creator}
NoRead == [state |-> None, seen |-> None]
NoOp == [id |-> 0, kind |-> None, boot |-> 0]
NoRun == [id |-> 0, kind |-> None, status |-> None, pc |-> None,
          prepared |-> FALSE]
Absent == [state |-> "absent", desired |-> None, prepared |-> FALSE, err |-> FALSE,
           startup |-> None, booting |-> FALSE, op |-> NoOp, confirmed |-> FALSE]

VARIABLES
  row,
  planeUp,
  inputsAvailable,
  read,
  knownHostBoot,
  hostReachable,
  vm,
  hostBoot,
  highestSeqThisBoot,
  hostOperation,
  deliveries,
  cancelsInFlight,
  vmChangesPerOp,
  requests,
  nextOp,
  faults,
  crashes,
  partitions,
  restarts,
  drops,
  drift,
  late,
  hostKeepsTombstone

vars == <<row, planeUp, inputsAvailable, read, knownHostBoot, hostReachable, vm,
          hostBoot, highestSeqThisBoot, hostOperation, deliveries,
          cancelsInFlight, vmChangesPerOp, requests, nextOp, faults, crashes,
          partitions, restarts, drops, drift, late, hostKeepsTombstone>>

hostVars == <<vm, hostBoot, highestSeqThisBoot, hostOperation, vmChangesPerOp,
              hostKeepsTombstone>>
worldVars == <<faults, crashes, partitions, restarts, drops, drift, late>>

Idle == [pc |-> "idle", d |-> None, res |-> None, vmAt |-> None,
         excused |-> FALSE, pre |-> None, attempts |-> 0]

Flag(b) == IF b THEN "1" ELSE "0"
Key(r, e) ==
  r.state \o "|" \o r.desired \o "|" \o Flag(r.prepared) \o "|" \o Flag(r.err)
    \o "|" \o e
To(r, e) ==
  LET key == Key(r, e)
      specific == key \o "|" \o r.startup \o "|" \o Flag(r.booting)
  IN IF specific \in Keys THEN Table[specific]
  ELSE IF key \in Keys THEN [Table[key] EXCEPT !.startup = r.startup, !.booting = r.booting]
  ELSE [state |-> r.state, desired |-> r.desired, prepared |-> r.prepared,
        err |-> r.err, startup |-> r.startup, booting |-> r.booting]
Row(r, e, op) ==
  LET t == To(r, e) IN
  IF t.state = "gone"
  THEN Absent
  ELSE [state |-> t.state, desired |-> t.desired, prepared |-> t.prepared,
        err |-> t.err, startup |-> t.startup, booting |-> t.booting, op |-> op,
        confirmed |-> e \in {"read:running", "read:restricted", "read:stopped"}
                     \/ (r.state = t.state /\ r.confirmed)]

Phase(r) == IF r.state = "absent" THEN None ELSE PhaseOf[r.state]
IsStep(s) == s # "gone" /\ StepOf[s] # "none"

Wants(r) == r.desired \in Wanted[r.op.kind]

Matches(d, v) ==
  CASE d \in {"running", "retry"} -> v = "running"
    [] d = "stopped" -> v = "stopped"
    [] d = "deleted" -> v = "missing"

Pending == {k \in Everyone : requests[k].pc = "wait"}

Orphaned == (row.state = "absent" \/ row.state = Undone) /\ vm # "missing"

Landed == late = LateLanded /\ vm # "missing"

Outcome(q, r) ==
  IF r.state # "absent" /\ Phase(r) \notin Resting
  THEN IF r.op.kind = "startup" THEN [q EXCEPT !.attempts = @ + 1] ELSE q
  ELSE [q EXCEPT !.pc = "ready", !.vmAt = vm,
                 !.res = CASE Phase(r) = "failed" \/ (Phase(r) = "settled" /\ r.err) -> "error"
                           [] Phase(r) = "lost" -> "missing"
                           [] OTHER -> "ok",
                 !.excused = (drift = DriftUnread /\ q.pre = None /\ q.d \in {"running", "retry"})
                             \/ (Landed /\ q.d = "deleted")]

Complete ==
  requests' = [k \in Everyone |-> IF k \in Pending THEN Outcome(requests[k], row')
                                  ELSE requests[k]]

Create ==
  /\ planeUp /\ row.state = "absent" /\ requests[Creator].pc = "idle"
  /\ LET initial == [Absent EXCEPT !.state = "making.due", !.desired = "running",
                                    !.startup = IF Initialize THEN "pending" ELSE None]
     IN row' = Row(initial, "read:unknown", [id |-> nextOp, kind |-> "make", boot |-> hostBoot])
  /\ nextOp' = nextOp + 1
  /\ knownHostBoot' = hostBoot
  /\ inputsAvailable' = TRUE
  /\ requests' = [requests EXCEPT ![Creator] = [@ EXCEPT !.pc = "wait", !.d = "running"]]
  /\ UNCHANGED <<planeUp, read, hostReachable, deliveries, cancelsInFlight>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Request(k) ==
  /\ planeUp /\ requests[k].pc = "idle"
  /\ \E d \in Desires :
       LET e == CASE d = "deleted" -> "delete"
                   [] d = "retry" -> "retry"
                   [] OTHER -> "ask:" \o d
       IN
       IF row.state = "absent"
       THEN /\ requests' = [requests EXCEPT ![k] = [@ EXCEPT !.pc = "done", !.d = d,
                                                             !.res = "notfound"]]
            /\ UNCHANGED row
       ELSE IF Pending # {} \/ Phase(row) \notin Resting
               \/ row.state = "undoing.held"
               \/ (row.desired = "deleted" /\ d # "deleted" /\ row.state # Undone)
       THEN /\ requests' = [requests EXCEPT ![k] = [@ EXCEPT !.pc = "done", !.d = d,
                                                             !.res = "busy"]]
            /\ UNCHANGED row
       ELSE IF row.state = Undone /\ d # "deleted"
       THEN /\ requests' = [requests EXCEPT ![k] = [@ EXCEPT !.pc = "done", !.d = d,
                                                             !.res = "notfound"]]
            /\ UNCHANGED row
       ELSE IF d = "retry" /\ (~row.prepared \/ row.desired # "running" \/ row.startup = "pending")
       THEN /\ requests' = [requests EXCEPT ![k] = [@ EXCEPT !.pc = "done", !.d = d,
                                                             !.res = "conflict"]]
            /\ UNCHANGED row
       ELSE /\ row' = Row(row, e, row.op)
            /\ requests' = [requests EXCEPT ![k] =
                 Outcome([Idle EXCEPT !.pc = "wait", !.d = d, !.pre = drift], row')]
  /\ inputsAvailable' = IF requests'[k].pc = "wait" THEN TRUE ELSE inputsAvailable
  /\ UNCHANGED <<planeUp, read, knownHostBoot, hostReachable, deliveries,
                 cancelsInFlight, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Answer(k) ==
  /\ planeUp /\ requests[k].pc = "ready"
  /\ requests' = [requests EXCEPT ![k].pc = "done"]
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, deliveries, cancelsInFlight, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Observations == IF Restricts /\ vm = "running" THEN {"running", "restricted"} ELSE {vm}

Read ==
  /\ planeUp /\ row.state # "absent" /\ row.op.id = 0 /\ read = NoRead
  /\ \E v \in (IF hostReachable THEN Observations ELSE {"unknown"})
              \cup (IF faults < MaxFaults THEN {"unknown"} ELSE {})
              \cup (IF Initialize /\ faults < MaxFaults /\ hostReachable /\ vm = "running"
                    THEN {"missing"} ELSE {}) :
       /\ read' = [state |-> row.state, seen |-> v]
       /\ faults' = IF v \notin Observations /\ hostReachable THEN faults + 1 ELSE faults
  /\ knownHostBoot' = IF hostReachable THEN hostBoot ELSE knownHostBoot
  /\ UNCHANGED <<row, planeUp, inputsAvailable, hostReachable, deliveries,
                 cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars
  /\ UNCHANGED <<crashes, partitions, restarts, drops, drift, late>>

Decide ==
  /\ planeUp /\ row.state # "absent" /\ row.op.id = 0 /\ read # NoRead
  /\ read' = NoRead
  /\ LET e == IF read.state = row.state THEN "read:" \o read.seen ELSE "stale"
         to == To(row, e).state
     IN IF IsStep(to)
        THEN /\ nextOp <= MaxOps
             /\ row' = Row(row, e, [id |-> nextOp, kind |-> StepOf[to],
                                    boot |-> knownHostBoot])
             /\ nextOp' = nextOp + 1
        ELSE /\ row' = Row(row, e, NoOp)
             /\ UNCHANGED nextOp
  /\ drift' = IF drift = DriftUnread /\ read.state = row.state /\ read.seen = vm THEN DriftRead ELSE drift
  /\ UNCHANGED <<planeUp, inputsAvailable, knownHostBoot, hostReachable,
                 deliveries, cancelsInFlight>>
  /\ UNCHANGED hostVars
  /\ UNCHANGED <<faults, crashes, partitions, restarts, drops, late>>
  /\ Complete

CanSend(r) == r.op.kind # "make" \/ Initialize \/ inputsAvailable

Delivery(r) ==
  IF r.op.kind = "startup" /\ ~inputsAvailable
  THEN [r.op EXCEPT !.kind = "inputsLost"]
  ELSE IF r.op.kind = "start" /\ ~r.booting
  THEN [r.op EXCEPT !.kind = "repair"]
  ELSE r.op

Send ==
  /\ planeUp /\ row.state # "absent" /\ row.op.id # 0
  /\ CanSend(row)
  /\ row.op.id > highestSeqThisBoot \/ hostBoot # row.op.boot
  /\ Delivery(row) \notin deliveries
  /\ deliveries' = deliveries \cup {Delivery(row)}
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Cut ==
  /\ planeUp /\ hostReachable /\ row.state # "absent" /\ row.op.id # 0 /\ ~Wants(row)
  /\ row.op.id \notin cancelsInFlight
  /\ cancelsInFlight' = cancelsInFlight \cup {row.op.id}
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, deliveries, requests, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Collect ==
  /\ planeUp /\ hostReachable /\ row.state # "absent" /\ row.op.id # 0
  /\ LET id == row.op.id
         held == hostOperation.id = id
     IN \/ /\ held /\ hostOperation.status = "done"
           /\ row' = Row(row, IF hostOperation.prepared THEN "reported:prepared"
                                               ELSE "reported:done", NoOp)
           /\ hostOperation' = NoRun
        \/ /\ held /\ hostOperation.status = "failed"
           /\ row' = Row(row, "reported:failed", NoOp)
           /\ hostOperation' = NoRun
        \/ /\ held /\ hostOperation.status = "cancelled"
           /\ row' = Row(row, "reported:cancelled", NoOp)
           /\ hostOperation' = NoRun
        \/ /\ ~held
           /\ hostBoot # row.op.boot \/ (id > highestSeqThisBoot /\ ~CanSend(row))
           /\ row' = Row(row, "lost", NoOp)
           /\ UNCHANGED hostOperation
  /\ knownHostBoot' = hostBoot
  /\ UNCHANGED <<planeUp, inputsAvailable, read, hostReachable, deliveries,
                 cancelsInFlight, nextOp>>
  /\ UNCHANGED <<vm, hostBoot, highestSeqThisBoot, vmChangesPerOp,
                 hostKeepsTombstone>> /\ UNCHANGED worldVars
  /\ Complete

Deliver ==
  /\ hostReachable
  /\ \E m \in deliveries :
       /\ deliveries' = deliveries \ {m}
       /\ IF m.boot = hostBoot /\ m.id > highestSeqThisBoot
          THEN /\ highestSeqThisBoot' = m.id
               /\ hostOperation' = [id |-> m.id, kind |-> m.kind, status |-> "running",
                                    pc |-> "begin", prepared |-> FALSE]
          ELSE UNCHANGED <<highestSeqThisBoot, hostOperation>>
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, vm, hostBoot, cancelsInFlight, vmChangesPerOp,
                 hostKeepsTombstone, requests, nextOp>>
  /\ UNCHANGED worldVars

Repeat ==
  /\ hostReachable
  /\ \E m \in deliveries :
       /\ m.boot = hostBoot /\ m.id > highestSeqThisBoot
       /\ highestSeqThisBoot' = m.id
       /\ hostOperation' = [id |-> m.id, kind |-> m.kind, status |-> "running",
                            pc |-> "begin", prepared |-> FALSE]
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, vm, hostBoot, deliveries, cancelsInFlight,
                 vmChangesPerOp, hostKeepsTombstone, requests, nextOp>>
  /\ UNCHANGED worldVars

Lose ==
  /\ drops < MaxDrops
  /\ \E m \in deliveries : deliveries' = deliveries \ {m}
  /\ drops' = drops + 1
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars
  /\ UNCHANGED <<faults, crashes, partitions, restarts, drift, late>>

Ran(id) == vmChangesPerOp' = [vmChangesPerOp EXCEPT ![id] = @ + 1]

Lands ==
  LandsLate /\ late = None /\ hostOperation.kind = "make" /\ hostOperation.pc = "begin"

HostStep ==
  /\ hostOperation.id # 0 /\ hostOperation.status = "running"
  /\ LET k == hostOperation.kind IN
     CASE k = "make" /\ hostOperation.pc = "begin" ->
            IF vm = "missing" /\ ~hostKeepsTombstone
            THEN /\ vm' = "running"
                 /\ hostOperation' = [hostOperation EXCEPT !.pc = "setup"]
                 /\ Ran(hostOperation.id)
            ELSE /\ hostOperation' = [hostOperation EXCEPT !.status = "failed"]
                 /\ UNCHANGED <<vm, vmChangesPerOp>>
       [] k = "make" ->
            /\ \E p \in (IF Initialize THEN {TRUE} ELSE BOOLEAN) :
                 hostOperation' = [hostOperation EXCEPT !.status = "done", !.prepared = p]
            /\ UNCHANGED <<vm, vmChangesPerOp>>
       [] k \in {"start", "repair"} /\ hostOperation.pc = "begin" ->
            IF vm = "missing" \/ (k = "repair" /\ vm = "stopped")
            THEN /\ hostOperation' = [hostOperation EXCEPT !.status = "failed"]
                 /\ UNCHANGED <<vm, vmChangesPerOp>>
            ELSE /\ vm' = "running"
                 /\ hostOperation' = [hostOperation EXCEPT !.pc = "verify"]
                 /\ Ran(hostOperation.id)
       [] k \in {"start", "repair"} ->
            /\ hostOperation' = [hostOperation EXCEPT !.status = "done"]
            /\ UNCHANGED <<vm, vmChangesPerOp>>
       [] k = "inputsLost" ->
            /\ hostOperation' = [hostOperation EXCEPT !.status = "failed"]
            /\ UNCHANGED <<vm, vmChangesPerOp>>
       [] k = "startup" /\ hostOperation.pc = "begin" ->
            /\ hostOperation' = [hostOperation EXCEPT !.pc = "launched"]
            /\ Ran(hostOperation.id)
            /\ UNCHANGED vm
       [] k = "startup" ->
            /\ hostOperation' = [hostOperation EXCEPT !.status = "done"]
            /\ UNCHANGED <<vm, vmChangesPerOp>>
       [] k = "stop" ->
            /\ vm' = IF vm = "missing" THEN vm ELSE "stopped"
            /\ hostOperation' = [hostOperation EXCEPT !.status = "done"]
            /\ Ran(hostOperation.id)
       [] k = "remove" ->
            /\ vm' = "missing"
            /\ hostOperation' = [hostOperation EXCEPT !.status = "done"]
            /\ Ran(hostOperation.id)
  /\ hostKeepsTombstone' = (hostKeepsTombstone \/ hostOperation.kind = "remove")
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, hostBoot, highestSeqThisBoot, deliveries,
                 cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED worldVars

HostFail ==
  /\ hostOperation.id # 0 /\ hostOperation.status = "running"
  /\ faults < MaxFaults
  /\ faults' = faults + 1
  /\ hostOperation' = [hostOperation EXCEPT !.status = "failed"]
  /\ late' = IF Lands THEN LateMayLand ELSE late
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, vm, hostBoot, highestSeqThisBoot, deliveries,
                 cancelsInFlight, vmChangesPerOp, hostKeepsTombstone, requests,
                 nextOp>>
  /\ UNCHANGED <<crashes, partitions, restarts, drops, drift>>

HostCancel ==
  /\ hostOperation.id # 0 /\ hostOperation.status = "running" /\ hostOperation.id \in cancelsInFlight
  /\ hostOperation' = [hostOperation EXCEPT !.status = "cancelled"]
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, vm, hostBoot, highestSeqThisBoot, deliveries,
                 cancelsInFlight, vmChangesPerOp, hostKeepsTombstone, requests,
                 nextOp>>
  /\ UNCHANGED worldVars

Crash ==
  /\ planeUp /\ crashes < MaxCrashes
  /\ planeUp' = FALSE
  /\ crashes' = crashes + 1
  /\ inputsAvailable' \in {FALSE, inputsAvailable}
  /\ read' = NoRead
  /\ UNCHANGED <<row, knownHostBoot, hostReachable, deliveries, cancelsInFlight,
                 requests, nextOp>>
  /\ UNCHANGED hostVars
  /\ UNCHANGED <<faults, partitions, restarts, drops, drift, late>>

Revive ==
  /\ ~planeUp
  /\ planeUp' = TRUE
  /\ UNCHANGED <<row, inputsAvailable, read, knownHostBoot, hostReachable,
                 deliveries, cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Partition ==
  /\ hostReachable /\ partitions < MaxPartitions
  /\ hostReachable' = FALSE
  /\ partitions' = partitions + 1
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot, deliveries,
                 cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars
  /\ UNCHANGED <<faults, crashes, restarts, drops, drift, late>>

Heal ==
  /\ ~hostReachable
  /\ hostReachable' = TRUE
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot, deliveries,
                 cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

HostRestart ==
  /\ restarts < MaxRestarts
  /\ restarts' = restarts + 1
  /\ hostBoot' = hostBoot + 1
  /\ highestSeqThisBoot' = 0
  /\ hostOperation' = NoRun
  /\ late' = IF hostOperation.status = "running" /\ Lands THEN LateMayLand ELSE late
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, vm, deliveries, cancelsInFlight, vmChangesPerOp,
                 hostKeepsTombstone, requests, nextOp>>
  /\ UNCHANGED <<faults, crashes, partitions, drops, drift>>

Drift ==
  /\ Drifts /\ drift = None /\ vm = "running"
  /\ vm' = "stopped"
  /\ drift' = DriftUnread
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, hostBoot, highestSeqThisBoot, hostOperation,
                 deliveries, cancelsInFlight, vmChangesPerOp,
                 hostKeepsTombstone, requests, nextOp>>
  /\ UNCHANGED <<faults, crashes, partitions, restarts, drops, late>>

LandLate ==
  /\ late = LateMayLand /\ vm = "missing"
  /\ vm' = "running"
  /\ late' = LateLanded
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, hostBoot, highestSeqThisBoot, hostOperation,
                 deliveries, cancelsInFlight, vmChangesPerOp,
                 hostKeepsTombstone, requests, nextOp>>
  /\ UNCHANGED <<faults, crashes, partitions, restarts, drops, drift>>

Retired == requests[Creator].pc # "idle" /\ row.state \in {"absent", Undone}

AdapterTombstoneSweep ==
  /\ hostKeepsTombstone /\ vm # "missing"
  /\ vm' = "missing"
  /\ late' = IF late = LateLanded THEN LateSwept ELSE late
  /\ UNCHANGED <<row, planeUp, inputsAvailable, read, knownHostBoot,
                 hostReachable, hostBoot, highestSeqThisBoot, hostOperation,
                 deliveries, cancelsInFlight, vmChangesPerOp,
                 hostKeepsTombstone, requests, nextOp>>
  /\ UNCHANGED <<faults, crashes, partitions, restarts, drops, drift>>

Initial(machine, power, empty) ==
  /\ row = machine
  /\ planeUp = TRUE
  /\ inputsAvailable = FALSE
  /\ read = NoRead
  /\ knownHostBoot = 1
  /\ hostReachable = TRUE
  /\ vm = power
  /\ hostBoot = 1
  /\ highestSeqThisBoot = 0
  /\ hostOperation = NoRun
  /\ deliveries = {}
  /\ cancelsInFlight = {}
  /\ vmChangesPerOp = [i \in 1..MaxOps |-> 0]
  /\ requests = [k \in Everyone |-> empty]
  /\ nextOp = 1
  /\ faults = 0
  /\ crashes = 0
  /\ partitions = 0
  /\ restarts = 0
  /\ drops = 0
  /\ drift = None
  /\ late = None
  /\ hostKeepsTombstone = FALSE

Init == Initial(Absent, "missing", Idle)

Terminated ==
  /\ row.state = "absent" /\ deliveries = {}
  /\ \A k \in Everyone : requests[k].pc = "done"
  /\ UNCHANGED vars

Next ==
  \/ Create \/ \E k \in Clients : Request(k)
  \/ \E k \in Everyone : Answer(k)
  \/ Read \/ Decide \/ Send \/ Cut \/ Collect
  \/ Deliver \/ Repeat \/ Lose
  \/ HostStep \/ HostFail \/ HostCancel
  \/ Crash \/ Revive \/ Partition \/ Heal \/ HostRestart
  \/ Drift \/ LandLate \/ AdapterTombstoneSweep
  \/ Terminated

Spec ==
  /\ Init /\ [][Next]_vars
  /\ WF_vars(Create)
  /\ \A k \in Clients : WF_vars(Request(k))
  /\ \A k \in Everyone : WF_vars(Answer(k))
  /\ WF_vars(Read) /\ WF_vars(Decide) /\ WF_vars(Send) /\ WF_vars(Cut)
  /\ WF_vars(Collect) /\ WF_vars(Deliver) /\ WF_vars(HostStep)
  /\ WF_vars(HostCancel) /\ WF_vars(Revive) /\ WF_vars(Heal)
  /\ WF_vars(AdapterTombstoneSweep)

-----------------------------------------------------------------------------
AnswerTrue ==
  \A k \in Everyone :
    requests[k].pc = "done" /\ requests[k].res = "ok"
      => Matches(requests[k].d, requests[k].vmAt) \/ requests[k].excused

OneCommand == Cardinality(Pending) <= 1

RestConfirmed == Phase(row) = "settled" => row.confirmed

RestTrue ==
  row.state # "absent" /\ Phase(row) = "settled" /\ row.op.id = 0
    => Matches(row.desired, vm) \/ drift = DriftUnread

NoOrphan == Orphaned => late = LateLanded

Tombstoned == Retired => hostKeepsTombstone

EventuallyNoOrphan == Orphaned ~> vm = "missing"

WantsRunning ==
  row.desired = "running" /\ row.state \notin FailedCreate \cup {"absent"}

RunsWhenWanted ==
  WantsRunning
    ~> \/ vm = "running" \/ ~WantsRunning \/ Phase(row) = "lost"
       \/ Phase(row) = "failed" /\ (faults > 0 \/ drift # None)

OnceOnly == \A i \in 1..MaxOps : vmChangesPerOp[i] <= 1

FailedSays ==
  row.state # "absent" /\ Phase(row) = "failed" /\ row.op.id = 0 => row.err

OpIsState == row.state # "absent" => (row.op.id # 0 <=> IsStep(row.state))

WakeAllowed ==
  /\ ~row.booting /\ row'.booting =>
       read.state = row.state /\ read.seen = "stopped" /\ row'.op.kind = "start"
  /\ row.op.kind = "start" /\ row'.op.id = 0 =>
       row'.booting = (row.booting /\ hostOperation.id # row.op.id)
  /\ vm = "stopped" /\ vm' = "running" =>
       row.booting /\ row.op.kind = "start" /\ row.op.id = hostOperation.id

AuthorizedWake == [][WakeAllowed]_vars

Guarded ==
  [][ planeUp' /\ read.state = row.state /\ read' = NoRead =>
        /\ read.seen = "restricted" =>
             /\ row'.op.kind \notin {"start", "startup"}
             /\ row.desired = "stopped" /\ Pending # {} => row'.op.kind = "stop"
             /\ row.desired = "running" /\ row.state \notin FailedCreate =>
                  /\ \A k \in Pending : requests'[k].res = "error"
                  /\ ~row'.booting
                  /\ Phase(row) = "settled" => row' = row
                  /\ row.prepared /\ row.state \in {"made.checkingStart", "made.checkingRetry"} =>
                       Phase(row') = "settled" /\ row'.startup = row.startup
        /\ read.seen = "running" /\ Phase(row) = "settled" /\ row.desired = "running" =>
             ~row'.err
    ]_vars

OnePass ==
  /\ ~row.booting
  /\ \A k \in Everyone : requests[k].attempts <= 1
  /\ row.op.kind = "startup" => Pending # {} /\ row.prepared /\ row.startup = "pending"
  /\ Phase(row) \in Resting /\ row.desired = "running" /\ row.state \notin FailedCreate
       => row.startup # "pending"

Checkpoint ==
  [][ /\ row.op.kind = "startup" /\ row'.op.id = 0 =>
           /\ Phase(row') = "observing"
           /\ row'.startup = (IF hostOperation.status = "done" THEN None ELSE "blocked")
      /\ row.startup = "blocked" /\ row'.startup # "blocked" =>
           row'.op.kind = "startup" /\ read.seen = "running"
      /\ row.startup # None /\ row'.startup = None => row.op.kind = "startup"
      /\ row'.op.kind = "startup" /\ row.op.id = 0 =>
           read.state = row.state /\ read.seen = "running" /\ row.prepared
      /\ planeUp' /\ read.state = row.state /\ read.seen = "running" /\ read' = NoRead
           /\ row.prepared /\ row.startup # None /\ (\E k \in Pending : requests[k].attempts = 0)
           => row'.op.kind = "startup"
      /\ row.startup = None /\ row.state # "absent" => row'.startup = None
      /\ row'.op.kind = "start" => row.op.kind = "start"
    ]_vars

FirstDelivery ==
  [][ /\ \A m \in deliveries' \ deliveries :
           row.op.kind = "startup" => m.kind = (IF inputsAvailable THEN "startup" ELSE "inputsLost")
      /\ hostOperation'.kind \in {"startup", "inputsLost"} =>
           IF hostOperation'.id <= highestSeqThisBoot
           THEN hostOperation'.id = hostOperation.id /\ hostOperation'.kind = hostOperation.kind
           ELSE LET m == [id |-> hostOperation'.id, boot |-> hostBoot, kind |-> hostOperation'.kind]
                IN m \in deliveries /\ (deliveries' = deliveries \/ deliveries' = deliveries \ {m})
      /\ hostOperation.kind = "inputsLost" =>
           hostOperation.status # "done" /\ vmChangesPerOp'[hostOperation.id] = 0
    ]_vars

AllAnswered == <>(\A k \in Everyone : requests[k].pc = "done")
=============================================================================
