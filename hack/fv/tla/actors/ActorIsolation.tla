--------------------------- MODULE ActorIsolation ---------------------------
(***************************************************************************)
(* Isolation of workflows without actor steps from Agent Substrate.        *)
(*                                                                         *)
(* The workflow controller's workqueue and its workflow workers, shared    *)
(* by every workflow, as in the actor templates branch                     *)
(* (pipekit/argo-workflows cuts-absorb at 5cf6a090a):                      *)
(*   queue    wfQueue (client-go workqueue): a key is queued at most once, *)
(*            and a key that a worker processes is not given to another   *)
(*            worker until Done (controller.go:1086-1090).                 *)
(*   workers  --workflow-workers goroutines (controller.go:576,            *)
(*            cmd/workflow-controller/main.go:216, default 32).            *)
(*   reconcile  One reconcile of a pod workflow makes no Substrate call,   *)
(*            so it is one instant step. One reconcile of an actor         *)
(*            workflow calls Substrate synchronously from operate()        *)
(*            (operator.go:432, 583-584): Start (actor.go:613), Status     *)
(*            (actor.go:1040), Delete (actor.go:1149) and Suspend          *)
(*            (actor.go:1163), through budgetedRuntime                     *)
(*            (actor.go:155-166, 235-271). It makes no call once it has    *)
(*            made actorCallBudget calls (actor.go:75), once its calls     *)
(*            have taken callTimeout in all, after a transient error, or   *)
(*            while the breaker is open.                                   *)
(*   breaker  One actorBreaker for the runtime, shared by every workflow   *)
(*            (actor_breaker.go:70-103). An unavailable answer (gRPC       *)
(*            Unavailable or DeadlineExceeded, substrate/errors.go:15)     *)
(*            opens it for a window; then one probe goes through, and an   *)
(*            answer closes it. The window does not double here.           *)
(*   timeouts A call ends at the latest after callTimeout                  *)
(*            (config/actors.go:247, 10s). A synchronous Suspend           *)
(*            (substrate/runtime.go:437) and CreateTag end after           *)
(*            snapshotCallTimeout (substrate/client.go:25, 105-116, 10m).  *)
(*                                                                         *)
(* DESIGN = "pool" is a proposed fix: a separate pool of actor workers     *)
(* makes the Substrate calls. A reconcile only queues a request for an     *)
(* actor, and the actor worker queues the workflow again with the result.  *)
(* "poolNoDedup" is the same pool without the check that the workflow has  *)
(* no request out yet.                                                     *)
(*                                                                         *)
(* Time: `now` counts ticks. Steps other than Tick take no time, and time  *)
(* passes only when no worker can take a step (maximal progress): a        *)
(* worker takes a queued key at once, and a reconcile without calls ends   *)
(* at once. So a pod workflow waits in the queue only while every worker   *)
(* waits for Substrate.                                                    *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Workers,          \* the workflow workers
    ActorWorkers,     \* the actor workers (DESIGN "pool" and "poolNoDedup")
    PodWfs,           \* workflows without actor steps
    ActorWfs,         \* workflows with actor steps
    NoKey,            \* model value: no key
    DESIGN,           \* "inline" (Go) | "pool" | "poolNoDedup"
    BUDGET,           \* actorCallBudget
    CALL_TIMEOUT,     \* callTimeout, in ticks; also the time budget
    SNAPSHOT_TIMEOUT, \* snapshotCallTimeout, in ticks
    BREAKER_WINDOW,   \* the breaker's window, in ticks (3 callTimeouts)
    POD_MAX_WAIT,     \* the ticks a pod workflow may wait in the queue
    MAX_TIME          \* bound on `now`, to keep the state space finite

Wfs == PodWfs \cup ActorWfs
Kinds == {"call", "snapshot"}
Timeout(kind) == IF kind = "snapshot" THEN SNAPSHOT_TIMEOUT ELSE CALL_TIMEOUT

VARIABLES
    now,       \* ticks
    queued,    \* the keys in wfQueue
    enqAt,     \* enqAt[k]: when k was last added to wfQueue
    wk,        \* wk[w]: workflow worker w
    brk,       \* the breaker
    inbox,     \* inbox[a]: requests of workflow a that no actor worker has taken
    aw         \* aw[x]: actor worker x

vars == <<now, queued, enqAt, wk, brk, inbox, aw>>

\* st: "idle" | "busy" (reconciling, or holding a request) | "call" (waiting
\* for Substrate from `start` until `until`). unavail: the call ends with an
\* unavailable error. left, spent: budgetedRuntime's calls left and time
\* spent. stopped: budgetedRuntime stopped. probe: the call is the probe.
Idle == [st |-> "idle", key |-> NoKey, left |-> 0, spent |-> 0, stopped |-> FALSE,
         start |-> 0, until |-> 0, unavail |-> FALSE, probe |-> FALSE]

Processing == {wk[w].key : w \in {v \in Workers : wk[v].st # "idle"}}
Gettable == queued \ Processing
Outstanding(a) ==
    inbox[a] + Cardinality({x \in ActorWorkers : aw[x].st # "idle" /\ aw[x].key = a})

Init ==
    /\ now = 0
    /\ queued = {}
    /\ enqAt = [k \in Wfs |-> 0]
    /\ wk = [w \in Workers |-> Idle]
    /\ brk = [open |-> FALSE, until |-> 0, probeOut |-> FALSE]
    /\ inbox = [a \in ActorWfs |-> 0]
    /\ aw = [x \in ActorWorkers |-> Idle]

\* wfQueue.Add, AddAfter or AddRateLimited: an informer event, a resync
\* (controller.go:1141) or a requeue by the workflow's own reconcile
\* (woc.requeueAfter). A queued key is not added again.
Enqueue(k) ==
    /\ k \notin queued
    /\ queued' = queued \cup {k}
    /\ enqAt' = [enqAt EXCEPT ![k] = now]
    /\ UNCHANGED <<now, wk, brk, inbox, aw>>

\* processNextItem: wfQueue.Get (controller.go:1086), then operate
\* (controller.go:1190) with a new budgetedRuntime (operator.go:231).
Get(w) ==
    /\ wk[w].st = "idle"
    /\ \E k \in Gettable :
        /\ queued' = queued \ {k}
        /\ wk' = [wk EXCEPT ![w] = [Idle EXCEPT !.st = "busy", !.key = k, !.left = BUDGET]]
    /\ UNCHANGED <<now, enqAt, brk, inbox, aw>>

\* budgetedRuntime.take (actor.go:249-264) with actorBreaker.allow
\* (actor_breaker.go:70-81): the call may go, as the probe if the breaker
\* is open and its window has passed.
MayCall(w) ==
    /\ wk[w].left > 0
    /\ wk[w].spent < CALL_TIMEOUT
    /\ ~wk[w].stopped
    /\ brk.open => (now >= brk.until /\ ~brk.probeOut)

\* A Substrate call from operate() on the workflow worker (DESIGN "inline"):
\* budgetedCall (actor.go:235). The call is answered at once, answered
\* before its timeout, or times out (DeadlineExceeded: unavailable).
Call(w) ==
    /\ DESIGN = "inline"
    /\ wk[w].st = "busy"
    /\ wk[w].key \in ActorWfs
    /\ MayCall(w)
    /\ LET probe == brk.open IN
       /\ brk' = IF probe THEN [brk EXCEPT !.probeOut = TRUE] ELSE brk
       /\ \E kind \in Kinds :
           \/ wk' = [wk EXCEPT ![w].left = @ - 1, ![w].st = "call", ![w].start = now,
                               ![w].until = now, ![w].unavail = FALSE, ![w].probe = probe]
           \/ \E d \in 1..(Timeout(kind) - 1) :
               wk' = [wk EXCEPT ![w].left = @ - 1, ![w].st = "call", ![w].start = now,
                                ![w].until = now + d, ![w].unavail = FALSE, ![w].probe = probe]
           \/ wk' = [wk EXCEPT ![w].left = @ - 1, ![w].st = "call", ![w].start = now,
                            ![w].until = now + Timeout(kind), ![w].unavail = TRUE, ![w].probe = probe]
    /\ UNCHANGED <<now, queued, enqAt, inbox, aw>>

\* The call returns: budgetedCall counts its time (actor.go:244), the
\* breaker records it (actor_breaker.go:84-103), and a transient error
\* stops the budget (budgetedRuntime.note, actor.go:266).
Return(w) ==
    /\ wk[w].st = "call"
    /\ now >= wk[w].until
    /\ wk' = [wk EXCEPT ![w].st = "busy", ![w].spent = @ + (now - wk[w].start),
                        ![w].stopped = @ \/ wk[w].unavail]
    /\ brk' = CASE wk[w].unavail /\ (wk[w].probe \/ ~brk.open) ->
                    [open |-> TRUE, until |-> now + BREAKER_WINDOW, probeOut |-> FALSE]
              []   ~wk[w].unavail /\ wk[w].probe ->
                    [open |-> FALSE, until |-> 0, probeOut |-> FALSE]
              []   OTHER -> brk
    /\ UNCHANGED <<now, queued, enqAt, inbox, aw>>

\* DESIGN "pool": the reconcile queues one request for its actors, and does
\* not wait. With "pool", only when the workflow has no request out.
Submit(w) ==
    /\ DESIGN # "inline"
    /\ wk[w].st = "busy"
    /\ wk[w].key \in ActorWfs
    /\ wk[w].left > 0
    /\ DESIGN = "pool" => Outstanding(wk[w].key) = 0
    /\ inbox[wk[w].key] < 2
    /\ inbox' = [inbox EXCEPT ![wk[w].key] = @ + 1]
    /\ wk' = [wk EXCEPT ![w].left = 0]
    /\ UNCHANGED <<now, queued, enqAt, brk, aw>>

\* The reconcile ends: persistUpdates, then wfQueue.Done (controller.go:1090).
Finish(w) ==
    /\ wk[w].st = "busy"
    /\ wk' = [wk EXCEPT ![w] = Idle]
    /\ UNCHANGED <<now, queued, enqAt, brk, inbox, aw>>

\* The actor worker queues the workflow again with the result.
Requeue(a) ==
    IF a \in queued
    THEN UNCHANGED <<queued, enqAt>>
    ELSE /\ queued' = queued \cup {a}
         /\ enqAt' = [enqAt EXCEPT ![a] = now]

AwGet(x) ==
    /\ aw[x].st = "idle"
    /\ \E a \in ActorWfs :
        /\ inbox[a] > 0
        /\ inbox' = [inbox EXCEPT ![a] = @ - 1]
        /\ aw' = [aw EXCEPT ![x] = [Idle EXCEPT !.st = "busy", !.key = a]]
    /\ UNCHANGED <<now, queued, enqAt, wk, brk>>

AwCall(x) ==
    /\ aw[x].st = "busy"
    /\ \E kind \in Kinds :
        \/ /\ aw' = [aw EXCEPT ![x] = Idle]
           /\ Requeue(aw[x].key)
        \/ /\ \E d \in 1..Timeout(kind) :
                aw' = [aw EXCEPT ![x].st = "call", ![x].until = now + d]
           /\ UNCHANGED <<queued, enqAt>>
    /\ UNCHANGED <<now, wk, brk, inbox>>

AwReturn(x) ==
    /\ aw[x].st = "call"
    /\ now >= aw[x].until
    /\ aw' = [aw EXCEPT ![x] = Idle]
    /\ Requeue(aw[x].key)
    /\ UNCHANGED <<now, wk, brk, inbox>>

\* A step that takes no time is possible.
InstantEnabled ==
    \/ \E w \in Workers :
        \/ wk[w].st = "busy"
        \/ wk[w].st = "call" /\ now >= wk[w].until
        \/ wk[w].st = "idle" /\ Gettable # {}
    \/ \E x \in ActorWorkers :
        \/ aw[x].st = "busy"
        \/ aw[x].st = "call" /\ now >= aw[x].until
        \/ aw[x].st = "idle" /\ \E a \in ActorWfs : inbox[a] > 0

Tick ==
    /\ now < MAX_TIME
    /\ ~InstantEnabled
    /\ now' = now + 1
    /\ UNCHANGED <<queued, enqAt, wk, brk, inbox, aw>>

Next ==
    \/ Tick
    \/ \E k \in Wfs : Enqueue(k)
    \/ \E w \in Workers : Get(w) \/ Call(w) \/ Return(w) \/ Submit(w) \/ Finish(w)
    \/ \E x \in ActorWorkers : AwGet(x) \/ AwCall(x) \/ AwReturn(x)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* A workflow without actor steps waits in the queue at most POD_MAX_WAIT
\* ticks. With POD_MAX_WAIT = 0: it never waits for Substrate.
PodWaitBounded ==
    \A k \in PodWfs : k \in queued => now - enqAt[k] <= POD_MAX_WAIT

\* No actor workflow has two requests out at once, so no call is made twice.
NoDuplicateCall ==
    \A a \in ActorWfs : Outstanding(a) <= 1
=============================================================================
