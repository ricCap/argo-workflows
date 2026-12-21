package controller

import (
	"context"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"

	"github.com/argoproj/argo-workflows/v4/pkg/apis/workflow"
	wfv1 "github.com/argoproj/argo-workflows/v4/pkg/apis/workflow/v1alpha1"
)

// workflowReconcileTiming tracks a workflow's reconciliation cost, its last finish
// time, and any reconciliation running or due, so completion events can leave
// enough idle time between reconciliations.
type workflowReconcileTiming struct {
	duration time.Duration // Smoothed reconciliation duration, excluding workflow lock wait.
	lastEnd  time.Time     // End of the most recent reconciliation.
	// inFlightSince is the start of a reconciliation still running, or zero.
	inFlightSince time.Time
	// dueAt is when the earliest requeue made by enqueueAfterCompletionDelay (for a
	// completion or an outdated retry) becomes ready, or zero. Once it is due the
	// key waits for a worker, or reruns after a running reconciliation, and a
	// completion arriving meanwhile is paced from after that reconciliation.
	dueAt time.Time
	// nextDueAt is when the earliest requeue requested after dueAt became due
	// becomes ready, or zero. The workqueue has already fired the dueAt requeue,
	// so this one waits separately and becomes dueAt once that one is consumed.
	nextDueAt time.Time
}

// workflowDequeued consumes dueAt once the requeue it tracks has become ready. A
// dequeue before then, for another event, leaves it: the workqueue still fires
// that requeue at dueAt. A nextDueAt still in the future takes its place; one that
// has passed fired into the queued key and is consumed with it.
func (wfc *WorkflowController) workflowDequeued(uid types.UID, now time.Time) {
	if wfc.minCompletionRequeueDelay == nil {
		return
	}
	wfc.lastWrittenVersions.mutex.Lock()
	defer wfc.lastWrittenVersions.mutex.Unlock()
	if timing, ok := wfc.reconcileTimings[uid]; ok && !timing.dueAt.IsZero() && !timing.dueAt.After(now) {
		timing.dueAt = time.Time{}
		if timing.nextDueAt.After(now) {
			timing.dueAt = timing.nextDueAt
		}
		timing.nextDueAt = time.Time{}
		wfc.reconcileTimings[uid] = timing
	}
}

// startWorkflowReconcile marks a reconciliation of a workflow with timing as
// running, so a completion arriving meanwhile waits for the idle gap after it
// rather than after the previous one. Without timing (the first reconcile) or
// with COMPLETED_REQUEUE_TIME_MS unset it marks nothing. Pair it with
// endWorkflowReconcile.
func (wfc *WorkflowController) startWorkflowReconcile(uid types.UID, start time.Time) {
	if wfc.minCompletionRequeueDelay == nil {
		return
	}
	wfc.lastWrittenVersions.mutex.Lock()
	defer wfc.lastWrittenVersions.mutex.Unlock()
	if timing, ok := wfc.reconcileTimings[uid]; ok {
		timing.inFlightSince = start
		wfc.reconcileTimings[uid] = timing
	}
}

// endWorkflowReconcile clears the running mark however the reconciliation ended,
// including the paths that return before operate() and record no timing.
func (wfc *WorkflowController) endWorkflowReconcile(uid types.UID) {
	if wfc.minCompletionRequeueDelay == nil {
		return
	}
	wfc.lastWrittenVersions.mutex.Lock()
	defer wfc.lastWrittenVersions.mutex.Unlock()
	if timing, ok := wfc.reconcileTimings[uid]; ok && !timing.inFlightSince.IsZero() {
		timing.inFlightSince = time.Time{}
		wfc.reconcileTimings[uid] = timing
	}
}

// recordWorkflowReconcile records utilization and updates the workflow's smoothed
// reconciliation duration when completion-triggered scheduling is enabled. The
// caller must measure start after acquiring the workflow lock and reading the
// cached workflow, before conversion, copying, hydration and operate(). Sharing the
// lifecycle lock prevents finished or deleted workflows from regaining timing state.
// The new record clears inFlightSince and keeps any requeue still pending.
func (wfc *WorkflowController) recordWorkflowReconcile(ctx context.Context, wf *wfv1.Workflow, start, end time.Time) {
	if wfc.minCompletionRequeueDelay == nil {
		return
	}
	wfc.lastWrittenVersions.mutex.Lock()
	defer wfc.lastWrittenVersions.mutex.Unlock()
	wfc.expireCompletedVersions()

	last := wfc.reconcileTimings[wf.UID]
	duration := end.Sub(start)
	if !last.lastEnd.IsZero() && end.After(last.lastEnd) {
		// The first reconcile has no preceding interval to measure utilisation over.
		wfc.metrics.RecordWorkflowReconcileUtilization(ctx, float64(duration)/float64(end.Sub(last.lastEnd)))
	}
	if !reconciliationNeeded(wf) || !wfc.lastWrittenVersions.versions[wf.UID].completedAt.IsZero() {
		delete(wfc.reconcileTimings, wf.UID)
		return
	}
	if !last.lastEnd.IsZero() {
		// EWMA with alpha=0.2 dampens single-reconcile cost spikes.
		duration = last.duration + (duration-last.duration)/5
	}
	if wfc.reconcileTimings == nil {
		wfc.reconcileTimings = make(map[types.UID]workflowReconcileTiming)
	}
	wfc.reconcileTimings[wf.UID] = workflowReconcileTiming{duration: duration, lastEnd: end, dueAt: last.dueAt, nextDueAt: last.nextDueAt}
}

