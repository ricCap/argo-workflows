------------------------------ MODULE ActorPoll ------------------------------
(***************************************************************************)
(* Polling a running actor, at 292a024e6. A status call that finds the     *)
(* actor well queues nothing (actorcalls/pool.go work: quiet), so the      *)
(* workflow is looked at again only because                                *)
(*                                                                         *)
(*   - the operation that asked for the poll had queued the next one       *)
(*     before asking (actor.go pollActors: requeueAfter, then Status), and *)
(*   - an operation that asked for another call for the actor meanwhile    *)
(*     marked the call as waited for (pool.go do: c.waited).               *)
(*                                                                         *)
(* SETS_TIMER = FALSE and WAITED = FALSE leave each out: wrong on purpose. *)
(*                                                                         *)
(* One workflow, one actor. Its step runs, and is polled ("poll"), until   *)
(* it ends or the poll finds it crashed; its actor is then settled         *)
(* ("settle": suspend, revert or delete). An operation reads the workflow  *)
(* when it starts, so it may poll a step that has ended since.             *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS SETS_TIMER, WAITED, RELOADS

VARIABLES
    queued,    \* the workflow is in wfQueue
    timer,     \* it is queued again later (AddAfter); several count as one
    pc,        \* the operation: "idle" | "run" | "poll" | "ask"
    read,      \* what the operation read of want
    old,       \* the operation holds a pool that a reload has stopped
    want,      \* "poll" | "settle" | "done"
    call,      \* the actor's call in the pool
    out,       \* the outcome that no operation has taken
    reloads

vars == <<queued, timer, pc, read, old, want, call, out, reloads>>

NoCall == [op |-> "none", waited |-> FALSE]
NoOutcome == [op |-> "none", ok |-> FALSE]

Init ==
    /\ queued = TRUE /\ timer = FALSE
    /\ pc = "idle" /\ read = "poll" /\ old = FALSE
    /\ want = "poll" /\ call = NoCall /\ out = NoOutcome
    /\ reloads = 0

\* argo-agent reports the step's result: an informer event.
StepEnds ==
    /\ want = "poll"
    /\ want' = "settle" /\ queued' = TRUE
    /\ UNCHANGED <<timer, pc, read, old, call, out, reloads>>

Get ==
    /\ pc = "idle" /\ queued
    /\ queued' = FALSE /\ pc' = "run" /\ read' = want /\ old' = FALSE
    /\ UNCHANGED <<timer, want, call, out, reloads>>

\* pollActors, the answer: an actor that crashed ends the step, and the same
\* operation goes on to settle it. A poll that failed, or found the actor
\* well, goes on to the next poll.
TakePoll ==
    /\ pc = "run" /\ read = "poll"
    /\ out' = NoOutcome
    /\ \/ pc' = "poll" /\ UNCHANGED <<read, want>>
       \/ /\ out.op = "status" /\ ~out.ok
          /\ read' = "settle" /\ want' = "settle" /\ UNCHANGED pc
    /\ UNCHANGED <<queued, timer, old, call, reloads>>

\* pollDue, requeueAfter: due or not, the workflow is queued again later.
NextPoll ==
    /\ pc = "poll"
    /\ timer' = (timer \/ SETS_TIMER)
    /\ pc' \in {"ask", "idle"}
    /\ UNCHANGED <<queued, read, old, want, call, out, reloads>>

\* Pool.do for op. A pool that has stopped refuses.
Do(op) ==
    call' = CASE old -> call
              [] ~old /\ call.op = "none" -> [op |-> op, waited |-> FALSE]
              [] ~old /\ call.op \notin {"none", op} -> [call EXCEPT !.waited = WAITED]
              [] OTHER -> call

AskPoll ==
    /\ pc = "ask"
    /\ Do("status") /\ pc' = "idle"
    /\ UNCHANGED <<queued, timer, read, old, want, out, reloads>>

Settle ==
    /\ pc = "run" /\ read = "settle"
    /\ pc' = "idle"
    /\ out' = IF old THEN out ELSE NoOutcome
    /\ IF ~old /\ out.op = "settle"
       THEN IF out.ok
            THEN want' = "done" /\ UNCHANGED <<timer, call>>
            ELSE timer' = TRUE /\ UNCHANGED <<want, call>>
       ELSE /\ Do("settle")
            /\ timer' = (timer \/ old)   \* errStopped is transient
            /\ UNCHANGED want
    /\ UNCHANGED <<queued, read, old, reloads>>

Finished ==
    /\ pc = "run" /\ read = "done"
    /\ pc' = "idle"
    /\ UNCHANGED <<queued, timer, read, old, want, call, out, reloads>>

\* The call returns: work.
Return ==
    /\ call.op # "none"
    /\ \E ok \in BOOLEAN :
        /\ out' = [op |-> call.op, ok |-> ok]
        /\ timer' = (timer \/ ~(call.op = "status" /\ ok /\ ~call.waited))
    /\ call' = NoCall
    /\ UNCHANGED <<queued, pc, read, old, want, reloads>>

Timer ==
    /\ timer
    /\ timer' = FALSE /\ queued' = TRUE
    /\ UNCHANGED <<pc, read, old, want, call, out, reloads>>

\* An outcome that nobody takes is dropped after outcomeTTL.
Expire ==
    /\ out # NoOutcome
    /\ out' = NoOutcome
    /\ UNCHANGED <<queued, timer, pc, read, old, want, call, reloads>>

\* SetActorRuntime: a new pool, and the workflow of a dropped call is queued.
\* ActorPool.tla has the steps of this.
Reload ==
    /\ reloads < RELOADS
    /\ reloads' = reloads + 1
    /\ queued' = (queued \/ call.op # "none")
    /\ call' = NoCall /\ out' = NoOutcome
    /\ old' = (pc # "idle")
    /\ UNCHANGED <<timer, pc, read, want>>

Next == StepEnds \/ Get \/ TakePoll \/ NextPoll \/ AskPoll \/ Settle \/ Finished
        \/ Return \/ Timer \/ Expire \/ Reload

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* Until the actor is settled, the workflow is always looked at again.
NoLostWakeup ==
    want # "done" => queued \/ timer \/ pc # "idle" \/ call.op # "none"
=============================================================================
