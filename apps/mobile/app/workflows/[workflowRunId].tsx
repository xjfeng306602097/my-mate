import { useCallback, useEffect, useState } from "react";
import { useLocalSearchParams } from "expo-router";
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  cancelWorkflow,
  getMobileWorkflow,
  pauseWorkflow,
  resolveWorkflowGate,
  resumeWorkflow,
  retryWorkflow,
  runWorkflow,
} from "@/lib/api";
import type { MobileWorkflowDetail } from "@/lib/types";
import { EmptyState } from "@/components/empty-state";
import { Badge, Panel, PrimaryButton, Screen, Section, uiStyles } from "@/components/ui";
import { formatStatus, formatTime } from "@/lib/format";
import {
  buildSchemaPayload,
  SchemaForm,
  validateRequiredFields,
  type SchemaValue,
} from "@/components/schema-form";

export default function WorkflowDetailScreen() {
  const params = useLocalSearchParams<{ workflowRunId: string }>();
  const workflowRunId = typeof params.workflowRunId === "string" ? params.workflowRunId : "";
  const [data, setData] = useState<MobileWorkflowDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyGate, setBusyGate] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [inputDrafts, setInputDrafts] = useState<Record<string, Record<string, SchemaValue>>>({});
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!workflowRunId) {
      setError("Missing workflowRunId");
      setLoading(false);
      return;
    }
    try {
      setError(null);
      setData(await getMobileWorkflow(workflowRunId));
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : "Load failed");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [workflowRunId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function resolveGate(gateId: string, approved: boolean, response?: Record<string, unknown>) {
    setBusyGate(gateId);
    try {
      await resolveWorkflowGate({ workflowRunId, gateId, approved, response });
      await load();
    } catch (nextError) {
      Alert.alert("Action failed", nextError instanceof Error ? nextError.message : "Unknown error");
    } finally {
      setBusyGate(null);
    }
  }

  async function applyAction(action: NonNullable<MobileWorkflowDetail["workflow"]["available_actions"]>[number]) {
    setBusyAction(action);
    try {
      if (action === "run") await runWorkflow(workflowRunId);
      if (action === "pause") await pauseWorkflow(workflowRunId);
      if (action === "resume") await resumeWorkflow(workflowRunId);
      if (action === "cancel") await cancelWorkflow(workflowRunId);
      if (action === "retry") await retryWorkflow(workflowRunId);
      await load();
    } catch (nextError) {
      Alert.alert("Action failed", nextError instanceof Error ? nextError.message : "Unknown error");
    } finally {
      setBusyAction(null);
    }
  }

  function actionLabel(action: NonNullable<MobileWorkflowDetail["workflow"]["available_actions"]>[number]): string {
    return action === "run" ? "Start" : action[0].toUpperCase() + action.slice(1);
  }

  return (
    <Screen>
      <ScrollView
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void load();
            }}
          />
        }
        contentContainerStyle={styles.content}
      >
        <Section title="Workflow">
          {error ? (
            <Panel>
              <Text style={styles.error}>{error}</Text>
              <PrimaryButton label="Retry" onPress={() => void load()} />
            </Panel>
          ) : loading ? (
            <Panel><Text style={styles.muted}>Loading workflow...</Text></Panel>
          ) : data ? (
            <Panel>
              <View style={[uiStyles.row, styles.header]}>
                <Text style={styles.title}>{data.workflow.title}</Text>
                <Badge label={formatStatus(data.workflow.status)} tone={statusTone(data.workflow.status)} />
              </View>
              <Text style={styles.summary}>{data.workflow.objective}</Text>
              {data.workflow.wait_state?.actionable ? (
                <Text style={styles.blocker}>{waitStateLabel(data.workflow.wait_state.category)}{data.workflow.wait_state.next_action ? `: ${data.workflow.wait_state.next_action}` : ""}</Text>
              ) : null}
              {data.workflow.current_blocker ? <Text style={styles.blocker}>{data.workflow.current_blocker}</Text> : null}
              <Text style={styles.meta}>
                {data.workflow.progress.completed + data.workflow.progress.skipped}/{data.workflow.progress.total} nodes complete / {formatTime(data.workflow.updated_at)}
              </Text>
              {data.next_actions.map((action) => <Text key={action} style={styles.nextAction}>{action}</Text>)}
              {data.workflow.available_actions.length ? (
                <View style={[uiStyles.row, uiStyles.wrap, uiStyles.gap8]}>
                  {data.workflow.available_actions.map((action) => (
                    <PrimaryButton
                      key={action}
                      label={actionLabel(action)}
                      tone={action === "cancel" ? "danger" : action === "pause" ? "muted" : "default"}
                      loading={busyAction === action}
                      onPress={() => void applyAction(action)}
                    />
                  ))}
                </View>
              ) : null}
            </Panel>
          ) : (
            <EmptyState title="Workflow not found" description="No matching canonical workflow was returned." />
          )}
        </Section>

        <Section title="Nodes">
          {data?.tasks.length ? data.tasks.map((task) => (
            <Panel key={`${task.dag_id}:${task.node_id}`}>
              <View style={[uiStyles.row, styles.header]}>
                <Text style={styles.taskName}>{task.name}</Text>
                <Badge label={formatStatus(task.status)} />
              </View>
              <Text style={styles.meta}>{task.kind} / {task.progress.percent}% / attempt {task.attempt}</Text>
              <Text style={styles.summary}>{task.progress.message}</Text>
              <Text style={styles.meta}>{task.agent_name}</Text>
            </Panel>
          )) : <EmptyState title="No nodes" description="This workflow has not exposed any executable nodes yet." />}
        </Section>

        <Section title="Pending Gates">
          {data?.gates.filter((gate) => gate.status === "pending").length ? data.gates.filter((gate) => gate.status === "pending").map((gate) => (
            <Panel key={gate.gate_id}>
              <View style={[uiStyles.row, styles.header]}>
                <Text style={styles.taskName}>{gate.gate_type === "input" ? "Input requested" : "Approval requested"}</Text>
                <Badge label="Pending" tone="warn" />
              </View>
              <Text style={styles.summary}>{gate.prompt}</Text>
              {gate.gate_type === "approval" ? (
                <View style={[uiStyles.row, uiStyles.gap8]}>
                  <PrimaryButton label="Approve" loading={busyGate === gate.gate_id} onPress={() => void resolveGate(gate.gate_id, true)} />
                  <PrimaryButton label="Reject" tone="danger" loading={busyGate === gate.gate_id} onPress={() => void resolveGate(gate.gate_id, false)} />
                </View>
              ) : (
                <View style={styles.inputBlock}>
                  <SchemaForm
                    schema={gate.input_schema || { properties: {}, required: [] }}
                    value={inputDrafts[gate.gate_id] || {}}
                    onChange={(key, value) =>
                      setInputDrafts((current) => ({
                        ...current,
                        [gate.gate_id]: { ...(current[gate.gate_id] || {}), [key]: value },
                      }))
                    }
                  />
                  <PrimaryButton
                    label="Submit input"
                    loading={busyGate === gate.gate_id}
                    onPress={() => {
                      const draft = inputDrafts[gate.gate_id] || {};
                      const missing = validateRequiredFields(gate.input_schema || {}, draft);
                      if (missing) {
                        Alert.alert("Cannot submit", `Fill required field: ${missing}`);
                        return;
                      }
                      void resolveGate(gate.gate_id, true, buildSchemaPayload(gate.input_schema || {}, draft));
                    }}
                  />
                </View>
              )}
            </Panel>
          )) : <EmptyState title="No pending gates" description="The workflow is not waiting for a decision or input." />}
        </Section>

        <Section title="Timeline">
          {data?.timeline.length ? data.timeline.slice().reverse().slice(0, 20).map((event) => (
            <Panel key={event.event_id}>
              <View style={[uiStyles.row, styles.header]}>
                <Text style={styles.taskName}>{event.event_type}</Text>
                <Text style={styles.meta}>{formatTime(event.occurred_at)}</Text>
              </View>
              <Text style={styles.summary}>{event.summary}</Text>
            </Panel>
          )) : <EmptyState title="No timeline" description="Workflow activity will appear here as execution progresses." />}
        </Section>

        <Section title="Outputs">
          {data?.artifacts.length ? data.artifacts.map((artifact) => (
            <Panel key={artifact.artifact_id}>
              <Text style={styles.taskName}>{artifact.name}</Text>
              <Text style={styles.meta}>{artifact.kind} / {artifact.mime_type || "unknown type"}</Text>
              {artifact.uri ? <Text style={styles.summary}>{artifact.uri}</Text> : null}
            </Panel>
          )) : <EmptyState title="No outputs" description="Published workflow artifacts will appear here." />}
        </Section>
      </ScrollView>
    </Screen>
  );
}

