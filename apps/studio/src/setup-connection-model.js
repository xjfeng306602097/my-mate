export const NEW_SETUP_CONNECTION_ID = "__new__";

function officialDeepSeekEndpoint(baseUrl) {
  try { return new URL(baseUrl).hostname.toLowerCase() === "api.deepseek.com"; } catch { return false; }
}

export function setNativeWebSearchMetadata(metadata, enabled, protocol, baseUrl) {
  const error = nativeWebSearchSettingsError({ ...metadata, native_web_search: enabled === true }, protocol, baseUrl);
  if (error) throw new Error(error);
  return { ...metadata, native_web_search: enabled === true };
}

export function nativeWebSearchSettingsError(metadata, protocol, baseUrl) {
  if (metadata.native_web_search !== undefined && typeof metadata.native_web_search !== "boolean") return "Native web search must be enabled or disabled.";
  if (metadata.native_web_search === true && officialDeepSeekEndpoint(baseUrl)) return "DeepSeek's official API does not support native web search, including Responses. Use platform search tools.";
  return metadata.native_web_search === true && protocol !== "openai-responses"
    ? "Native web search requires a Responses endpoint that supports web_search. Disable it before changing protocol." : null;
}

export function nativeWebSearchEditorPatch(editor, enabled) {
  const metadata = JSON.parse(editor.metadataText || "{}");
  return { metadataText: JSON.stringify(setNativeWebSearchMetadata(metadata, enabled, editor.protocol, editor.baseUrl), null, 2) };
}

export function renderNativeWebSearchSetting(editor) {
  let metadata;
  try { metadata = JSON.parse(editor.metadataText || "{}"); } catch { metadata = null; }
  const enabled = metadata?.native_web_search === true;
  const unsupported = officialDeepSeekEndpoint(editor.baseUrl);
  const disabled = !metadata || typeof metadata !== "object" || Array.isArray(metadata) || ((unsupported || editor.protocol !== "openai-responses") && !enabled);
  return `<label class="provider-toggle-field"><span>Native web search</span><input type="checkbox" data-field="connection.nativeWebSearch" ${enabled ? "checked" : ""} ${disabled ? "disabled" : ""} /></label>
    <small class="field-hint">${unsupported ? "DeepSeek's official API does not support native web search, including Responses. This connection uses platform search tools." : "Requires a Responses endpoint and model that support web search. Native search may incur provider charges."}</small>`;
}

export function conversationTargetValue(connectionId, model) {
  return `${encodeURIComponent(connectionId)}|${encodeURIComponent(model)}`;
}

export function parseConversationTargetValue(value) {
  const separator = value.indexOf("|");
  if (separator < 0) return null;
  try {
    return {
      connectionId: decodeURIComponent(value.slice(0, separator)),
      model: decodeURIComponent(value.slice(separator + 1)),
    };
  } catch {
    return null;
  }
}

export function providerModelVerification(connection, model = "") {
  const explicit = Array.isArray(connection?.model_verifications)
    ? connection.model_verifications.find((verification) => verification?.model === model)
    : null;
  if (explicit) return explicit;
  const connectionVerification = connection?.verification;
  if (connectionVerification?.model === null || connectionVerification?.model === undefined || connectionVerification?.model === model) {
    return connectionVerification || null;
  }
  return null;
}

export function hasVerifiedProviderModel(connection) {
  const models = Array.isArray(connection?.models) && connection.models.length
    ? connection.models
    : [connection?.default_model].filter(Boolean);
  return (models.length ? models : [""]).some((model) => providerModelVerification(connection, model)?.status === "verified");
}

export function verifiedConversationTargets(connections) {
  return connections
    .filter((connection) => connection.status === "active" && hasVerifiedProviderModel(connection) && connection.credential_configured === true)
    .flatMap((connection) => {
      const models = connection.models?.length ? connection.models : [connection.default_model].filter(Boolean);
      return models.filter((model) => providerModelVerification(connection, model)?.status === "verified")
        .map((model) => ({ connection, model }));
    });
}

export function canTestProviderConnection(editor, options = {}) {
  return editor?.mode === "edit"
    && editor.credentialConfigured === true
    && options.testing !== true
    && options.saving !== true;
}

export function selectSetupConnection(connections, preferredId = "") {
  const active = (connections || []).filter((connection) => connection.status === "active");
  const preferred = active.find((connection) => connection.connection_id === preferredId);
  return (preferred && preferred.credential_configured !== false ? preferred : null)
    || active.find((connection) => hasVerifiedProviderModel(connection) && connection.credential_configured === true)
    || active.find((connection) => hasVerifiedProviderModel(connection) && connection.credential_configured !== false)
    || active.find((connection) => connection.credential_configured === true)
    || active[0]
    || null;
}

export function providerConnectionSetupState(connections) {
  const all = Array.isArray(connections) ? connections : [];
  const activeConnections = all.filter((connection) => connection.status === "active");
  const verifiedConnections = activeConnections.filter((connection) =>
    hasVerifiedProviderModel(connection) && connection.credential_configured !== false,
  );
  const disabledVerifiedConnections = all.filter((connection) =>
    connection.status === "disabled" &&
    hasVerifiedProviderModel(connection) &&
    connection.credential_configured === true,
  );
  return {
    activeConnections,
    verifiedConnections,
    disabledVerifiedConnections,
  };
}
