# TLA+ models: actor templates and the workflows that don't use them

| Model | Question |
|---|---|
| `ActorPool.tla` | Can Agent Substrate, or a configuration reload, make a workflow without actor steps wait? |
| `ActorPoll.tla` | Can a workflow with a running actor be forgotten, as a poll that finds the actor well queues nothing? |
| `ActorLifecycle.tla` | Can actors be turned on, misconfigured and turned off without breaking other workflows or leaving some behind? |
| `ActorIsolation.tla` | The design before the actor pool (`cuts-absorb` at 5cf6a090a, replaced since), which this model showed to be wrong. See [the last part](#the-design-before-the-pool). |

The first three follow `feat/agent-substrate-actor-templates` at 292a024e6, whose upstream parent is `main` at 36ddb8a92. `file:line` references are to that commit.

The models prove their properties for a few workflows and workers, not for the Go code. `gotests/` ties them to it: the counterexamples that concern the Go code have a test on the real controller, and `TestFVDifferential` compares upstream and the branch directly.

## Guarantees (2026-12-22)

| # | Guarantee | Result |
|---|---|---|
| P1 | With actors off, nothing changes | Holds for the operation of a workflow. The three carried upstream fixes change behaviour for everyone (below). |
| P2 | Actors on and broken: running workflows without actors are not affected | Holds while the runtime is unavailable, hangs, panics or is replaced. Out of scope: a setting under `actors` that does not parse, or parses but can't be used, which stops the controller by design (finding 1). |
| P3 | Actors can be turned off again | Holds: running actor steps end with an error, workflows complete, and a finished workflow with no actor left loses its finalizer. One with an actor left keeps it until someone removes the finalizer by hand, by design. A rollback to a version without actors takes two steps first (finding 4). |
| P4 | Safe to release before the whole feature is merged | Checked for the whole branch only, as P1. Not checked for each commit on its own: run `TestFVDifferential` on each PR. |

## How the code is modelled

| Code | In the models |
|---|---|
| A setting that parses but can't be used stops the controller (`configureActors`, `actor_config.go:70-78`; `config.go:85`) | `INVALID_STOPS = TRUE`: `Invalid` and `InvalidPod` fail, by design |
| There is no circuit breaker any more | `BREAKER = FALSE` |
| A returned call queues its workflow later: after 1s, or after `DEFAULT_REQUEUE_TIME` if the call is made again (`enqueueActorCallReturned`, `actor.go:306`) | `RATE_LIMITED = TRUE`: a timer of any length, not the queue at once |
| A poll that finds the actor well queues nothing, unless another call waited for it (`actorcalls/pool.go:296`) | `ActorPoll.tla` |
| Two lanes, 16 goroutines for start, suspend and checkpoint, 8 for the rest | Each lane is the pool as modelled; neither is used by a workflow without actor steps |
| `Stop` is final, and a new pool stops the one it replaces (`SetActorRuntime`, `actor.go:146`) | `Reload` gives each pool its own generation |
| Losing leadership stops the pool without queueing the workflows whose calls it dropped (`stopPool`, `actor.go:214`) | Not modelled: it cancels the process's context (`cmd/workflow-controller/main.go:187`), so the process ends, and the next leader lists every workflow |
| The way out of a blocked cleanup is to remove the finalizer by hand | `UserRemovesFinalizer`, and `NoActorForgotten` allows an actor whose finalizer someone removed |
| A keyless record is dropped only once its actor is deleted (`deleteActor`, `actor.go:1438-1448`) | `DeleteActor` |
| An outdated copy of a workflow (`actorsCopyOutdated`, `mergeLosesActors`, `retryOutdatedActors`) | Not modelled: the models assume that an operation reads the latest version. `TestFVActorsStaleCopy` checks it on the controller (finding 6). |
| A result is matched by the recorded UID, or by the actor-name annotation | Not modelled: the executor and argo-agent are outside these models |

## Results

TLC, one worker, 2026-12-22. Every config gives the result it expects.

| Config | Expected and found | States generated | Go test |
|---|---|---|---|
| `Poll` | pass | 2,195 | `TestActorPollRequeue`, `TestActorPoolStatusQueues` (on the branch) |
| `PollNoTimer` | fail `NoLostWakeup`: wrong on purpose | 20 | `TestActorPollRequeue` fails with the same mistake in the Go code |
| `PollNoWaited` | fail `NoLostWakeup`: wrong on purpose | 547 | `TestActorPoolStatusQueues` fails with the same mistake in the Go code |
| `GoPool`, `GoPoolOneWorker` | pass | 13,186,489, 10,649,088 | `TestActorCallsDoNotHoldWorkflowWorkers` (on the branch) |
| `PoolPanic` | pass | 11,561,992 | `TestFVActorsPanicInStart`, `TestFVActorsPanicInDelete` |
| `PoolPanicFatal` | fail `ControllerUp`: the code at b63f4e976 | 395 | `TestFVActorsPanicInStart` fails without the fix |
| `PoolInlineCalls` | fail `PodNeverWaits`: wrong on purpose | 12,094 | |
| `PoolStopDropsCalls` | fail `NoLostWakeup`: wrong on purpose | 348 | `TestActorPoolReplacedRuntimeQueuesWaitingWorkflow` (on the branch) fails with the same mistake in the Go code |
| `OnOff` | pass | 2,447 | `TestFVActorsOffWhileRunning` |
| `OnOffInvalid` | pass: the code at 5d47dc4f7, which kept the last good runtime | 4,644 | |
| `Invalid`, `InvalidPod` | fail `ControllerCanRun`, `PodCompletes`, by design | 3, 1,297 | `TestFVActorsConfigInvalidStopsController` |
| `OffNothingLeft` | pass | 2,447 | `TestFVActorsOffNothingLeft`, `TestFVActorsNeverForgotten` |
| `OffNothingLeftKept` | fail `EmptyWorkflowReleased`: the code at b63f4e976 | 1,466 | `TestFVActorsOffNothingLeft` fails without the fix |
| `ReleaseAlways` | fail `NoActorForgotten`: wrong on purpose | 279 | `TestFVActorsNeverForgotten` fails with the same mistake in the Go code |
| `OffDelete` | fail `DeletedGoes`, by design: removing the finalizer by hand is the way out | 1,529 | `TestFVActorsOffWhileRunning` |
| `Typo`, `TypoPod` | fail `ControllerCanRun`, `PodCompletes`, by design | 3, 1,801 | `TestFVActorsConfigTypoStopsController` |
| `TypoIsolated` | pass, with `actors` parsed on its own and an error in it turning actors off, which was not adopted | 6,801 | |
| `RollbackConfig` | fail `ControllerCanRun` | 8 | `TestFVRollbackWithActorsKey` fails on upstream |
| `RollbackFinalizer` | fail `DeletedGoes` | 2,934 | `TestFVRollbackFinalizer` fails on upstream |

`GoPool` takes about 1 minute. Every Go test passes on the branch. The two of `fv_rollback_test` fail on upstream, as they show what the older version does.

The Go tests can fail: each of these mistakes, made on purpose in the Go code, is caught by the test named.

| Mistake | Caught by |
|---|---|
| `finishWithoutActorsLeft` releases the finalizer whatever is left | `TestFVActorsNeverForgotten` |
| No `recover` in `Pool.make` | `TestFVActorsPanicInStart` |
| `configureActors` accepts a setting that can't be used | `TestFVActorsConfigInvalidStopsController` |
| `SetActorRuntime` does not queue the workflows of the dropped calls | `TestActorPoolReplacedRuntimeQueuesWaitingWorkflow` |
| `reapplyUpdate` merges without `mergeLosesActors` | `TestFVActorsStaleCopy` |
| `actorsCopyOutdated` lets every copy through | `TestFVActorsStaleCopy` |
| `pollActors` does not queue the next poll | `TestActorPollRequeue` |
| The pool forgets that another call waited for a poll | `TestActorPoolStatusQueues` |

### Findings

1. **A setting under `actors` that does not parse, or that parses but can't be used, stops the controller**, on a reload and at every start after it, so no workflow is reconciled until it is fixed. A wrong key or type: `yaml.UnmarshalStrict` reads the whole ConfigMap (`config/controller.go:55`), as for any other key since [argoproj/argo-workflows#8295](https://github.com/argoproj/argo-workflows/pull/8295). A setting that can't be used: `configureActors` returns an error and `updateConfig` is fatal, as for `hotWorkers`. `config/config.go` documents both. `TypoIsolated` shows the alternative: treat either as actors off.
2. **Fixed at 5d47dc4f7, still fixed: with actors off, a finished workflow kept the finalizer though no actor was left.** `finishWithoutActorsLeft` (`actor_cleanup.go:152`) looks at what is left before anything looks for a runtime. It can't forget an actor, as an actor is put on record before it is started (`actor.go:737`).
3. **Fixed at 5d47dc4f7, still fixed: a panic in the actor runtime driver ended the controller.** The pool recovers it (`actorcalls/pool.go`, `make`) as the call's error.
4. **Rolling back to a version without actors.** The old version refuses the ConfigMap while `actors` is set, and never reconciles a finished workflow that only has the actors finalizer. So before a rollback: let or make every workflow lose the finalizer, then remove `actors`.
5. **A workflow waiting for Agent Substrate keeps its place in `parallelism`**, so new workflows may wait for one (`TestFVActorsHangHoldsParallelism`). Running ones don't. A pod that can't be scheduled does the same today.
6. **Fixed: an outdated copy of a workflow made it forget an actor that is running.** Found at 4a9e2a2c7, an earlier version of the branch, by `TestFVActorsStaleCopy`. An operation on a copy read before the actor started added a new record; its update conflicted, and `reapplyUpdate` merged it with a JSON merge patch, which replaces `status.actors` whole. The running actor was then on no record, and never deleted. It took a controller that doesn't know the copy is outdated, such as a new leader. Two checks now prevent it, and the test needs both: `mergeLosesActors` (`actor.go:506`) refuses the merge, and `actorsCopyOutdated` (`controller.go:1137`) reads the latest version from the API server before the first operation on a workflow with the actors finalizer. The test covers 36 pairs of a copy and a later state, each from the queue and as a new leader.

Not about actors: under `-race`, `applyConfig` (`controller.go:926`, `wfc.Config = *c`) can race the informers' `tweakWatchRequestListOptions`, which reads `wfc.Config.InstanceID`. The code is the same on upstream.

### P1: what changes with actors off

`TestFVDifferential` runs every workflow of `examples/` through the controller's operation, with a pretend kubelet, executor, agent and user, in three scenarios, and compares the workflow, pods, task sets, PVCs, ConfigMaps, Services and events after each operation: 672 runs. It finds no difference between upstream 36ddb8a92 and the branch with no `actors` key. With a runtime that never answers it finds none either (run at ad34aad6b, whose controller code is the same). Upstream orders the volumes of one example's pod (webhdfs) at random, so that example can differ between two runs of the same code. `TestFVPredicatesWithoutActors` compares the rewritten predicates over all their inputs.

`examples/` does not reach these changes, which apply to every user. The branch carries them until they merge upstream:

| Change | Commit |
|---|---|
| A workflow hook held back by parallelism waits, and no longer puts the entry node in Error ([argoproj/argo-workflows#17512](https://github.com/argoproj/argo-workflows/pull/17512)) | 509db6e3a |
| The controller's Role also lets it patch `workflowtasksets/status` ([argoproj/argo-workflows#18069](https://github.com/argoproj/argo-workflows/pull/18069)) | 509db6e3a |
| An attempt re-entered before it has finished reads `retries.lastRetry.*` from the attempt before it, not from itself | 6defecbaf |

The unit suites were run on upstream 36ddb8a92 and on the branch at ad34aad6b, which differs from 292a024e6 only in API comments, a doc line and the UI's timeline. Both fail the same tests in five packages that need a database, as the container has no Docker to start one. Upstream also failed `TestRegressionR4_C97_StepsItemExitHookAfterRetry` and `TestWorker_Deadline`, which passed on the branch. With `-race`, `actorcalls` and the controller's actor and FV tests pass (ad34aad6b).

### Run the Go tests

Copy `gotests/<name>.go.txt` to `workflow/controller/<name>.go`: every one but `fv_rollback_test` on the branch, and `fv_differential_test` and `fv_rollback_test` on upstream. Run `TestFVDifferential` on both with `FV_EXAMPLES=<upstream>/examples` and `FV_OUT=<a folder for each>`, and compare the folders with `diff -r`. `FV_ACTORS=hang` turns actors on.

### Not checked

- A real cluster, Agent Substrate or CRD upgrade, and the server, CLI and UI, other than by the unit tests.
- Each commit of the branch on its own.
- Matching a result by UID or actor-name annotation, the cap on `status.actors`, and the executor and argo-agent, other than by the branch's unit tests.
- The order of the workqueue, the Kubernetes client's rate limit, and the size of a workflow's status.
- Semaphores and mutexes that workflows with and without actor steps share.

# The design before the pool

`ActorIsolation.tla` models the workflow controller's shared workqueue and workflow workers when actor templates are on. The Go code is the actor templates branch, [`pipekit/argo-workflows@cuts-absorb`](https://github.com/pipekit/argo-workflows/tree/cuts-absorb) at 5cf6a090a, not `main`: the `file:line` references in the spec are to that commit.

- `wfQueue` (client-go workqueue): a key is queued at most once, and a key that a worker processes is not given to another worker until `Done` (`controller.go:1086-1090`).
- `--workflow-workers` workers (`controller.go:576`, default 32), shared by every workflow.
- A reconcile of a workflow without actor steps makes no Agent Substrate call, so it is one step with no time.
- A reconcile of a workflow with actor steps calls Agent Substrate synchronously from `operate()` (`operator.go:432`, `583-584`) through `budgetedRuntime` (`actor.go:155-166`, `235-271`): at most `actorCallBudget` calls, no call once the calls have taken `callTimeout` in all, none after a transient error, and none while the shared `actorBreaker` is open (`actor_breaker.go:70-103`).
- A call ends after `callTimeout` (10s) at the latest, a synchronous `Suspend` or a `CreateTag` after `snapshotCallTimeout` (10m) (`substrate/client.go:25`, `105-116`). A timeout is `DeadlineExceeded`, which opens the breaker (`substrate/errors.go:15`).
- Time passes only when no worker can take a step (maximal progress). So a workflow without actor steps waits in the queue only while every worker waits for Agent Substrate.

`DESIGN = "pool"` is a proposed fix: a separate pool of actor workers makes the Agent Substrate calls; a reconcile only queues a request and never waits. `"poolNoDedup"` is the same pool without the check that the workflow has no request out yet.

## Properties

| Property | Kind | Meaning |
|---|---|---|
| `PodWaitBounded` | invariant | A workflow without actor steps waits in the queue at most `POD_MAX_WAIT` ticks. With `POD_MAX_WAIT = 0`: it never waits for Agent Substrate. |
| `NoDuplicateCall` | invariant | No actor workflow has two requests out at once. |

## Configurations and results

Run one config: `make fv-tlc SPEC=hack/fv/tla/actors/ActorIsolation.tla CFG=hack/fv/tla/actors/<Config>.cfg`.

TLC 2026-12-14, one worker, `nice -n 19`. One tick is a unit of time: `CALL_TIMEOUT = 2`, `SNAPSHOT_TIMEOUT = 3`, `BREAKER_WINDOW = 6` (3 call timeouts, as `actorBreakerWindows`), `BUDGET = 2`.

| Config | Constants that differ | Result | States (generated) |
|---|---|---|---|
| `NoActors` | no actor workflows | no error | 154 |
| `Inline` | 2 workers, 2 actor workflows (Go) | `PodWaitBounded` violated (9 states) | 14,203 |
| `InlineSpareWorker` | 2 workers, 1 actor workflow (Go) | no error | 134,388 |
| `PoolNoDedup` | 1 actor worker, no in-flight check | `NoDuplicateCall` violated | 3,104 |
| `Pool` | 1 actor worker, one request out per workflow | no error | 547,170 |

## Trace of `Inline`

| Step | Model action | Go code |
|---|---|---|
| 1 | `Init` | the controller starts 2 workflow workers (`controller.go:576`) |
| 2-4 | `Enqueue(a1)`, `Enqueue(a2)`, `Enqueue(p)` | informer events add the keys to `wfQueue` |
| 5 | `Get(w1)`: `a1` | `processNextItem` (`controller.go:1086`), `operate` (`controller.go:1190`) |
| 6 | `Call(w1)`: answered after 1 tick | `budgetedCall` (`actor.go:235`), for example `Suspend` (`actor.go:1163`) |
| 7 | `Get(w2)`: `a2` | `processNextItem` (`controller.go:1086`) |
| 8 | `Call(w2)`: answered after 1 tick | `budgetedCall` (`actor.go:235`) |
| 9 | `Tick`: `p` is still queued, and has waited 1 tick | no worker is free: both wait in `budgetedCall` |

Both calls succeed, so the breaker never opens: it opens only when Agent Substrate is unavailable or does not answer in time, not when it is slow. The time budget does not stop a call that has started. So one reconcile holds its worker for up to `callTimeout` of calls, plus one more call, which is up to `snapshotCallTimeout` (10m) for a synchronous `Suspend`. With `--workflow-workers=32`, 32 workflows with actor steps that suspend actors at the same time hold every worker, and no other workflow is reconciled until their calls return.

`InlineSpareWorker` shows the converse: with more workers than workflows with actor steps, a worker is always free. `Pool` shows that the pool gives the isolation, and `PoolNoDedup` that the pool needs an in-flight check, so that a reconcile while a request is out does not send the same call again.

## Not modelled

- The queue order: the model's workers take any queued key, while `wfQueue` is FIFO. `PodWaitBounded` with `POD_MAX_WAIT = 0` does not depend on the order, but a bound larger than 0 would.
- The breaker window doubling, and a probe that times out in `allow` (`actor_breaker.go:76`).
- Rate limiting of `AddRateLimited`, the Kubernetes client's QPS, argo-agent, the WorkflowTaskSet, and the size of `status.actors`: other resources that workflows with actor steps share with the rest.
- The actor workers' calls in `Pool`: they do not go through the budget or the breaker.

## Go test

Not written yet. A test in `workflow/controller` on the actor templates branch can run the controller with 2 workflow workers, a wrapper of the fake runtime (`workflow/actors/fake`) whose `Suspend` blocks until the test releases it, 2 workflows with actor steps that end, and 1 pod workflow, and check that the pod workflow is not reconciled until a `Suspend` returns.
