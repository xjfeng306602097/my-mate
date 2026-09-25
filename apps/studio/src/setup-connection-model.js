export const NEW_SETUP_CONNECTION_ID = "__new__";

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
    || active.find((connection) => connection.verification?.status === "verified" && connection.credential_configured === true)
    || active.find((connection) => connection.verification?.status === "verified" && connection.credential_configured !== false)
    || active.find((connection) => connection.credential_configured === true)
    || active[0]
    || null;
}

export function providerConnectionSetupState(connections) {
  const all = Array.isArray(connections) ? connections : [];
  const activeConnections = all.filter((connection) => connection.status === "active");
  const verifiedConnections = activeConnections.filter((connection) =>
    connection.verification?.status === "verified" && connection.credential_configured !== false,
  );
  const disabledVerifiedConnections = all.filter((connection) =>
    connection.status === "disabled" &&
    connection.verification?.status === "verified" &&
    connection.credential_configured === true,
  );
  return {
    activeConnections,
    verifiedConnections,
    disabledVerifiedConnections,
  };
}
