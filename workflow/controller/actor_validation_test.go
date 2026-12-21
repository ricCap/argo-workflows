package controller

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"k8s.io/apimachinery/pkg/api/resource"

	wfv1 "github.com/argoproj/argo-workflows/v4/pkg/apis/workflow/v1alpha1"
	"github.com/argoproj/argo-workflows/v4/util/logging"
	"github.com/argoproj/argo-workflows/v4/workflow/actors/fake"
	"github.com/argoproj/argo-workflows/v4/workflow/validate"
)

// TestActorTemplateRefusedWithoutRuntime checks that the controller, which
// has no actor runtime, fails a workflow with an actor template at
// validation, before it creates any node or pod.
func TestActorTemplateRefusedWithoutRuntime(t *testing.T) {
	wf := wfv1.MustUnmarshalWorkflow(`
metadata:
  name: actor
spec:
  entrypoint: main
  templates:
  - name: main
    actor:
      image: my/agent@sha256:0000000000000000000000000000000000000000000000000000000000000000
      command: [sh, -c, "true"]
`)
	ctx := logging.TestContext(t.Context())
	cancel, controller := newController(ctx, wf)
	defer cancel()

	woc := newWorkflowOperationCtx(ctx, wf, controller)
	woc.operate(ctx)

	assert.Equal(t, wfv1.WorkflowFailed, woc.wf.Status.Phase)
	assert.Equal(t, "invalid spec: "+validate.ActorRuntimeNotConfiguredMessage, woc.wf.Status.Message)
	assert.Empty(t, woc.wf.Status.Nodes)
	pods, err := listPods(ctx, woc)
	require.NoError(t, err)
	assert.Empty(t, pods.Items)
}

// A workflow whose steps are all pods is validated with what the controller's
// actor runtime allows too: it may hold an actor template no step runs.
func TestActorValidationOptionsReachPodWorkflow(t *testing.T) {
	const manifest = `
metadata:
  name: pods
  namespace: default
spec:
  entrypoint: main
  templates:
  - name: main
    container:
      image: argoproj/argosay:v2
  - name: unused
    actor:
      image: ` + actorImage + `
      command: [true]
      resources: {limits: {cpu: "8"}}
`
	cfg := testActorsConfig()
	cfg.Limits.Max.CPU = new(resource.MustParse("2"))
	limited := ActorSettings{Config: cfg}
	for name, tc := range map[string]struct {
		configure func(c *WorkflowController)
		refusal   string
	}{
		"no runtime": {func(*WorkflowController) {}, validate.ActorRuntimeNotConfiguredMessage},
		"runtime": {func(c *WorkflowController) {
			c.SetActorRuntime(logging.TestContext(t.Context()), fake.New(), ActorSettings{})
		}, ""},
		"runtime with limits": {func(c *WorkflowController) {
			c.SetActorRuntime(logging.TestContext(t.Context()), fake.New(), limited)
		}, "exceeds the maximum actor size (actors.limits.max.cpu: 2)"},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := logging.TestContext(t.Context())
			wf := wfv1.MustUnmarshalWorkflow(manifest)
			cancel, controller := newController(ctx, wf, defaultServiceAccount)
			defer cancel()
			tc.configure(controller)
			defer controller.actorRuntime.stopPool()

			woc := newWorkflowOperationCtx(ctx, wf, controller)
			woc.operate(ctx)
			if tc.refusal != "" {
				assert.Equal(t, wfv1.WorkflowFailed, woc.wf.Status.Phase)
				assert.Contains(t, woc.wf.Status.Message, "invalid spec: ")
				assert.Contains(t, woc.wf.Status.Message, tc.refusal)
				return
			}
			assert.Equal(t, wfv1.WorkflowRunning, woc.wf.Status.Phase, woc.wf.Status.Message)
			pods, err := listPods(ctx, woc)
			require.NoError(t, err)
			assert.Len(t, pods.Items, 1)
		})
	}
}
