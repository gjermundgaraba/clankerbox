---------------------------- MODULE MachineAnswers ----------------------------
EXTENDS Naturals, FiniteSets, Sequences, Chart

CONSTANTS Clients, Creator, Desires, Drifts, LandsLate,
          MaxFaults, MaxCrashes, MaxPartitions, MaxRestarts, MaxDrops, MaxOps

None == "none"
DriftUnread == "unread"
DriftRead == "read"
LateMayLand == "mayLand"
LateLanded == "landed"
LateSwept == "swept"
Everyone == Clients \cup {Creator}
NoOp == [id |-> 0, kind |-> None, boot |-> 0]
NoRun == [id |-> 0, kind |-> None, status |-> None, pc |-> None,
          prepared |-> FALSE]
NoLanding == [id |-> 0, to |-> None]
Absent == [state |-> "absent", desired |-> None, prepared |-> FALSE, err |-> FALSE,
           op |-> NoOp]

VARIABLES
  row,
  planeUp,
  setupInMemory,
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
  hostKeepsTombstone,
  landing

vars == <<row, planeUp, setupInMemory, read, knownHostBoot, hostReachable, vm,
          hostBoot, highestSeqThisBoot, hostOperation, deliveries,
          cancelsInFlight, vmChangesPerOp, requests, nextOp, faults, crashes,
          partitions, restarts, drops, drift, late, hostKeepsTombstone,
          landing>>

hostVars == <<vm, hostBoot, highestSeqThisBoot, hostOperation, vmChangesPerOp,
              hostKeepsTombstone, landing>>
worldVars == <<faults, crashes, partitions, restarts, drops, drift, late>>

Idle == [pc |-> "idle", d |-> None, res |-> None, by |-> None, vmAt |-> None,
         other |-> FALSE, excused |-> FALSE, pre |-> "none"]

Flag(b) == IF b THEN "1" ELSE "0"
Key(r, e) ==
  r.state \o "|" \o r.desired \o "|" \o Flag(r.prepared) \o "|" \o Flag(r.err)
    \o "|" \o e
To(r, e) ==
  IF Key(r, e) \in Keys
  THEN Table[Key(r, e)]
  ELSE [state |-> r.state, desired |-> r.desired, prepared |-> r.prepared,
        err |-> r.err]
Row(r, e, op) ==
  LET t == To(r, e) IN
  IF t.state = "gone"
  THEN Absent
  ELSE [state |-> t.state, desired |-> t.desired, prepared |-> t.prepared,
        err |-> t.err, op |-> op]

Phase(r) == IF r.state = "absent" THEN None ELSE PhaseOf[r.state]
IsStep(s) == s # "gone" /\ StepOf[s] # "none"

Wants(r) == r.desired \in Wanted[r.op.kind]

Matches(d, v) ==
  CASE d = "running" -> v = "running"
    [] d = "stopped" -> v = "stopped"
    [] d = "deleted" -> v = "missing"

Shown == IF ~hostReachable /\ Phase(row) # "failed" THEN "waiting" ELSE Phase(row)

Asked(k, d) == \E j \in Everyone \ {k} : requests[j].pc # "idle" /\ requests[j].d = d

Orphaned == (row.state = "absent" \/ row.state = Undone) /\ vm # "missing"

Landed == late = LateLanded /\ vm # "missing"

DriftFalsifiesRunningAnswer(k) ==
  drift = DriftUnread /\ requests[k].pre = None /\ requests[k].d = "running"

LateVmFalsifiesGoneAnswer(k) == Landed /\ requests[k].d = "deleted"

Finish(k, res, by) ==
  requests' = [requests EXCEPT ![k] = [@ EXCEPT !.pc = "done", !.res = res, !.by = by,
                                                !.vmAt = vm, !.other = Asked(k, by),
                                                !.excused =
                                                  \/ DriftFalsifiesRunningAnswer(k)
                                                  \/ LateVmFalsifiesGoneAnswer(k)]]

