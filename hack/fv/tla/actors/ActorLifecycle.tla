--------------------------- MODULE ActorLifecycle ---------------------------
(***************************************************************************)
(* Turning actor templates on and off, with a configuration that can be    *)
(* wrong, on the controller at pipekit/argo-workflows cuts-absorb-v2,      *)
(* b63f4e976. All file:line references are to that commit, in              *)
(* workflow/controller unless a path is given.                             *)
(*                                                                         *)
(*   cfg      the `actors` key of workflow-controller-configmap:           *)
(*            "unset", "good", "invalid" (it parses, but cannot be used:   *)
(*            ActorsConfig.Validate) or "typo" (an unknown key or a wrong  *)
(*            type under `actors`: yaml.UnmarshalStrict, for the whole     *)
(*            ConfigMap, config/controller.go:55).                         *)
(*   rt       the runtime the controller runs with: configureActors        *)
(*            (actor_config.go:56-103). An invalid reload keeps the last   *)
(*            good one; an invalid start-up has none.                      *)
(*   up       the controller runs. A ConfigMap that does not parse exits   *)
(*            it, on a reload (controller.go:909-915) and at start-up      *)
(*            (controller.go:895-901), so it is restarted into the same.   *)
(*   ver      "new", or "old": a version without actor templates, whose    *)
(*            strict parsing refuses `actors` itself.                      *)
(*   pod      a workflow without actor steps.                              *)
(*   wf       a workflow with one actor step, then one pod step.           *)
(*   left     its actors not yet deleted. fin: its actors finalizer.       *)
(*                                                                         *)
(* PARSE_ISOLATED = TRUE is a fix: a wrong `actors` key is treated as an   *)
(* invalid configuration of actors only. RELEASE_EMPTY = TRUE is a fix:    *)
(* without a runtime, a finished workflow with no actor left loses the     *)
(* finalizer.                                                              *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    Cfgs,             \* the configurations the administrator may set
    EDITS,            \* how often the configuration may change
    MAY_ROLLBACK,     \* the administrator may go back to a version without actors
    USER_DELETES,     \* the user deletes the actor workflow
    USER_ABANDONS,    \* the user annotates actors-abandon when blocked
    PARSE_ISOLATED, RELEASE_EMPTY

VARIABLES ver, up, cfg, rt, edits, pod, wf, left, fin, del, abandon, gone, started

vars == <<ver, up, cfg, rt, edits, pod, wf, left, fin, del, abandon, gone, started>>
wfVars == <<wf, left, fin, del, abandon, gone>>

Parses(v, c) ==
    IF v = "old" THEN c = "unset" ELSE c # "typo" \/ PARSE_ISOLATED

Init ==
    /\ ver = "new" /\ up = TRUE /\ cfg = "unset" /\ rt = FALSE /\ edits = 0
    /\ pod = "new"
    /\ wf = "absent"   \* absent | actorStep | podStep | done
    /\ left = FALSE /\ fin = FALSE
    /\ del = FALSE /\ abandon = FALSE /\ gone = FALSE
    /\ started = FALSE

\* The administrator edits the ConfigMap; the informer applies it
\* (controller.go:747, applyConfig, configureActors).
Edit ==
    /\ edits < EDITS
    /\ \E c \in Cfgs \ {cfg} :
        /\ cfg' = c
        /\ IF ~up THEN UNCHANGED <<up, rt>>
           ELSE IF ~Parses(ver, c) THEN up' = FALSE /\ rt' = FALSE
           ELSE /\ up' = TRUE
                /\ rt' = CASE c = "good"  -> TRUE
                           [] c = "unset" -> FALSE
                           [] OTHER       -> rt
    /\ edits' = edits + 1
    /\ UNCHANGED <<ver, pod, wfVars, started>>

\* The controller's pod restarts, by itself or after an exit.
Restart ==
    /\ Parses(ver, cfg)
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
\* refuses it otherwise.
Submit ==
    /\ up /\ rt /\ wf = "absent" /\ ~started
    /\ wf' = "actorStep" /\ left' = TRUE /\ fin' = TRUE /\ started' = TRUE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, del, abandon, gone>>

Live == up /\ ver = "new" /\ ~gone

\* The actor step ends: by its result, or, without a runtime, as Error
\* (pollActors, actor.go:1147-1150; startActorStep, actor.go:602).
EndActorStep ==
    /\ Live /\ wf = "actorStep"
    /\ wf' = "podStep"
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, left, fin, del, abandon, gone, started>>

\* endActorStep (actor.go:1261) deletes an ended step's own actor, or
\* finishWorkflowActors a finished workflow's (actor_cleanup.go:97). It
\* needs the runtime.
DeleteActor ==
    /\ Live /\ rt /\ left /\ wf \in {"podStep", "done"}
    /\ left' = FALSE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, fin, del, abandon, gone, started>>

\* The pod step ends, and the workflow with it. The old version does this too.
EndWorkflow ==
    /\ up /\ ~gone /\ wf = "podStep"
    /\ wf' = "done"
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, left, fin, del, abandon, gone, started>>

\* The old version knows no actor step: it ends the workflow with an error.
OldEndsWorkflow ==
    /\ up /\ ver = "old" /\ wf = "actorStep"
    /\ wf' = "done"
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, left, fin, del, abandon, gone, started>>

\* finishWorkflowActors (actor_cleanup.go:50-130): it looks for a runtime
\* (line 55) before it looks at what is left (line 67).
ReleaseFinalizer ==
    /\ Live /\ fin /\ (wf = "done" \/ del)
    /\ \/ abandon                              \* actor_cleanup.go:51, 135
       \/ rt /\ ~left
       \/ RELEASE_EMPTY /\ ~left
    /\ fin' = FALSE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, left, del, abandon, gone, started>>

UserDeletes ==
    /\ USER_DELETES /\ wf = "done" /\ ~del
    /\ del' = TRUE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, left, fin, abandon, gone, started>>

\* The ActorCleanupBlocked event names the annotation (actor_cleanup.go:224).
UserAbandons ==
    /\ USER_ABANDONS /\ Live /\ wf = "done" /\ fin /\ ~rt /\ ~abandon
    /\ abandon' = TRUE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, left, fin, del, gone, started>>

\* The API server removes a deleted object once it has no finalizer.
Collected ==
    /\ del /\ ~fin /\ ~gone
    /\ gone' = TRUE
    /\ UNCHANGED <<ver, up, cfg, rt, edits, pod, wf, left, fin, del, abandon, started>>

Controller == PodStep \/ EndActorStep \/ DeleteActor \/ EndWorkflow \/ OldEndsWorkflow \/ ReleaseFinalizer
Next == Edit \/ Restart \/ Crash \/ Rollback \/ Submit \/ UserDeletes \/ UserAbandons \/ Collected \/ Controller

Spec ==
    /\ Init /\ [][Next]_vars
    /\ WF_vars(Restart) /\ WF_vars(PodStep) /\ WF_vars(EndActorStep) /\ WF_vars(DeleteActor)
    /\ WF_vars(EndWorkflow) /\ WF_vars(OldEndsWorkflow) /\ WF_vars(ReleaseFinalizer)
    /\ WF_vars(UserDeletes) /\ WF_vars(UserAbandons) /\ WF_vars(Collected)

-----------------------------------------------------------------------------
\* No configuration of actors leaves the controller unable to run.
ControllerCanRun == Parses(ver, cfg)

\* A workflow without actor steps always completes.
PodCompletes == <>(pod = "done")

\* A workflow with an actor step completes, whatever happens to actors.
ActorWorkflowCompletes == (wf = "actorStep") ~> (wf = "done")

\* Once actors are off for good, a finished workflow with no actor left to
\* delete does not keep the finalizer.
EmptyWorkflowReleased == (wf = "done" /\ ~left) ~> ~fin

\* A finished workflow the user deletes goes away.
DeletedGoes == del ~> gone
=============================================================================
