package controller

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	apiv1 "k8s.io/api/core/v1"

	wfv1 "github.com/argoproj/argo-workflows/v4/pkg/apis/workflow/v1alpha1"
	"github.com/argoproj/argo-workflows/v4/util/logging"
	wfutil "github.com/argoproj/argo-workflows/v4/workflow/util"
)

// TestRetryRunsTasksOmittedAfterNestedTemplate checks that `argo retry` and a
// memoized resubmit evaluate again what follows a nested template that used up
// its retryStrategy. Those nodes hang off the last attempt's own node, not off
// the failed pod, so deleting what is below the pod does not reach them. If
// they were kept, the workflow would end Succeeded without running them.
func TestRetryRunsTasksOmittedAfterNestedTemplate(t *testing.T) {
	// With withItems, item a succeeds and only item b fails.
	failCompile := func(node *wfv1.NodeStatus) apiv1.PodPhase {
		if node.DisplayName == "compile" && !strings.Contains(node.Name, "(0:a)") {
			return apiv1.PodFailed
		}
		return apiv1.PodSucceeded
	}
	redo := map[string]func(t *testing.T, wf *wfv1.Workflow) *wfv1.Workflow{
		"retry": func(t *testing.T, wf *wfv1.Workflow) *wfv1.Workflow {
			t.Helper()
			retried, _, err := wfutil.FormulateRetryWorkflow(logging.TestContext(t.Context()), wf, false, "", nil)
			require.NoError(t, err)
			return retried
		},
		"memoized resubmit": func(t *testing.T, wf *wfv1.Workflow) *wfv1.Workflow {
			t.Helper()
			resubmitted, err := wfutil.FormulateResubmitWorkflow(logging.TestContext(t.Context()), wf, true, nil)
			require.NoError(t, err)
			return resubmitted
		},
	}
	for outer, followers := range map[string][]string{
		"outer-steps":       {"deploy", "notify"},
		"outer-steps-items": {"deploy", "notify"},
		"outer-dag":         {"deploy", "notify", "report", "cleanup"},
	} {
		for _, nested := range []string{"nested-steps", "nested-dag"} {
			for redoName, redo := range redo {
				t.Run(outer+"/"+nested+"/"+redoName, func(t *testing.T) {
					ctx := logging.TestContext(t.Context())
					wf := wfv1.MustUnmarshalWorkflow("@testdata/retry_omitted_dependents/workflow.yaml")
					wf.Spec.Entrypoint = outer
					build := *wf.GetTemplateByName(nested)
					build.Name = "nested"
					wf.Spec.Templates = append(wf.Spec.Templates, build)
					// Fail twice, so that the second redo starts from what the first one left.
					for range 2 {
						cancel, controller := newController(ctx, wf)
						woc := runToCompletion(ctx, t, controller, wf, failCompile)
						cancel()
						require.Equal(t, wfv1.WorkflowFailed, woc.wf.Status.Phase)
						deploy := woc.wf.Status.Nodes.FindByDisplayName("deploy")
						require.NotNil(t, deploy)
						require.Equal(t, wfv1.NodeOmitted, deploy.Phase)

						wf = redo(t, woc.wf)
						requireNoDanglingReferences(t, wf)
						for _, name := range followers {
							require.Nil(t, wf.Status.Nodes.FindByDisplayName(name), "%s must be evaluated again", name)
						}
						// Only item a's compile succeeded, so only that one is kept.
						require.Equal(t, outer == "outer-steps-items", wf.Status.Nodes.FindByDisplayName("compile") != nil)
					}

					cancel, controller := newController(ctx, wf)
					defer cancel()
					woc := runToCompletion(ctx, t, controller, wf, allSucceed)
					dumpNodes(t, "final run", woc.wf)
					assert.Equal(t, wfv1.WorkflowSucceeded, woc.wf.Status.Phase)
					for _, name := range followers {
						node := woc.wf.Status.Nodes.FindByDisplayName(name)
						require.NotNil(t, node, name)
						assert.Equal(t, wfv1.NodeTypePod, node.Type, "%s must run", name)
						assert.Equal(t, wfv1.NodeSucceeded, node.Phase, name)
					}
				})
			}
		}
	}
}