Create ==
  /\ planeUp /\ row.state = "absent" /\ requests[Creator].pc = "idle"
  /\ row' = [state |-> "making.due", desired |-> "running", prepared |-> FALSE,
             err |-> FALSE, op |-> NoOp]
  /\ setupInMemory' = TRUE
  /\ requests' = [requests EXCEPT ![Creator] = [@ EXCEPT !.pc = "wait", !.d = "running"]]
  /\ UNCHANGED <<planeUp, read, knownHostBoot, hostReachable, deliveries,
                 cancelsInFlight, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Request(k) ==
  /\ planeUp /\ requests[k].pc = "idle"
  /\ \E d \in Desires :
       LET e == IF d = "deleted" THEN "delete" ELSE "ask:" \o d IN
       IF row.state = "absent"
       THEN /\ requests' = [requests EXCEPT ![k] = [@ EXCEPT !.pc = "done", !.d = d,
                                                             !.res = "notfound"]]
            /\ UNCHANGED row
       ELSE IF row.state \in FailedCreate /\ d # "deleted"
       THEN /\ requests' = [requests EXCEPT ![k] = [@ EXCEPT !.pc = "done", !.d = d,
                                                             !.res = "notfound"]]
            /\ UNCHANGED row
       ELSE IF row.state = Undone
       THEN /\ row' = Row(row, e, NoOp)
            /\ requests' = [requests EXCEPT ![k] = [@ EXCEPT !.pc = "done", !.d = d,
                                                             !.res = "ok",
                                                             !.vmAt = vm,
                                                             !.excused = Landed /\ d = "deleted"]]
       ELSE IF row.desired = "deleted" /\ d # "deleted"
       THEN /\ requests' = [requests EXCEPT ![k] = [@ EXCEPT !.pc = "done", !.d = d,
                                                             !.res = "superseded",
                                                             !.by = "deleted", !.vmAt = vm,
                                                             !.other = Asked(k, "deleted")]]
            /\ UNCHANGED row
       ELSE /\ row' = Row(row, e, row.op)
            /\ requests' = [requests EXCEPT ![k] = [@ EXCEPT !.pc = "wait", !.d = d,
                                                             !.pre = drift]]
  /\ UNCHANGED <<planeUp, setupInMemory, read, knownHostBoot, hostReachable,
                 deliveries, cancelsInFlight, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Answer(k) ==
  /\ planeUp /\ requests[k].pc = "wait"
  /\ IF row.state = "absent"
     THEN IF requests[k].d = "deleted" THEN Finish(k, "ok", None)
          ELSE Finish(k, "superseded", "deleted")
     ELSE /\ row.op.id = 0 \/ Shown = "waiting"
          /\ Shown \in Resting \cup {"waiting"}
          /\ IF row.desired # requests[k].d
             THEN Finish(k, "superseded", row.desired)
             ELSE IF Shown = "waiting" THEN Finish(k, "saved", None)
             ELSE IF Shown = "failed" THEN Finish(k, "error", None)
             ELSE IF Shown = "lost" THEN Finish(k, "missing", None)
             ELSE Finish(k, "ok", None)
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, deliveries, cancelsInFlight, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Read ==
  /\ planeUp /\ row.state # "absent" /\ row.op.id = 0 /\ read = None
  /\ \E v \in (IF hostReachable /\ landing = NoLanding THEN {vm} ELSE {"unknown"})
              \cup (IF faults < MaxFaults THEN {"unknown"} ELSE {}) :
       /\ read' = v
       /\ faults' = IF v = "unknown" /\ hostReachable /\ landing = NoLanding
                    THEN faults + 1 ELSE faults
  /\ knownHostBoot' = IF hostReachable THEN hostBoot ELSE knownHostBoot
  /\ UNCHANGED <<row, planeUp, setupInMemory, hostReachable, deliveries,
                 cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars
  /\ UNCHANGED <<crashes, partitions, restarts, drops, drift, late>>

Decide ==
  /\ planeUp /\ row.state # "absent" /\ row.op.id = 0 /\ read # None
  /\ read' = None
  /\ LET e == "read:" \o read
         to == To(row, e).state
     IN IF IsStep(to)
        THEN /\ nextOp <= MaxOps
             /\ row' = Row(row, e, [id |-> nextOp, kind |-> StepOf[to],
                                    boot |-> knownHostBoot])
             /\ nextOp' = nextOp + 1
        ELSE /\ row' = Row(row, e, NoOp)
             /\ UNCHANGED nextOp
  /\ drift' = IF drift = DriftUnread /\ read = vm THEN DriftRead ELSE drift
  /\ UNCHANGED <<planeUp, setupInMemory, knownHostBoot, hostReachable,
                 deliveries, cancelsInFlight, requests>>
  /\ UNCHANGED hostVars
  /\ UNCHANGED <<faults, crashes, partitions, restarts, drops, late>>

