export async function sendQueueControl(sessionId, payload, openSocket, controls) {
  const socket = await openSocket(sessionId);
  const controlId = globalThis.crypto.randomUUID();
  return await new Promise((resolve, reject) => {
    const timeout = globalThis.setTimeout(() => {
      controls.delete(controlId);
      reject(new Error("Server queue confirmation timed out. The message remains pending confirmation."));
    }, 8_000);
    controls.set(controlId, {
      sessionId,
      resolve: (value) => { globalThis.clearTimeout(timeout); resolve(value); },
      reject: (error) => { globalThis.clearTimeout(timeout); reject(error); },
    });
    try { socket.send(JSON.stringify({ ...payload, control_id: controlId })); }
    catch (error) {
      globalThis.clearTimeout(timeout);
      controls.delete(controlId);
      reject(error);
    }
  });
}


export async function synchronizeQueue({ control, applySnapshot, readQueue, writeQueue }) {
  // Reconcile first. A lost acceptance response must not erase or resend a known item.
  const snapshot = await control({ type: "conversation.queue" });
  applySnapshot(snapshot.items);
  while (true) {
    const pending = readQueue().find((item) => !item.server_accepted && item.delivery_state !== "recovery_required");
    if (!pending) break;
    // Keep the original request id and exact Provider/model when migrating saved items.
    const response = await control({
      type: "conversation.enqueue", request_id: pending.request_id, content: pending.content,
      provider_connection_id: pending.provider_connection_id, model: pending.model,
      ...(pending.target_artifact_id ? { target_artifact_id: pending.target_artifact_id } : {}),
    });
    const accepted = response.items?.find((item) => item.request_id === pending.request_id);
    // A terminal/cancelled id is acknowledged separately even though absent from pending items.
    const current = readQueue().filter((item) => item.request_id !== pending.request_id);
    writeQueue(accepted ? [...current, accepted] : current);
    applySnapshot(response.items);
  }
}