// completionRequeueDelay returns the remaining wait needed to meet the workflow's
// duty-cycle target, bounded by the completion floor and normal requeue ceiling.
// Missing timing uses the floor; the ceiling wins if it is lower than the floor.
// The caller must have enabled the floor. This is not a hard quota: an earlier
// queued event can still reconcile sooner. The idle gap starts when the last
// reconciliation ended, or, while one is running, when it is expected to end (its
// start plus the smoothed duration) or now if it has overrun that. If a requeue is
// also due, the workqueue runs one more reconciliation next (straight after the
// running one, or as soon as a worker is free), so the gap starts one smoothed
// duration later.
func (wfc *WorkflowController) completionRequeueDelay(last workflowReconcileTiming, now time.Time) time.Duration {
	floor := min(*wfc.minCompletionRequeueDelay, wfc.requeueTime)
	if last.lastEnd.IsZero() {
		return floor
	}
	// Work in floating-point nanoseconds until clamping to avoid overflowing a
	// duration when a costly reconcile is combined with a low duty cycle.
	gap := float64(last.duration) * float64(100-wfc.completionDutyCyclePercent) / float64(wfc.completionDutyCyclePercent)
	gapStart := last.lastEnd
	if !last.inFlightSince.IsZero() {
		gapStart = last.inFlightSince.Add(last.duration)
		if gapStart.Before(now) {
			gapStart = now
		}
	}
	if !last.dueAt.IsZero() && !last.dueAt.After(now) {
		if last.inFlightSince.IsZero() {
			gapStart = now
		}
		gapStart = gapStart.Add(last.duration)
	}
	delay := gap - float64(now.Sub(gapStart))
	if delay >= float64(wfc.requeueTime) {
		return wfc.requeueTime
	}
	if delay <= float64(floor) {
		return floor
	}
	return time.Duration(delay)
}

// workflowOwnerUID returns the UID of the owning Workflow. Argo always sets this
// owner reference; objects without one (tests, or created outside Argo) return "",
// which has no reconcile timing, so enqueueAfterCompletionDelay uses the floor.
func workflowOwnerUID(refs []metav1.OwnerReference) types.UID {
	for _, owner := range refs {
		if owner.Kind == workflow.WorkflowKind {
			return owner.UID
		}
	}
	return ""
}

// enqueueNodeCompletion enqueues a workflow whose node has just completed. With
// COMPLETED_REQUEUE_TIME_MS unset it behaves like any other event (AddRateLimited);
// otherwise it waits the duty-cycled completion delay for the owning workflow.
// The workqueue coalesces pending keys and serializes work per key. If the
// informer is still behind the controller's last write, processNextItem skips the
// reconcile and retries it once the informer catches up (see skipOutdated), with
// a rate-limited retry as the fallback.
func (wfc *WorkflowController) enqueueNodeCompletion(ctx context.Context, key string, owners []metav1.OwnerReference) {
	if wfc.minCompletionRequeueDelay == nil {
		wfc.wfQueue.AddRateLimited(key)
		return
	}
	wfc.enqueueAfterCompletionDelay(ctx, key, workflowOwnerUID(owners), requeueTriggerCompletion)
}

// Values of the trigger attribute of workflow_completion_requeue_delay.
const (
	requeueTriggerCompletion    = "completion"
	requeueTriggerOutdatedRetry = "outdated_retry"
)

// enqueueAfterCompletionDelay enqueues a key after the workflow's duty-cycled
// completion delay and records that delay with what triggered it. The caller must
// have enabled the floor.
func (wfc *WorkflowController) enqueueAfterCompletionDelay(ctx context.Context, key string, uid types.UID, trigger string) {
	now := time.Now()
	wfc.lastWrittenVersions.mutex.Lock()
	last, ok := wfc.reconcileTimings[uid]
	delay := wfc.completionRequeueDelay(last, now)
	// Track the requeues the workqueue holds. While dueAt is still waiting, the
	// workqueue keeps the earlier of it and this one. Once dueAt has fired, this
	// one waits on its own, as nextDueAt. Without timing there is nothing to pace.
	if readyAt := now.Add(delay); ok {
		switch {
		case last.dueAt.IsZero() || readyAt.Before(last.dueAt):
			last.dueAt = readyAt
		case !last.dueAt.After(now) && (last.nextDueAt.IsZero() || readyAt.Before(last.nextDueAt)):
			last.nextDueAt = readyAt
		}
		wfc.reconcileTimings[uid] = last
	}
	wfc.lastWrittenVersions.mutex.Unlock()
	wfc.metrics.RecordWorkflowCompletionRequeueDelay(ctx, delay.Seconds(), trigger)
	wfc.wfQueue.AddAfter(key, delay)
}