CanSend(r) == r.op.kind # "make" \/ setupInMemory

Delivery(r) == [id |-> r.op.id, kind |-> r.op.kind, boot |-> r.op.boot]

Send ==
  /\ planeUp /\ row.state # "absent" /\ row.op.id # 0
  /\ CanSend(row)
  /\ row.op.id > highestSeqThisBoot \/ hostBoot # row.op.boot
  /\ Delivery(row) \notin deliveries
  /\ deliveries' = deliveries \cup {Delivery(row)}
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Cut ==
  /\ planeUp /\ hostReachable /\ row.state # "absent" /\ row.op.id # 0 /\ ~Wants(row)
  /\ row.op.id \notin cancelsInFlight
  /\ cancelsInFlight' = cancelsInFlight \cup {row.op.id}
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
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
  /\ UNCHANGED <<planeUp, setupInMemory, read, hostReachable, deliveries,
                 cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED <<vm, hostBoot, highestSeqThisBoot, vmChangesPerOp,
                 hostKeepsTombstone, landing>> /\ UNCHANGED worldVars

Deliver ==
  /\ hostReachable
  /\ \E m \in deliveries :
       /\ deliveries' = deliveries \ {m}
       /\ IF m.boot = hostBoot /\ m.id > highestSeqThisBoot
          THEN /\ highestSeqThisBoot' = m.id
               /\ hostOperation' = [id |-> m.id, kind |-> m.kind, status |-> "running",
                                    pc |-> "begin", prepared |-> FALSE]
          ELSE UNCHANGED <<highestSeqThisBoot, hostOperation>>
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, vm, hostBoot, cancelsInFlight, vmChangesPerOp,
                 hostKeepsTombstone, landing, requests, nextOp>>
  /\ UNCHANGED worldVars

Repeat ==
  /\ hostReachable
  /\ \E m \in deliveries :
       /\ m.boot = hostBoot /\ m.id > highestSeqThisBoot
       /\ highestSeqThisBoot' = m.id
       /\ hostOperation' = [id |-> m.id, kind |-> m.kind, status |-> "running",
                            pc |-> "begin", prepared |-> FALSE]
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, vm, hostBoot, deliveries, cancelsInFlight,
                 vmChangesPerOp, hostKeepsTombstone, landing, requests, nextOp>>
  /\ UNCHANGED worldVars

Lose ==
  /\ drops < MaxDrops
  /\ \E m \in deliveries : deliveries' = deliveries \ {m}
  /\ drops' = drops + 1
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars
  /\ UNCHANGED <<faults, crashes, partitions, restarts, drift, late>>

Ran(id) == vmChangesPerOp' = [vmChangesPerOp EXCEPT ![id] = @ + 1]

Lands ==
  LandsLate /\ late = None /\ hostOperation.kind = "make" /\ hostOperation.pc = "begin"

HostStep ==
  /\ hostOperation.id # 0 /\ hostOperation.status = "running"
  /\ landing = NoLanding \/ hostOperation.kind = "remove"
  /\ LET k == hostOperation.kind IN
     CASE k = "make" /\ hostOperation.pc = "begin" ->
            IF vm = "missing" /\ ~hostKeepsTombstone
            THEN /\ vm' = "running"
                 /\ hostOperation' = [hostOperation EXCEPT !.pc = "setup"]
                 /\ Ran(hostOperation.id)
            ELSE /\ hostOperation' = [hostOperation EXCEPT !.status = "failed"]
                 /\ UNCHANGED <<vm, vmChangesPerOp>>
       [] k = "make" ->
            /\ \E p \in BOOLEAN :
                 hostOperation' = [hostOperation EXCEPT !.status = "done", !.prepared = p]
            /\ UNCHANGED <<vm, vmChangesPerOp>>
       [] k = "start" ->
            IF vm = "missing"
            THEN /\ hostOperation' = [hostOperation EXCEPT !.status = "failed"]
                 /\ UNCHANGED <<vm, vmChangesPerOp>>
            ELSE /\ vm' = "running"
                 /\ hostOperation' = [hostOperation EXCEPT !.status = "done"]
                 /\ Ran(hostOperation.id)
       [] k = "stop" ->
            /\ vm' = IF vm = "missing" THEN vm ELSE "stopped"
            /\ hostOperation' = [hostOperation EXCEPT !.status = "done"]
            /\ Ran(hostOperation.id)
       [] k = "remove" ->
            /\ vm' = "missing"
            /\ hostOperation' = [hostOperation EXCEPT !.status = "done"]
            /\ Ran(hostOperation.id)
  /\ hostKeepsTombstone' = (hostKeepsTombstone \/ hostOperation.kind = "remove")
  /\ UNCHANGED landing
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, hostBoot, highestSeqThisBoot, deliveries,
                 cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED worldVars

