package controller

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	wfv1 "github.com/argoproj/argo-workflows/v4/pkg/apis/workflow/v1alpha1"
	"github.com/argoproj/argo-workflows/v4/util/logging"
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
