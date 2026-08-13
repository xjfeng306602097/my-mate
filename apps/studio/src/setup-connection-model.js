export const NEW_SETUP_CONNECTION_ID = "__new__";

export function canTestProviderConnection(editor, options = {}) {
  return editor?.mode === "edit"
    && editor.credentialConfigured === true
    && options.testing !== true
    && options.saving !== true;
}

export function selectSetupConnection(connections, preferredId = "") {
  const active = (connections || []).filter((connection) => connection.status === "active");
  return active.find((connection) => connection.connection_id === preferredId)
    || active.find((connection) => connection.verification?.status === "verified")
    || active[0]
    || null;
}