HostFail ==
  /\ hostOperation.id # 0 /\ hostOperation.status = "running"
  /\ faults < MaxFaults
  /\ faults' = faults + 1
  /\ hostOperation' = [hostOperation EXCEPT !.status = "failed"]
  /\ late' = IF Lands THEN LateMayLand ELSE late
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, vm, hostBoot, highestSeqThisBoot, deliveries,
                 cancelsInFlight, vmChangesPerOp, hostKeepsTombstone, landing, requests,
                 nextOp>>
  /\ UNCHANGED <<crashes, partitions, restarts, drops, drift>>

CutChange(op) ==
  CASE op.kind = "start" /\ vm # "missing" -> {"running"}
    [] op.kind = "stop" /\ vm # "missing" -> {"stopped"}
    [] op.kind = "remove" -> {"missing"}
    [] OTHER -> {}

HostCancel ==
  /\ hostOperation.id # 0 /\ hostOperation.status = "running" /\ hostOperation.id \in cancelsInFlight
  /\ hostOperation' = [hostOperation EXCEPT !.status = "cancelled"]
  /\ \/ landing' = landing
     \/ /\ landing = NoLanding
        /\ vmChangesPerOp[hostOperation.id] = 0
        /\ \E to \in CutChange(hostOperation) :
             landing' = [id |-> hostOperation.id, to |-> to]
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, vm, hostBoot, highestSeqThisBoot, deliveries,
                 cancelsInFlight, vmChangesPerOp, hostKeepsTombstone, requests,
                 nextOp>>
  /\ UNCHANGED worldVars

LandCut ==
  /\ landing # NoLanding
  /\ vm' = IF vm = "missing" THEN vm ELSE landing.to
  /\ Ran(landing.id)
  /\ landing' = NoLanding
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, hostBoot, highestSeqThisBoot, hostOperation,
                 deliveries, cancelsInFlight, hostKeepsTombstone, requests,
                 nextOp>>
  /\ UNCHANGED worldVars

Crash ==
  /\ planeUp /\ crashes < MaxCrashes
  /\ planeUp' = FALSE
  /\ crashes' = crashes + 1
  /\ setupInMemory' = FALSE
  /\ read' = None
  /\ UNCHANGED <<row, knownHostBoot, hostReachable, deliveries, cancelsInFlight,
                 requests, nextOp>>
  /\ UNCHANGED hostVars
  /\ UNCHANGED <<faults, partitions, restarts, drops, drift, late>>

Revive ==
  /\ ~planeUp
  /\ planeUp' = TRUE
  /\ UNCHANGED <<row, setupInMemory, read, knownHostBoot, hostReachable,
                 deliveries, cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

Partition ==
  /\ hostReachable /\ partitions < MaxPartitions
  /\ hostReachable' = FALSE
  /\ partitions' = partitions + 1
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot, deliveries,
                 cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars
  /\ UNCHANGED <<faults, crashes, restarts, drops, drift, late>>

Heal ==
  /\ ~hostReachable
  /\ hostReachable' = TRUE
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot, deliveries,
                 cancelsInFlight, requests, nextOp>>
  /\ UNCHANGED hostVars /\ UNCHANGED worldVars

