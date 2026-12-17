# TLA+ models: actor templates and the workflows that don't use them

| Model | Code | Question |
|---|---|---|
| `ActorPool.tla` | `cuts-absorb-v2` at 5d47dc4f7 | Can Agent Substrate, or a configuration reload, make a workflow without actor steps wait? |
| `ActorLifecycle.tla` | `cuts-absorb-v2` at 5d47dc4f7 | Can actors be turned on, misconfigured and turned off without breaking other workflows or leaving some behind? |
| `ActorIsolation.tla` | `cuts-absorb` at 5cf6a090a, replaced since | The design before the actor pool, which this model showed to be wrong. See [the last part](#the-design-before-the-pool). |

The models prove their properties for a few workflows and workers, not for the Go code. `gotests/` ties them to it: each counterexample has a test on the real controller, and `TestFVDifferential` compares the base and the branch directly.

## Guarantees checked at 5d47dc4f7 (2026-12-17)

| # | Guarantee | Result |
|---|---|---|
| P1 | With actors off, nothing changes | Holds for the operation of a workflow. Two fixes unrelated to actors change behaviour, and so does one RBAC rule (below). |
| P2 | Actors on and broken, or with a setting that parses but can't be used: running workflows without actors are not affected | Holds. Out of scope: a setting that does not parse (a wrong key or type under `actors`), which stops the controller, as for any other key (finding 1). P2 first said "or misconfigured", which that case broke, and was reworded after the first check. |
| P3 | Actors can be turned off again | Holds: running actor steps end with an error, workflows complete, and a finished workflow with no actor left loses its finalizer. One with an actor left keeps it until it is annotated, by design. A rollback to a version without actors takes two steps first (finding 4). |
| P4 | Safe to release before the whole feature is merged | As P1 for the whole branch. Not checked for a part of it: run `TestFVDifferential` on each PR. |

The first check, at b63f4e976, found findings 2 and 3, which the branch has fixed since.

## Results

TLC, one worker, 2026-12-17.

| Config | Expected and found | States generated | Go test |
|---|---|---|---|
| `GoPool`, `GoPoolOneWorker` | pass | 7,625,035, 6,030,691 | `TestActorCallsDoNotHoldWorkflowWorkers` (on the branch) |
| `PoolPanic` | pass | 5,038,422 | `TestFVActorsPanicInStart`, `TestFVActorsPanicInDelete` |
| `PoolPanicFatal` | fail `ControllerUp`: the code at b63f4e976 | 395 | `TestFVActorsPanicInStart` fails without the fix |
| `PoolInlineCalls`, `PoolStopDropsCalls` | fail: wrong on purpose | 11,028, 348 | |
| `OnOffInvalid` | pass | 4,842 | `TestFVActorsOffWhileRunning` |
| `OffNothingLeft` | pass | 4,842 | `TestFVActorsOffNothingLeft`, `TestFVActorsNeverForgotten` |
| `OffNothingLeftKept` | fail `EmptyWorkflowReleased`: the code at b63f4e976 | 1,809 | `TestFVActorsOffNothingLeft` fails without the fix |
| `ReleaseAlways` | fail `NoActorForgotten`: wrong on purpose | 560 | `TestFVActorsNeverForgotten` fails with the same mistake in the Go code |
| `OffDelete` | fail `DeletedGoes`, by design: the annotation is the way out | 2,991 | `TestFVActorsOffWhileRunning` |
| `Typo`, `TypoPod` | fail `ControllerCanRun`, `PodCompletes`, by design: out of the scope of P2 | 4, 2,415 | `TestFVActorsConfigTypoStopsController` |
| `TypoIsolated` | pass, with `actors` parsed on its own, which was not adopted | 8,011 | |
| `RollbackConfig` | fail `ControllerCanRun` | 8 | `TestFVRollbackWithActorsKey` fails on the base |
| `RollbackFinalizer` | fail `DeletedGoes` | 5,166 | `TestFVRollbackFinalizer` fails on the base |

Every Go test passes on the branch. The two of `fv_rollback_test` fail on the base, as they show what the older version does.

### Findings

1. **A wrong key or type under `actors` exits the controller**, on a reload and at every start after it, so no workflow is reconciled. `yaml.UnmarshalStrict` reads the whole ConfigMap (`config/controller.go:55`), and a parse error is fatal (`workflow/controller/controller.go:915-919`). Kept by design: any other key does the same on `main`, on purpose since [argoproj/argo-workflows#8295](https://github.com/argoproj/argo-workflows/pull/8295), and `docs/actor-template.md` documents it (lines 30-31). `TypoIsolated` shows the alternative: parse `actors` on its own, and treat an error in it as an invalid actors configuration.
2. **Fixed (0bf869762): with actors off, a finished workflow kept the finalizer though no actor was left.** `finishWithoutActorsLeft` (`actor_cleanup.go:136`) now looks at what is left before anything looks for a runtime. The fix can't forget an actor, as an actor is put on record before it is started: `NoActorForgotten` in the model, and `TestFVActorsNeverForgotten`, which turns actors off, then on again, after each of a workflow's operations.
3. **Fixed (bac925ff5): a panic in the actor runtime driver ended the controller.** The pool now recovers it (`actorcalls/pool.go`, `make`) as the call's error. A panic as an actor starts fails its step. One as an actor is deleted keeps the finalizer, and the deletion is tried again.
4. **Rolling back to a version without actors.** The old version refuses the ConfigMap while `actors` is set, and never reconciles a finished workflow that only has the actors finalizer. So before a rollback: let or make every workflow lose the finalizer, then remove `actors`. `docs/actor-template.md` says so since d1bda3114.
5. **A workflow waiting for Agent Substrate keeps its place in `parallelism`**, so new workflows may wait for one (`TestFVActorsHangHoldsParallelism`). Running ones don't. A pod that can't be scheduled does the same today.

### P1: what changes with actors off

`TestFVDifferential` runs every workflow of `examples/` through the controller's operation, with a pretend kubelet, executor, agent and user, in three scenarios, and compares the workflow, pods, task sets, PVCs, ConfigMaps, Services and events after each operation: 672 runs, 1,805 operations. It finds no difference between the base (`main` at c2c9a753c, which the branch has merged) and the branch with no `actors` key, with an invalid one, and with a runtime that never answers. One run differs at times, because the base itself orders a pod's volumes at random. At b63f4e976, a branch with two predicates broken on purpose differed in 25 runs. `TestFVPredicatesWithoutActors` compares the rewritten predicates over all their inputs.

`examples/` does not reach these changes, which apply to every user:

| Change | Where |
|---|---|
| A workflow hook held back by parallelism waits, and no longer puts the entry node in Error | `hooks.go` |
| Errors of HTTP artifacts leave out the query of a signed URL | `workflow/artifacts/http/http.go` |
| The controller's Role also lets it patch `workflowtasksets/status` | `manifests/` |

S3 access keys are trimmed before signing too, but that is in `main` since [argoproj/argo-workflows#18051](https://github.com/argoproj/argo-workflows/pull/18051).

The unit suites of both trees fail the same tests, all in five packages that need a database: the container I used has no Docker to start one, so those say nothing about the branch. All of `workflow/controller` passes, and its actor tests and `actorcalls` pass with `-race`.

### Run the Go tests

Copy `gotests/<name>.go.txt` to `workflow/controller/<name>.go`: all but `fv_rollback_test` on the branch, and `fv_differential_test` and `fv_rollback_test` on the base. Run `TestFVDifferential` on both with `FV_EXAMPLES=<base>/examples` and `FV_OUT=<a folder for each>`, and compare the folders with `diff -r`. `FV_ACTORS=hang` and `FV_ACTORS=invalid` turn actors on.

### Not checked

- A real cluster, Agent Substrate or CRD upgrade, and the server, CLI and UI, other than by the unit tests.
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