function statusTone(status: string): "neutral" | "warn" | "success" | "danger" {
  if (status === "completed") return "success";
  if (status === "failed" || status === "cancelled") return "danger";
  if (status === "waiting_human") return "warn";
  return "neutral";
}

function waitStateLabel(category: string): string {
  const labels: Record<string, string> = {
    provider_configuration: "Provider setup required",
    workspace_runtime: "Workspace runtime unavailable",
    workspace_authorization: "Desktop authorization required",
    completion_contract: "Verification required",
    loop_limit: "Execution limit reached",
    approval: "Approval required",
    user_input: "Input required",
    task_failure: "Recovery required",
    recovery: "Task paused",
  };
  return labels[category] || "Action required";
}

const styles = StyleSheet.create({
  content: { gap: 16, paddingBottom: 28 },
  header: { justifyContent: "space-between", gap: 12 },
  title: { flex: 1, fontSize: 18, fontWeight: "700", color: "#0f172a" },
  taskName: { flex: 1, fontSize: 14, fontWeight: "700", color: "#0f172a" },
  summary: { fontSize: 14, lineHeight: 20, color: "#475569" },
  meta: { fontSize: 12, lineHeight: 18, color: "#64748b" },
  blocker: { fontSize: 13, lineHeight: 19, color: "#b45309", fontWeight: "600" },
  nextAction: { fontSize: 13, lineHeight: 19, color: "#1d4ed8", fontWeight: "600" },
  inputBlock: { gap: 10 },
  error: { fontSize: 14, lineHeight: 20, color: "#b91c1c" },
  muted: { fontSize: 14, color: "#475569" },
});
