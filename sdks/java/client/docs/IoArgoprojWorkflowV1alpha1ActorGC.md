

# IoArgoprojWorkflowV1alpha1ActorGC

ActorGC says what happens to a workflow's keyed actors when it completes, or is deleted before that. An actor without a key is always deleted when its step finishes.

## Properties

Name | Type | Description | Notes
------------ | ------------- | ------------- | -------------
**strategy** | **String** | Strategy is OnWorkflowCompletion, the default, or Retain. With OnWorkflowCompletion, the keyed actors are deleted when the workflow completes. With Retain, they are suspended and left in the actor runtime, so they use storage only, and status.actors records them as Released. Argo never touches a released actor again: nothing deletes it, no other workflow can use it, and &#x60;argo retry&#x60; refuses to retry the io.argoproj.workflow.v1alpha1. An actor that has crashed can&#39;t be suspended: it is left as it is, and stays recorded as Crashed. |  [optional]