HostRestart ==
  /\ restarts < MaxRestarts
  /\ restarts' = restarts + 1
  /\ hostBoot' = hostBoot + 1
  /\ highestSeqThisBoot' = 0
  /\ hostOperation' = NoRun
  /\ late' = IF hostOperation.status = "running" /\ Lands THEN LateMayLand ELSE late
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, vm, deliveries, cancelsInFlight, vmChangesPerOp,
                 hostKeepsTombstone, landing, requests, nextOp>>
  /\ UNCHANGED <<faults, crashes, partitions, drops, drift>>

Drift ==
  /\ Drifts /\ drift = None /\ vm = "running"
  /\ vm' = "stopped"
  /\ drift' = DriftUnread
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, hostBoot, highestSeqThisBoot, hostOperation,
                 deliveries, cancelsInFlight, vmChangesPerOp,
                 hostKeepsTombstone, landing, requests, nextOp>>
  /\ UNCHANGED <<faults, crashes, partitions, restarts, drops, late>>

LandLate ==
  /\ late = LateMayLand /\ vm = "missing"
  /\ vm' = "running"
  /\ late' = LateLanded
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, hostBoot, highestSeqThisBoot, hostOperation,
                 deliveries, cancelsInFlight, vmChangesPerOp,
                 hostKeepsTombstone, landing, requests, nextOp>>
  /\ UNCHANGED <<faults, crashes, partitions, restarts, drops, drift>>

Retired == requests[Creator].pc # "idle" /\ row.state \in {"absent", Undone}

AdapterTombstoneSweep ==
  /\ hostKeepsTombstone /\ vm # "missing"
  /\ vm' = "missing"
  /\ late' = IF late = LateLanded THEN LateSwept ELSE late
  /\ UNCHANGED <<row, planeUp, setupInMemory, read, knownHostBoot,
                 hostReachable, hostBoot, highestSeqThisBoot, hostOperation,
                 deliveries, cancelsInFlight, vmChangesPerOp,
                 hostKeepsTombstone, landing, requests, nextOp>>
  /\ UNCHANGED <<faults, crashes, partitions, restarts, drops, drift>>

Init ==
  /\ row = Absent
  /\ planeUp = TRUE
  /\ setupInMemory = FALSE
  /\ read = None
  /\ knownHostBoot = 1
  /\ hostReachable = TRUE
  /\ vm = "missing"
  /\ hostBoot = 1
  /\ highestSeqThisBoot = 0
  /\ hostOperation = NoRun
  /\ deliveries = {}
  /\ cancelsInFlight = {}
  /\ vmChangesPerOp = [i \in 1..MaxOps |-> 0]
  /\ requests = [k \in Everyone |-> Idle]
  /\ nextOp = 1
  /\ faults = 0
  /\ crashes = 0
  /\ partitions = 0
  /\ restarts = 0
  /\ drops = 0
  /\ drift = None
  /\ late = None
  /\ hostKeepsTombstone = FALSE
  /\ landing = NoLanding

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
  \/ Drift \/ LandLate \/ LandCut \/ AdapterTombstoneSweep
  \/ Terminated

Spec ==
  /\ Init /\ [][Next]_vars
  /\ WF_vars(Create)
  /\ \A k \in Clients : WF_vars(Request(k))
  /\ \A k \in Everyone : WF_vars(Answer(k))
  /\ WF_vars(Read) /\ WF_vars(Decide) /\ WF_vars(Send) /\ WF_vars(Cut)
  /\ WF_vars(Collect) /\ WF_vars(Deliver) /\ WF_vars(HostStep)
  /\ WF_vars(HostCancel) /\ WF_vars(Revive) /\ WF_vars(Heal)
  /\ WF_vars(AdapterTombstoneSweep) /\ WF_vars(LandCut)

-----------------------------------------------------------------------------
AnswerTrue ==
  \A k \in Everyone :
    requests[k].pc = "done" /\ requests[k].res = "ok"
      => Matches(requests[k].d, requests[k].vmAt) \/ requests[k].excused

SupersededHonest ==
  \A k \in Everyone :
    requests[k].res = "superseded" => requests[k].by # requests[k].d /\ requests[k].other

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

AllAnswered == <>(\A k \in Everyone : requests[k].pc = "done")
=============================================================================
