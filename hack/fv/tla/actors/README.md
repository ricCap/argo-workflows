# TLA+ models: actor templates and the workflows that don't use them

| Model | Code | Question |
|---|---|---|
| `ActorPool.tla` | the re-cut stack: commits 1-4 at 74260ee28 | Can Agent Substrate, or a configuration reload, make a workflow without actor steps wait? |
| `ActorLifecycle.tla` | 74260ee28, with the configuration wiring of commit 5 at 17e95a13c | Can actors be turned on, misconfigured and turned off without breaking other workflows or leaving some behind? |
| `ActorIsolation.tla` | `cuts-absorb` at 5cf6a090a, replaced since | The design before the actor pool, which this model showed to be wrong. See [the last part](#the-design-before-the-pool). |

The models prove their properties for a few workflows and workers, not for the Go code. `gotests/` ties them to it: each counterexample has a test on the real controller, and `TestFVDifferential` compares upstream and the stack directly.

## Guarantees checked on the re-cut stack (2026-12-22)

The stack is upstream `main` at 5f6c9e08a, two commits that carry upstream fixes (6276b9162, cd900aba7), commits 1-4 (to 74260ee28), and commit 5, the configuration wiring, read at 17e95a13c, which is being rebased. Commit 5 was checked on its own tree (17e95a13c), as its diff does not apply to 74260ee28 cleanly: commits 1-4 already hold two of its hunks.

| # | Guarantee | Result |
|---|---|---|
| P1 | With actors off, nothing changes | Holds for the operation of a workflow. The three carried upstream fixes change behaviour for everyone (below). |
| P2 | Actors on and broken: running workflows without actors are not affected | Holds while the runtime is unavailable, hangs, panics or is replaced. No longer holds for a setting that parses but can't be used: since the re-cut, it stops the controller, as a setting that does not parse already did (finding 1). This is by design and documented, so P2's wording should drop "or with a setting that parses but can't be used". |
| P3 | Actors can be turned off again | Holds: running actor steps end with an error, workflows complete, and a finished workflow with no actor left loses its finalizer. One with an actor left keeps it until someone removes the finalizer by hand, by design. A rollback to a version without actors takes two steps first (finding 4). |
| P4 | Safe to release before the whole feature is merged | As P1 for commits 1-4. Not checked for each commit on its own: run `TestFVDifferential` on each PR. |

At 5d47dc4f7 (2026-12-17) P2 held with a setting that can't be used, as the controller kept its last good runtime: `OnOffInvalid` keeps that check.

## 4a9e2a2c7: the behaviour fixes (2026-12-22)

4a9e2a2c7 is commits 1-4 rebased onto upstream 36ddb8a92 (eec96a4d9), with the real lastRetry fix carried, plus behaviour fixes (`git diff eec96a4d9 4a9e2a2c7`). What they change for the models:

| Change | Effect |
|---|---|
| A returned call queues its workflow after 1s, or after `DEFAULT_REQUEUE_TIME` if it failed (`AddAfter`, `enqueueActorCallReturned`) | None: `RATE_LIMITED` already models a requeue later, of any length. The queue holds a key once, so calls that return together share one reconcile (`Queue` is a set). |
| A reconcile skipped as outdated is tried again after 1s when the last write has actors (`retryOutdatedActors`, `outdated_retry.go`) | None on `NoLostWakeup`: the rate-limited retry stays, and this adds a sooner one |
| The claim: an actor can't be started from a stale workflow, as its record must be in the copy read | Holds: `TestFVActorsStaleCopy` never sees an actor started under a second name. But a stale copy can make the stored workflow forget an actor already started: finding 6. |

Run again at 4a9e2a2c7: `TestFVDifferential`, the FV Go tests, `-race` and `TestFVActorsStaleCopy`. TLC needs no new run, as the models did not change for it. The mutants, the unit suites and `fv_actors_config_test` hold for 74260ee28 and 17e95a13c only.

## What the re-cut changed in the models

| Change in the code | In the models |
|---|---|
| A setting that parses but can't be used stops the controller (`configureActors`, 17e95a13c `actor_config.go:69-75`; `config.go:85`) | `INVALID_STOPS = TRUE`: `Invalid` and `InvalidPod` now fail, by design |
| The breaker is cut | `BREAKER = FALSE` |
| A returned call queues its workflow rate-limited (`actor.go:270`) | `RATE_LIMITED = TRUE`: a timer, not the queue at once |
| Two lanes, 16 goroutines for start, suspend and checkpoint, 8 for the rest | Each lane is the pool as modelled; neither is used by a workflow without actor steps |
| `Stop` is final, and a new pool stops the one it replaces (`startPool`, `actor.go:188`) | `Reload` already gave each pool its own generation |
| Losing leadership stops the pool without queueing the workflows whose calls it dropped (`stopPool`, `actor.go:203`) | Not modelled: it cancels the process's context (`cmd/workflow-controller/main.go:98`, `187`), so the process ends, and the next leader lists every workflow |
| The `actors-abandon` annotation is cut: the way out is to remove the finalizer by hand | `UserRemovesFinalizer`, and `NoActorForgotten` allows an actor whose finalizer someone removed |
| Keyless records are dropped once their step ends, `status.actors` holds at most 100 keys, `Released` is final | `DeleteActor`: a keyless record is dropped only once its actor is deleted (`actor.go:1339-1349`), so `NoActorForgotten` still holds |
| The atespace is the namespace | Nothing modelled it |
| A result is matched by the recorded UID, or by the actor-name annotation | Not modelled: the executor and argo-agent are outside these models |

## Results

TLC, one worker, 2026-12-22.

| Config | Expected and found | States generated | Go test |
|---|---|---|---|
| `GoPool`, `GoPoolOneWorker` | pass | 13,186,489, 10,649,088 | `TestActorCallsDoNotHoldWorkflowWorkers` (on the stack) |
| `PoolPanic` | pass | 11,561,992 | `TestFVActorsPanicInStart`, `TestFVActorsPanicInDelete` |
| `PoolPanicFatal` | fail `ControllerUp`: the code at b63f4e976 | 395 | `TestFVActorsPanicInStart` fails without the fix |
| `PoolInlineCalls` | fail `PodNeverWaits`: wrong on purpose | 12,094 | |
| `PoolStopDropsCalls` | fail `NoLostWakeup`: wrong on purpose | 348 | `TestActorPoolReplacedRuntimeQueuesWaitingWorkflow` (on the stack) fails with the same mistake in the Go code |
| `OnOff` | pass | 2,447 | `TestFVActorsOffWhileRunning` |
| `OnOffInvalid` | pass: the code at 5d47dc4f7, which kept the last good runtime | 4,644 | |
| `Invalid`, `InvalidPod` | fail `ControllerCanRun`, `PodCompletes`, by design since the re-cut | 3, 1,297 | `TestFVActorsConfigInvalidStopsController` |
| `OffNothingLeft` | pass | 2,447 | `TestFVActorsOffNothingLeft`, `TestFVActorsNeverForgotten` |
| `OffNothingLeftKept` | fail `EmptyWorkflowReleased`: the code at b63f4e976 | 1,466 | `TestFVActorsOffNothingLeft` fails without the fix |
| `ReleaseAlways` | fail `NoActorForgotten`: wrong on purpose | 279 | `TestFVActorsNeverForgotten` fails with the same mistake in the Go code |
| `OffDelete` | fail `DeletedGoes`, by design: removing the finalizer by hand is the way out | 1,529 | `TestFVActorsOffWhileRunning` |
| `Typo`, `TypoPod` | fail `ControllerCanRun`, `PodCompletes`, by design | 3, 1,801 | `TestFVActorsConfigTypoStopsController` |
| `TypoIsolated` | pass, with `actors` parsed on its own and an error in it turning actors off, which was not adopted | 6,801 | |
| `RollbackConfig` | fail `ControllerCanRun` | 8 | `TestFVRollbackWithActorsKey` fails on upstream |
| `RollbackFinalizer` | fail `DeletedGoes` | 2,934 | `TestFVRollbackFinalizer` fails on upstream |
| (none) | `NoActorForgotten` under a stale copy: the models assume a write never drops a record | | `TestFVActorsStaleCopy` fails at 4a9e2a2c7 (finding 6) |

`GoPool` takes about 1 minute. Every Go test passes on the stack, `fv_actors_config_test` on 17e95a13c. The two of `fv_rollback_test` fail on upstream, as they show what the older version does.

Mutants, each caught by the test named: `finishWithoutActorsLeft` releasing whatever is left (`TestFVActorsNeverForgotten`), no `recover` in `Pool.make` (`TestFVActorsPanicInStart` panics), `configureActors` accepting an unusable setting (`TestFVActorsConfigInvalidStopsController`), and `SetActorRuntime` not queueing the dropped calls' workflows (`TestActorPoolReplacedRuntimeQueuesWaitingWorkflow`).

### Findings

1. **A setting under `actors` that does not parse, or that parses but can't be used, stops the controller**, on a reload and at every start after it, so no workflow is reconciled until it is fixed. A wrong key or type: `yaml.UnmarshalStrict` reads the whole ConfigMap (`config/controller.go:55`), as for any other key since [argoproj/argo-workflows#8295](https://github.com/argoproj/argo-workflows/pull/8295). A setting that can't be used: since the re-cut, `configureActors` returns an error and `updateConfig` is fatal, as for `hotWorkers`. `config/config.go` documents both. `TypoIsolated` shows the alternative: treat either as actors off.
2. **Fixed at 5d47dc4f7, still fixed: with actors off, a finished workflow kept the finalizer though no actor was left.** `finishWithoutActorsLeft` (`actor_cleanup.go:152`) looks at what is left before anything looks for a runtime. It can't forget an actor, as an actor is put on record before it is started (`actor.go:681`).
3. **Fixed at 5d47dc4f7, still fixed: a panic in the actor runtime driver ended the controller.** The pool recovers it (`actorcalls/pool.go`, `make`) as the call's error.
4. **Rolling back to a version without actors.** The old version refuses the ConfigMap while `actors` is set, and never reconciles a finished workflow that only has the actors finalizer. So before a rollback: let or make every workflow lose the finalizer, then remove `actors`.
5. **A workflow waiting for Agent Substrate keeps its place in `parallelism`**, so new workflows may wait for one (`TestFVActorsHangHoldsParallelism`). Running ones don't. A pod that can't be scheduled does the same today.

6. **A stale copy of a workflow makes it forget an actor that is running (found at 4a9e2a2c7, 74260ee28 has the same code).** `TestFVActorsStaleCopy` reads the workflow before its actor step's actor is started, lets the workflow go on until the actor runs, then operates the stale copy. The stale operation finds no record, so `actorFor` (`actor.go:851-856`) adds a keyless one with a new name. Its update conflicts, and `reapplyUpdate` (`operator.go:995`, `1118`, `1159`) merges its change onto the stored workflow with a JSON merge patch. A merge patch replaces an array whole, so `status.actors` (`workflow_types.go:2371`) now holds only the new record. The running actor is on no record: the step goes on, the new record is dropped as its step ends, and the workflow loses the finalizer once it ends. The actor stays in Agent Substrate, which is what `NoActorForgotten` rules out. It fails for a copy read before the actor started and operated after (k=3 i=0; i=1 and i=2 for k=4 to 8, of 36 cases). `isOutdated` skips such a copy when this process wrote a later version (every "queued" case passes), so it takes a copy it doesn't know is stale: a new leader, or a restarted controller, whose informer lists a copy older than the last write (`controller.go:2009`, "always process if not seen before"), or resource versions it can't compare. That is rare, but costs a leaked actor for a beta user. The fix could refuse a merge that changes `status.actors` (as `reapplyUpdate` refuses one that changes a completed node), or key `status.actors` by name so that a merge patch merges it.

Not about actors: under `-race`, `applyConfig` (`controller.go`, `wfc.Config = *c`) races the informers' `tweakWatchRequestListOptions`, which reads `wfc.Config.InstanceID`. The code is the same on upstream 5f6c9e08a.

### P1: what changes with actors off

`TestFVDifferential` runs every workflow of `examples/` through the controller's operation, with a pretend kubelet, executor, agent and user, in three scenarios, and compares the workflow, pods, task sets, PVCs, ConfigMaps, Services and events after each operation: 672 runs. It finds no difference between upstream (5f6c9e08a) and commits 1-4 with no `actors` key, and with a runtime that never answers. One run differs at times, because upstream itself orders a pod's volumes at random. A setting that can't be used has no scenario any more, as it stops the controller. `TestFVPredicatesWithoutActors` compares the rewritten predicates over all their inputs.

`examples/` does not reach these changes, which apply to every user. The stack carries them until they merge upstream:

| Change | Where |
|---|---|
| A workflow hook held back by parallelism waits, and no longer puts the entry node in Error ([argoproj/argo-workflows#17512](https://github.com/argoproj/argo-workflows/pull/17512)) | `hooks.go`, 6276b9162 |
| The controller's Role also lets it patch `workflowtasksets/status` ([argoproj/argo-workflows#18069](https://github.com/argoproj/argo-workflows/pull/18069)) | `manifests/`, 6276b9162 |
| An attempt re-entered before it has finished reads `retries.lastRetry.*` from the attempt before it, not from itself | cd900aba7 |

The unit suites of upstream 5f6c9e08a and 74260ee28 fail the same tests, in five packages that need a database (the container has no Docker to start one), except two in `workflow/controller`: `TestRegressionR4_C30_EmptyGroupRetry` and `TestRegressionR4_C54_ChainedOmittedReverseOrderRetry`. Both pass when run alone, and the same file's `TestRegressionR4_C1_RetryWorkflowWithOmittedRetryTask` fails at times on upstream, so they look flaky under load, not broken. The suites were not run at 4a9e2a2c7.

At 4a9e2a2c7, `TestFVDifferential` finds no difference at all between upstream 36ddb8a92 and the stack, with actors off and with a runtime that never answers (672 runs each; the webhdfs run happened to match too). The FV Go tests pass, and `actorcalls` and the controller's actor tests pass with `-race`.

### Run the Go tests

Copy `gotests/<name>.go.txt` to `workflow/controller/<name>.go`: `fv_actors_test`, `fv_actors_stale_test` (fails, finding 6), `fv_predicates_test`, `fv_differential_test` and `fv_differential_mode_test` on the stack, `fv_actors_config_test` on a tree with commit 5, and `fv_differential_test` and `fv_rollback_test` on upstream. Run `TestFVDifferential` on both with `FV_EXAMPLES=<upstream>/examples` and `FV_OUT=<a folder for each>`, and compare the folders with `diff -r`. `FV_ACTORS=hang` turns actors on.

### Not checked

- A real cluster, Agent Substrate or CRD upgrade, and the server, CLI and UI, other than by the unit tests.
- Commit 5 after its rebase, and each commit of the stack on its own.
- Matching a result by UID or actor-name annotation, the 100-key cap, and the executor and argo-agent, other than by the stack's unit tests.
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
