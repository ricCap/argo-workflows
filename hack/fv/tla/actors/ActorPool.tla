------------------------------ MODULE ActorPool ------------------------------
(***************************************************************************)
(* Isolation of workflows without actor steps from Agent Substrate, with   *)
(* the actor pool, in feat/agent-substrate-actor-templates at 292a024e6.   *)
(* References are to workflow/controller at that commit.                   *)
(*                                                                         *)
(*   queue    wfQueue: a key is queued at most once, and a key a worker    *)
(*            processes is not given to another worker until Done.         *)
(*   op       One operation takes the runtime and its pool when it starts  *)
(*            (actor.go:227 forOperation), and asks the pool for calls     *)
(*            (actorcalls/pool.go do). It never waits for an answer.       *)
(*   pool     POOL_SIZE goroutines make the calls (pool.go:272 work), at   *)
(*            most one per actor, and queue the workflow once a call       *)
(*            returns (pool.go:300). The code has two lanes, 16 goroutines *)
(*            for start, suspend and checkpoint and 8 for the rest: each   *)
(*            is a pool as modelled, and neither is used by a workflow     *)
(*            without actor steps.                                         *)
(*   requeue  RATE_LIMITED = TRUE is the code: a returned call queues its  *)
(*            workflow later, not at once: after 1s, or requeueTime if the *)
(*            call is made again (enqueueActorCallReturned, actor.go:306). *)
(*            Here, a timer of any length. The poll of a running actor may *)
(*            queue nothing: ActorPoll.tla.                                *)
(*   breaker  BREAKER = TRUE is the breaker of 5d47dc4f7 (cut since):      *)
(*            an unavailable answer opens it, then one probe goes through. *)
(*   reload   SetActorRuntime (actor.go:146-166) puts the new pool in      *)
(*            place, then stops the old one, waits for its goroutines,     *)
(*            and queues the workflows whose calls were dropped, at once.  *)
(*            Reloading to no runtime turns actors off. Stop is final.     *)
(*            Losing leadership (stopPool, actor.go:214) queues nothing:   *)
(*            it cancels the process's context (cmd/workflow-controller/   *)
(*            main.go:98, 187), so the process ends, and the next leader   *)
(*            lists every workflow. It is not modelled.                    *)
(*                                                                         *)
(* Each actor workflow has one actor here, and its step needs one call.    *)
(*                                                                         *)
(* Time: `now` counts ticks, and passes only when nothing that takes no    *)
(* time can happen (maximal progress). A call takes any time up to         *)
(* CALL_TIMEOUT; one that never gets an answer ends then, unavailable.     *)
(*                                                                         *)
(* INLINE_CALLS = TRUE makes the operation wait for its call, as the code  *)
(* did before the pool. STOP_REQUEUES = FALSE drops the calls of a stopped *)
(* pool without queueing their workflows. Both are wrong on purpose: they  *)
(* show that the invariants can fail.                                      *)
(*                                                                         *)
(* PANICS = TRUE lets any call panic. PANIC_RECOVERED = TRUE is the code:  *)
(* the panic is the call's error (pool.go make), not retried. FALSE is the *)
(* code at b63f4e976: it ends the controller.                              *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Workers, PodWfs, ActorWfs, NoKey,
    POOL_SIZE, CALL_TIMEOUT, BREAKER_WINDOW,
    RELOADS,          \* how often the runtime may be replaced or removed
    MAX_TIME,
    INLINE_CALLS, STOP_REQUEUES,
    PANICS, PANIC_RECOVERED,
    BREAKER, RATE_LIMITED

Wfs == PodWfs \cup ActorWfs

VARIABLES
    now, queued, enqAt,
    timer,     \* timer[a]: the workflow asked to be queued again later
    wk,        \* wk[w]: the operation worker w runs
    gen,       \* the current runtime's generation; 0 is no runtime
    lastGen,   \* the last generation given out
    call,      \* call[a]: the actor's call in the pool of generation call[a].gen
    lost,      \* workflows whose calls a stopping pool dropped, not queued yet
    brk,
    step,      \* step[a]: "wait" | "ok" | "error": the actor step
    podDone,
    up         \* the controller runs

vars == <<now, queued, enqAt, timer, wk, gen, lastGen, call, lost, brk, step, podDone, up>>

NoCall == [st |-> "none", gen |-> 0, until |-> 0, unavail |-> FALSE, panic |-> FALSE, probe |-> FALSE]
Idle == [key |-> NoKey, gen |-> 0, waits |-> FALSE]
Closed == [open |-> FALSE, until |-> 0, probeOut |-> FALSE]

Init ==
    /\ now = 0
    /\ queued = {}
    /\ enqAt = [k \in Wfs |-> 0]
    /\ timer = [a \in ActorWfs |-> FALSE]
    /\ wk = [w \in Workers |-> Idle]
    /\ gen = 1
    /\ lastGen = 1
    /\ call = [a \in ActorWfs |-> NoCall]
    /\ lost = {}
    /\ brk = Closed
    /\ step = [a \in ActorWfs |-> "new"]
    /\ podDone = [p \in PodWfs |-> FALSE]
    /\ up = TRUE

Processing == {wk[w].key : w \in Workers} \ {NoKey}
Gettable == queued \ Processing
InFlight == Cardinality({a \in ActorWfs : call[a].st = "flight"})

Queue(ks) ==
    /\ queued' = queued \cup ks
    /\ enqAt' = [k \in Wfs |-> IF k \in ks \ queued THEN now ELSE enqAt[k]]

\* An informer event, for a workflow that is not finished.
Event(k) ==
    /\ k \notin queued
    /\ k \in PodWfs => ~podDone[k]
    /\ k \in ActorWfs => step[k] = "new"
    /\ Queue({k})
    /\ UNCHANGED <<now, timer, wk, gen, lastGen, call, lost, brk, step, podDone, up>>

\* processNextItem (controller.go:1109), newWorkflowOperationCtx
\* (operator.go:245), which takes the runtime.
Get(w) ==
    /\ wk[w].key = NoKey
    /\ \E k \in Gettable :
        /\ queued' = queued \ {k}
        /\ wk' = [wk EXCEPT ![w] = [key |-> k, gen |-> gen, waits |-> FALSE]]
    /\ UNCHANGED <<now, enqAt, timer, gen, lastGen, call, lost, brk, step, podDone, up>>

\* A workflow without actor steps makes no runtime call.
OperatePod(w) ==
    /\ wk[w].key \in PodWfs
    /\ podDone' = [podDone EXCEPT ![wk[w].key] = TRUE]
    /\ wk' = [wk EXCEPT ![w] = Idle]
    /\ UNCHANGED <<now, queued, enqAt, timer, gen, lastGen, call, lost, brk, step, up>>

Refused == BREAKER /\ brk.open /\ (now < brk.until \/ brk.probeOut)

\* The operation of an actor workflow, at its call: startActorStep
\* (actor.go:695), Pool.do.
OperateActor(w) ==
    LET a == wk[w].key
        g == wk[w].gen
        mine == call[a].gen = g /\ call[a].st # "none"
        retry == timer' = [timer EXCEPT ![a] = TRUE]
    IN
    /\ a \in ActorWfs
    /\ ~wk[w].waits
    /\ \/ /\ step[a] \in {"ok", "error"}
          /\ wk' = [wk EXCEPT ![w] = Idle]
          /\ UNCHANGED <<timer, call, brk, step>>
       \/ /\ step[a] \in {"new", "wait"}
          /\ IF g = 0
             THEN \* actorRuntimeNotConfiguredMessage (actor.go:665)
                  /\ step' = [step EXCEPT ![a] = "error"]
                  /\ wk' = [wk EXCEPT ![w] = Idle]
                  /\ UNCHANGED <<timer, call, brk>>
             ELSE IF mine /\ call[a].st = "done"
             THEN \* the outcome is taken; an unavailable one is
                  \* transient, and queues the workflow with backoff
                  /\ call' = [call EXCEPT ![a] = NoCall]
                  /\ IF call[a].unavail
                     THEN retry /\ step' = [step EXCEPT ![a] = "wait"]
                     ELSE /\ step' = [step EXCEPT ![a] = IF call[a].panic THEN "error" ELSE "ok"]
                          /\ UNCHANGED timer
                  /\ wk' = [wk EXCEPT ![w] = Idle]
                  /\ UNCHANGED brk
             ELSE IF mine
             THEN \* pending: the pool queues the workflow when the call returns
                  /\ step' = [step EXCEPT ![a] = "wait"]
                  /\ wk' = [wk EXCEPT ![w] = Idle]
                  /\ UNCHANGED <<timer, call, brk>>
             ELSE IF g # gen \/ Refused
             THEN \* "being replaced" (errStopped), or the breaker's
                  \* refusal (BREAKER): both transient
                  /\ retry
                  /\ step' = [step EXCEPT ![a] = "wait"]
                  /\ wk' = [wk EXCEPT ![w] = Idle]
                  /\ UNCHANGED <<call, brk>>
             ELSE \* queued for the pool
                  /\ call' = [call EXCEPT ![a] = [NoCall EXCEPT !.st = "queued", !.gen = g, !.probe = BREAKER /\ brk.open]]
                  /\ brk' = IF BREAKER /\ brk.open THEN [brk EXCEPT !.probeOut = TRUE] ELSE brk
                  /\ step' = [step EXCEPT ![a] = "wait"]
                  /\ wk' = IF INLINE_CALLS THEN [wk EXCEPT ![w].waits = TRUE] ELSE [wk EXCEPT ![w] = Idle]
                  /\ UNCHANGED timer
    /\ UNCHANGED <<now, queued, enqAt, gen, lastGen, lost, podDone, up>>

\* INLINE_CALLS: the operation goes on once its call has returned.
InlineReturn(w) ==
    /\ wk[w].waits
    /\ call[wk[w].key].st \in {"done", "none"}
    /\ wk' = [wk EXCEPT ![w].waits = FALSE]
    /\ UNCHANGED <<now, queued, enqAt, timer, gen, lastGen, call, lost, brk, step, podDone, up>>

\* A pool goroutine takes a call (pool.go:272) and makes it. Substrate
\* answers after d ticks, or never: then the call times out, unavailable.
PoolCall(a) ==
    /\ call[a].st = "queued"
    /\ InFlight < POOL_SIZE
    /\ \/ \E d \in 0..CALL_TIMEOUT : \E u \in BOOLEAN :
            call' = [call EXCEPT ![a].st = "flight", ![a].until = now + d, ![a].unavail = u]
       \/ /\ PANICS
          /\ \E d \in 0..CALL_TIMEOUT :
                call' = [call EXCEPT ![a].st = "flight", ![a].until = now + d, ![a].panic = TRUE]
       \/ call' = [call EXCEPT ![a].st = "flight", ![a].until = now + CALL_TIMEOUT, ![a].unavail = TRUE]
    /\ UNCHANGED <<now, queued, enqAt, timer, wk, gen, lastGen, lost, brk, step, podDone, up>>

\* The call returns: its outcome is kept, then requeue (pool.go:289-301). A
\* panic counts as an answer.
PoolReturn(a) ==
    /\ call[a].st = "flight"
    /\ now >= call[a].until
    /\ call' = [call EXCEPT ![a].st = "done"]
    /\ brk' = CASE ~BREAKER -> brk
               []   call[a].unavail /\ (call[a].probe \/ ~brk.open) ->
                     [open |-> TRUE, until |-> now + BREAKER_WINDOW, probeOut |-> FALSE]
               []   ~call[a].unavail /\ call[a].probe -> Closed
               []   OTHER -> brk
    /\ IF RATE_LIMITED
       THEN timer' = [timer EXCEPT ![a] = TRUE] /\ UNCHANGED <<queued, enqAt>>
       ELSE Queue({a}) /\ UNCHANGED timer
    /\ up' = (up /\ (call[a].panic => PANIC_RECOVERED))
    /\ UNCHANGED <<now, wk, gen, lastGen, lost, step, podDone>>

\* A configuration reload replaces the runtime (g > 0) or removes it
\* (g = 0): the new pool is in place, and the old one dropped its calls that
\* have not returned (pool.go Stop). An outcome nobody took is lost too:
\* its workflow has been queued.
Reload ==
    /\ lastGen <= RELOADS
    /\ lost = {}
    /\ \E g \in {0, lastGen + 1} :
        /\ g # gen
        /\ gen' = g
    /\ lastGen' = lastGen + 1
    /\ lost' = {a \in ActorWfs : call[a].st \in {"queued", "flight"}}
    /\ call' = [a \in ActorWfs |-> NoCall]
    /\ brk' = Closed
    /\ UNCHANGED <<now, queued, enqAt, timer, wk, step, podDone, up>>

\* Stop has returned: SetActorRuntime queues the lost calls' workflows
\* (actor.go:162-164).
Stopped ==
    /\ lost # {}
    /\ lost' = {}
    /\ IF STOP_REQUEUES THEN Queue(lost) ELSE UNCHANGED <<queued, enqAt>>
    /\ UNCHANGED <<now, timer, wk, gen, lastGen, call, brk, step, podDone, up>>

\* woc.requeue's backoff, or AddRateLimited's wait, is over.
Timer(a) ==
    /\ timer[a]
    /\ timer' = [timer EXCEPT ![a] = FALSE]
    /\ Queue({a})
    /\ UNCHANGED <<now, wk, gen, lastGen, call, lost, brk, step, podDone, up>>

Instant ==
    \/ \E w \in Workers : \/ wk[w].key = NoKey /\ Gettable # {}
                          \/ wk[w].key # NoKey /\ ~wk[w].waits
                          \/ wk[w].waits /\ call[wk[w].key].st \in {"done", "none"}
    \/ \E a \in ActorWfs : \/ call[a].st = "queued" /\ InFlight < POOL_SIZE
                           \/ call[a].st = "flight" /\ now >= call[a].until

Tick ==
    /\ now < MAX_TIME
    /\ ~Instant
    /\ now' = now + 1
    /\ UNCHANGED <<queued, enqAt, timer, wk, gen, lastGen, call, lost, brk, step, podDone, up>>

Next ==
  /\ up
  /\
    \/ Tick \/ Reload \/ Stopped
    \/ \E k \in Wfs : Event(k)
    \/ \E w \in Workers : Get(w) \/ OperatePod(w) \/ OperateActor(w) \/ InlineReturn(w)
    \/ \E a \in ActorWfs : PoolCall(a) \/ PoolReturn(a) \/ Timer(a)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* A workflow without actor steps never waits in the queue for Substrate,
\* for another workflow's calls, or for a configuration reload.
PodNeverWaits ==
    \A p \in PodWfs : p \in queued => now = enqAt[p]

\* An actor step that waits is always looked at again: its workflow is
\* queued, in an operation, timed, has a call out, or is being queued by a
\* reload.
NoLostWakeup ==
    \A a \in ActorWfs : step[a] = "wait" =>
        \/ a \in queued \/ a \in Processing \/ timer[a] \/ a \in lost
        \/ call[a].st \in {"queued", "flight"}

PoolBounded == InFlight <= POOL_SIZE

\* Nothing an actor workflow does ends the controller.
ControllerUp == up
=============================================================================
