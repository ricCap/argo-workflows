--------------------------- MODULE ActorLifecycle ---------------------------
(***************************************************************************)
(* Turning actor templates on and off, with a configuration that can be    *)
(* wrong, in feat/agent-substrate-actor-templates at 292a024e6. References *)
(* are to workflow/controller at that commit.                              *)
(*                                                                         *)
(*   cfg      the `actors` key of workflow-controller-configmap:           *)
(*            "unset", "good", "invalid" (it parses, but cannot be used:   *)
(*            ActorsConfig.Validate or newActorRuntime) or "typo" (an      *)
(*            unknown key or a wrong type under `actors`:                  *)
(*            yaml.UnmarshalStrict, for the whole ConfigMap,               *)
(*            config/controller.go:55).                                    *)
(*   rt       the runtime the controller runs with: configureActors        *)
(*            (actor_config.go:58).                                        *)
(*   up       the controller runs. A ConfigMap that does not parse exits   *)
(*            it (controller.go:915-921), and since the re-cut             *)
(*            so does one that cannot be used: configureActors returns an  *)
(*            error (actor_config.go:70-78), and updateConfig              *)
(*            (config.go:85) is fatal (applyConfig, controller.go:925, on  *)
(*            a reload and at start). It is restarted into the same.       *)
(*   ver      "new", or "old": a version without actor templates, whose    *)
(*            strict parsing refuses `actors` itself.                      *)
(*   pod      a workflow without actor steps.                              *)
(*   wf       a workflow with one actor step, then one pod step.           *)
(*   left     its actor is on record in status.actors, not yet deleted.    *)
(*   exists   its actor exists in Agent Substrate.                         *)
(*   fin      its actors finalizer.                                        *)
(*   byHand   someone removed the finalizer by hand, as the                *)
(*            ActorCleanupBlocked event says (actor_cleanup.go:228). The   *)
(*            actors-abandon annotation of 5d47dc4f7 was cut.              *)
(*                                                                         *)
(* INVALID_STOPS = TRUE is the re-cut: a configuration that parses but     *)
(* cannot be used stops the controller. FALSE is the code at 5d47dc4f7: it *)
(* keeps the last good runtime, or none.                                   *)
(*                                                                         *)
(* PARSE_ISOLATED = TRUE treats an `actors` value that does not parse, or  *)
(* cannot be used, as no actors: the alternative, not adopted.             *)
(*                                                                         *)
(* RELEASE says when a finished workflow loses the finalizer: "empty", the *)
(* code, once no actor is left, with a runtime or not                      *)
(* (finishWithoutActorsLeft, actor_cleanup.go:152); "runtime", the code at *)
(* b63f4e976, only with a runtime; "always", wrong on purpose.             *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    Cfgs,             \* the configurations the administrator may set
    EDITS,            \* how often the configuration may change
    MAY_ROLLBACK,     \* the administrator may go back to a version without actors
    USER_DELETES,     \* the user deletes the actor workflow
    USER_REMOVES,     \* the user removes the finalizer by hand when blocked
    INVALID_STOPS, PARSE_ISOLATED, RELEASE

VARIABLES ver, up, cfg, rt, edits, pod, wf, left, exists, fin, del, byHand, gone, started

vars == <<ver, up, cfg, rt, edits, pod, wf, left, exists, fin, del, byHand, gone, started>>
wfVars == <<wf, left, exists, fin, del, byHand, gone>>

\* The version v starts, and stays up, with the configuration c.
Accepted(v, c) ==
    IF v = "old" THEN c = "unset"
    ELSE \/ PARSE_ISOLATED
         \/ c = "unset" \/ c = "good"
         \/ c = "invalid" /\ ~INVALID_STOPS

Init ==
    /\ ver = "new" /\ up = TRUE /\ cfg = "unset" /\ rt = FALSE /\ edits = 0
    /\ pod = "new"
    /\ wf = "absent"   \* absent | actorStep | podStep | done
    /\ left = FALSE /\ exists = FALSE /\ fin = FALSE
    /\ del = FALSE /\ byHand = FALSE /\ gone = FALSE
    /\ started = FALSE

\* The administrator edits the ConfigMap; the informer applies it
\* (applyConfig, controller.go:925; configureActors). A changed
\* configuration replaces the runtime (SetActorRuntime, actor.go:146).
Edit ==
    /\ edits < EDITS
    /\ \E c \in Cfgs \ {cfg} :
        /\ cfg' = c
        /\ IF ~up THEN UNCHANGED <<up, rt>>
           ELSE IF ~Accepted(ver, c) THEN up' = FALSE /\ rt' = FALSE
           ELSE /\ up' = TRUE
                /\ rt' = CASE c = "good"    -> TRUE
                           [] c = "invalid" -> rt /\ ~INVALID_STOPS
                           [] OTHER         -> FALSE
    /\ edits' = edits + 1
    /\ UNCHANGED <<ver, pod, wfVars, started>>

\* The controller's pod restarts, by itself or after an exit.
Restart ==
    /\ Accepted(ver, cfg)
    /\ ~up
    /\ up' = TRUE
    /\ rt' = (ver = "new" /\ cfg = "good")
    /\ UNCHANGED <<ver, cfg, edits, pod, wfVars, started>>

Crash ==
    /\ up /\ edits < EDITS
    /\ up' = FALSE /\ rt' = FALSE /\ edits' = edits + 1
    /\ UNCHANGED <<ver, cfg, pod, wfVars, started>>

Rollback ==
    /\ MAY_ROLLBACK /\ ver = "new"
    /\ ver' = "old" /\ up' = FALSE /\ rt' = FALSE
    /\ UNCHANGED <<cfg, edits, pod, wfVars, started>>

\* A workflow without actor steps is reconciled.
PodStep ==
    /\ up /\ pod # "done"
    /\ pod' = IF pod = "new" THEN "running" ELSE "done"
    /\ UNCHANGED <<ver, up, cfg, rt, edits, wfVars, started>>

\* A workflow with an actor step is submitted once actors are on: validation
\* refuses it otherwise (actorValidation, actor.go:170). Its first operation
\* records the actor and adds the finalizer (actorFor, actor.go:910;
\* addActorRecord, actor.go:473).
Submit ==
    /\ up /\ rt /\ wf = "absent" /\ ~started
    /\ wf' = "actorStep" /\ left' = TRUE /\ fin' = TRUE /\ started' = TRUE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, exists, del, byHand, gone>>

Live == up /\ ver = "new" /\ ~gone

\* The actor is created by a later operation than the one that records it
\* (actor.go:737).
StartActor ==
    /\ Live /\ rt /\ wf = "actorStep" /\ left /\ ~exists
    /\ exists' = TRUE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, left, fin, del, byHand, gone, started>>

\* The actor step ends: by its result, or, without a runtime, as Error
\* (startActorStep, actor.go:695; pollActors, actor.go:1256).
EndActorStep ==
    /\ Live /\ wf = "actorStep"
    /\ wf' = "podStep"
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, left, exists, fin, del, byHand, gone, started>>

\* endActorStep (actor.go:1406) deletes an ended step's own actor, or
\* finishWorkflowActors a finished workflow's (actor_cleanup.go:62). It needs
\* the runtime. A keyless record is dropped only once its actor is deleted
\* (deleteActor, actor.go:1438-1448).
DeleteActor ==
    /\ Live /\ rt /\ left /\ wf \in {"podStep", "done"}
    /\ left' = FALSE /\ exists' = FALSE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, fin, del, byHand, gone, started>>

\* The pod step ends, and the workflow with it. The old version does this too.
EndWorkflow ==
    /\ up /\ ~gone /\ wf = "podStep"
    /\ wf' = "done"
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, left, exists, fin, del, byHand, gone, started>>

\* The old version knows no actor step: it ends the workflow with an error.
OldEndsWorkflow ==
    /\ up /\ ver = "old" /\ wf = "actorStep"
    /\ wf' = "done"
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, left, exists, fin, del, byHand, gone, started>>

\* finishWorkflowActors (actor_cleanup.go:62-63): finishWithoutActorsLeft
\* (line 152) looks at what is left before anything looks for a runtime
\* (line 70).
ReleaseFinalizer ==
    /\ Live /\ fin /\ (wf = "done" \/ del)
    /\ \/ rt /\ ~left
       \/ RELEASE = "empty" /\ ~left
       \/ RELEASE = "always"
    /\ fin' = FALSE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, left, exists, del, byHand, gone, started>>

UserDeletes ==
    /\ USER_DELETES /\ wf = "done" /\ ~del
    /\ del' = TRUE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, left, exists, fin, byHand, gone, started>>

\* The ActorCleanupBlocked event says to remove the finalizer by hand
\* (actor_cleanup.go:228), which leaves the actor in Agent Substrate.
UserRemovesFinalizer ==
    /\ USER_REMOVES /\ wf = "done" /\ fin /\ ~rt
    /\ fin' = FALSE /\ byHand' = TRUE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, left, exists, del, gone, started>>

\* The API server removes a deleted object once it has no finalizer.
Collected ==
    /\ del /\ ~fin /\ ~gone
    /\ gone' = TRUE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, left, exists, fin, del, byHand, started>>

Controller == PodStep \/ StartActor \/ EndActorStep \/ DeleteActor \/ EndWorkflow \/ OldEndsWorkflow \/ ReleaseFinalizer
Next == Edit \/ Restart \/ Crash \/ Rollback \/ Submit \/ UserDeletes \/ UserRemovesFinalizer \/ Collected \/ Controller

Spec ==
    /\ Init /\ [][Next]_vars
    /\ WF_vars(Restart) /\ WF_vars(PodStep) /\ WF_vars(EndActorStep) /\ WF_vars(DeleteActor)
    /\ WF_vars(EndWorkflow) /\ WF_vars(OldEndsWorkflow) /\ WF_vars(ReleaseFinalizer)
    /\ WF_vars(UserDeletes) /\ WF_vars(UserRemovesFinalizer) /\ WF_vars(Collected)

-----------------------------------------------------------------------------
\* No configuration of actors leaves the controller unable to run.
ControllerCanRun == Accepted(ver, cfg)

\* A workflow without actor steps always completes.
PodCompletes == <>(pod = "done")

\* A workflow with an actor step completes, whatever happens to actors.
ActorWorkflowCompletes == (wf = "actorStep") ~> (wf = "done")

\* A finished workflow with no actor left to delete does not keep the
\* finalizer, with actors on or off.
EmptyWorkflowReleased == (wf = "done" /\ ~left) ~> ~fin

\* An actor that exists keeps the finalizer on its workflow, so it is not
\* forgotten in Agent Substrate, unless someone removed it by hand.
NoActorForgotten == exists => fin \/ byHand

\* A finished workflow the user deletes goes away.
DeletedGoes == del ~> gone
=============================================================================
