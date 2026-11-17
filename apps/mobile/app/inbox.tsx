import { useCallback, useEffect, useState } from "react";
import { Link } from "expo-router";
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  approve,
  getMobileInbox,
  reject,
  resolveWorkflowGate,
  submitHumanInput,
} from "@/lib/api";
import {
  buildSchemaPayload,
  SchemaForm,
  validateRequiredFields,
  type SchemaValue,
} from "@/components/schema-form";
import { EmptyState } from "@/components/empty-state";
import { Badge, Panel, PrimaryButton, Screen, Section, uiStyles } from "@/components/ui";
import { formatStatus, formatTime } from "@/lib/format";
import type { MobileInboxItem } from "@/lib/types";

function categoryLabel(category: string | null | undefined): string | null {
  switch (category) {
    case "provider_configuration": return "Provider setup";
    case "workspace_runtime": return "Workspace runtime";
    case "workspace_authorization": return "Desktop authorization";
    case "completion_contract": return "Verification";
    case "loop_limit": return "Execution limit";
    default: return null;
  }
}

export default function InboxScreen() {
  const [items, setItems] = useState<MobileInboxItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [inputDrafts, setInputDrafts] = useState<Record<string, Record<string, SchemaValue>>>({});

  const load = useCallback(async () => {
    try {
      setError(null);
      const next = await getMobileInbox();
      setItems(next.items);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : "Load failed");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function runAction(action: () => Promise<unknown>, successMessage: string) {
    try {
      await action();
      Alert.alert("Submitted", successMessage);
      await load();
    } catch (nextError) {
      Alert.alert("Action failed", nextError instanceof Error ? nextError.message : "Unknown error");
    } finally {
      setBusyId(null);
    }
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
        <Section title="Inbox">
          {error ? (
            <Panel>
              <Text style={styles.errorText}>{error}</Text>
              <PrimaryButton label="Retry" onPress={() => void load()} />
            </Panel>
          ) : loading ? (
            <Panel>
              <Text style={styles.loadingText}>Loading inbox...</Text>
            </Panel>
          ) : items.length === 0 ? (
            <EmptyState
              title="No pending items"
              description="Approvals and human input requests will appear here."
            />
          ) : (
            items.map((item) => {
              const busy = busyId === item.request_id;
              const isWorkflowGate = Boolean(item.workflow_run_id && item.gate_id);
              const isDesktopApproval = item.source === "conversation_action" && item.desktop_required;
              const canAct = item.actionable !== false && !isDesktopApproval;
              const draft = inputDrafts[item.request_id] || {};
              const inputSchema = item.input_schema || { properties: {}, required: [] };

              return (
                <Panel key={item.request_id}>
                  <View style={[uiStyles.row, styles.header]}>
                    <Badge label={item.kind === "approval" ? "Approval" : "Input"} tone="warn" />
                    <View style={[uiStyles.row, uiStyles.gap8]}>
                      {isDesktopApproval ? <Badge label="Desktop required" tone="danger" /> : null}
                      <Badge label={formatStatus(item.run_status)} />
                    </View>
                  </View>

                  {isWorkflowGate ? (
                    <Link href={`/workflows/${item.workflow_run_id}` as never} asChild>
                      <Pressable>
                        <Text style={styles.intent}>{item.intent}</Text>
                      </Pressable>
                    </Link>
                  ) : item.run_id ? (
                    <Link href={`/runs/${item.run_id}` as never} asChild>
                      <Pressable>
                        <Text style={styles.intent}>{item.intent}</Text>
                      </Pressable>
                    </Link>
                  ) : item.session_id ? (
                    <Link href={`/tasks/${item.session_id}` as never} asChild>
                      <Pressable>
                        <Text style={styles.intent}>{item.intent}</Text>
                      </Pressable>
                    </Link>
                  ) : (
                    <Text style={styles.intent}>{item.intent}</Text>
                  )}

                  <Text style={styles.summary}>{item.summary}</Text>

                  {categoryLabel(item.category) ? (
                    <Badge label={categoryLabel(item.category)!} tone="warn" />
                  ) : null}

                  {isDesktopApproval && item.blocked_reason ? (
                    <Text style={styles.blockedReason}>{item.blocked_reason}</Text>
                  ) : null}

                  {item.task ? (
                    <View style={styles.taskBox}>
                      <Text style={styles.taskName}>{item.task.name}</Text>
                      <Text style={styles.taskMeta}>
                        {formatStatus(item.task.status)} / {item.task.progress.percent}% /{" "}
                        {formatTime(item.requested_at)}
                      </Text>
                    </View>
                  ) : null}

                  {item.kind === "approval" && isDesktopApproval ? null : item.kind === "approval" ? (
                    <View style={[uiStyles.row, uiStyles.gap8]}>
                      <PrimaryButton
                        label="Approve"
                        loading={busy && canAct}
                        disabled={!canAct}
                        onPress={() => {
                          setBusyId(item.request_id);
                          void runAction(
                            () =>
                              isWorkflowGate
                                ? resolveWorkflowGate({
                                    workflowRunId: item.workflow_run_id!,
                                    gateId: item.gate_id!,
                                    approved: true,
                                  })
                                : approve(item.request_id, "Approved from mobile inbox"),
                            "Approval accepted.",
                          );
                        }}
                      />
                      <PrimaryButton
                        label="Reject"
                        tone="danger"
                        loading={busy && canAct}
                        disabled={!canAct}
                        onPress={() => {
                          setBusyId(item.request_id);
                          void runAction(
                            () =>
                              isWorkflowGate
                                ? resolveWorkflowGate({
                                    workflowRunId: item.workflow_run_id!,
                                    gateId: item.gate_id!,
                                    approved: false,
                                  })
                                : reject(item.request_id, "Rejected from mobile inbox"),
                            "Approval rejected.",
                          );
                        }}
                      />
                    </View>
                  ) : (
                    <View style={styles.inputBlock}>
                      <SchemaForm
                        schema={inputSchema}
                        value={draft}
                        onChange={(key, value) =>
                          setInputDrafts((current) => ({
                            ...current,
                            [item.request_id]: {
                              ...(current[item.request_id] || {}),
                              [key]: value,
                            },
                          }))
                        }
                      />
                      <PrimaryButton
                        label="Submit input"
                        loading={busy && canAct}
                        disabled={!canAct}
                        onPress={() => {
                          const missing = validateRequiredFields(inputSchema, draft);
                          if (missing) {
                            Alert.alert("Cannot submit", `Fill required field: ${missing}`);
                            return;
                          }

                          setBusyId(item.request_id);
                          void runAction(
                            () =>
                              isWorkflowGate
                                ? resolveWorkflowGate({
                                    workflowRunId: item.workflow_run_id!,
                                    gateId: item.gate_id!,
                                    approved: true,
                                    response: buildSchemaPayload(inputSchema, draft),
                                  })
                                : submitHumanInput(
                                    item.request_id,
                                    buildSchemaPayload(inputSchema, draft),
                                  ),
                            "Human input submitted.",
                          );
                        }}
                      />
                    </View>
                  )}
                </Panel>
              );
            })
          )}
        </Section>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: {
    gap: 16,
    paddingBottom: 28,
  },
  header: {
    justifyContent: "space-between",
  },
  intent: {
    fontSize: 16,
    fontWeight: "700",
    color: "#0f172a",
  },
  summary: {
    fontSize: 14,
    lineHeight: 20,
    color: "#475569",
  },
  blockedReason: {
    fontSize: 13,
    lineHeight: 18,
    color: "#92400e",
  },
  taskBox: {
    backgroundColor: "#f8fafc",
    borderRadius: 8,
    padding: 10,
    gap: 4,
  },
  taskName: {
    fontSize: 14,
    fontWeight: "600",
    color: "#0f172a",
  },
  taskMeta: {
    fontSize: 12,
    color: "#64748b",
  },
  inputBlock: {
    gap: 10,
  },
  errorText: {
    fontSize: 14,
    lineHeight: 20,
    color: "#b91c1c",
  },
  loadingText: {
    fontSize: 14,
    color: "#475569",
  },
});
