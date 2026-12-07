export function conversationHandoff(detail, target) {
  const session = detail?.session;
  const metadata = session?.metadata;
  const nextConnection = target?.connection?.connection_id;
  const fromConnection = metadata?.conversation_provider_connection_id || session?.provider_connection_id;
  const fromModel = metadata?.conversation_model || session?.model;
  if (!fromConnection || !fromModel || !nextConnection || !target.model ||
    (fromConnection === nextConnection && fromModel === target.model)) return null;
  const constraints = metadata?.constraints_summary || detail?.mission_spec?.constraints_summary || "";
  const dagSteps = (detail.agent_dag?.nodes || []).filter(node => node.status === "completed")
    .map(node => node.name || node.node_id);
  const toolSteps = (detail.conversation_actions || []).filter(action => action.status === "succeeded")
    .map(action => action.tool_name?.replaceAll("_", " "));
  const outputs = (detail.artifacts || []).map(item => item.name || item.artifact_id)
    .concat((detail.agent_dag_artifacts || []).map(item => item.name || item.title || item.artifact_id))
    .concat((detail.workspace_change_set?.changes || []).map(item => item.relative_path));
  return {
    from: fromModel,
    to: target.displayModel || target.model,
    constraints: typeof constraints === "string" ? constraints.trim() : "",
    completed: [...new Set([...dagSteps, ...toolSteps].filter(Boolean))],
    outputs: [...new Set(outputs.filter(Boolean))],
  };
}
