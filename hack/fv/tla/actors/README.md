# TLA+ model: isolation of workflows without actor steps from Agent Substrate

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
