export function steeringTarget(active, selected, mode) {
  return mode === "steer" && active ? { connection: { connection_id: active.providerConnectionId }, model: active.model } : selected;
}

export function queueControlError(payload) {
  return Object.assign(new Error(payload.message), { code: payload.code });
}

export function queueAfterSyncError(queue, error) {
  return queue.map(item => item.server_accepted || item.delivery_state === "recovery_required" ? item : {
    ...item, delivery_state: "pending_acceptance", last_error: error.message || "Not yet confirmed by the server.",
  });
}

export function updateConversationSendButtons(document, disabled) {
  for (const action of ["orchestrator-send-message", "orchestrator-steer-message"]) {
    const button = document.querySelector(`[data-action="${action}"]`);
    if (button) button.disabled = disabled;
  }
}

export function createQueuedConversationMessage(content, target, mode, active) {
  return {
    queue_id: globalThis.crypto.randomUUID(), request_id: globalThis.crypto.randomUUID(), content: content.trim(),
    queued_at: new Date().toISOString(), provider_connection_id: target?.connection?.connection_id || "", model: target?.model || "",
    delivery_state: "pending_acceptance",
    ...(mode === "steer" ? { mode, target_request_id: active?.requestId } : {}),
  };
}

export function settleQueuedSend(state, requests, payload, sessionId) {
  const pending = requests.get(payload.request_id);
  if (pending?.sessionId !== sessionId) return;
  requests.delete(payload.request_id);
  if (state.conversationStream?.requestId === payload.request_id && state.conversationStream.sessionId === sessionId) {
    state.conversationStream = null;
    state.planning = false;
  }
  pending.resolve(payload);
}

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
    let response;
    try { response = await control({
      type: "conversation.enqueue", request_id: pending.request_id, content: pending.content,
      provider_connection_id: pending.provider_connection_id, model: pending.model,
      ...(pending.mode === "steer" ? { mode: "steer", target_request_id: pending.target_request_id } : {}),
      ...(pending.target_artifact_id ? { target_artifact_id: pending.target_artifact_id } : {}),
    }); } catch (error) {
      if (pending.mode !== "steer" || error?.code !== "steering_target_inactive") throw error;
      writeQueue(readQueue().map(item => item.request_id === pending.request_id
        ? { ...item, delivery_state: "recovery_required", error: error.message } : item));
      continue;
    }
    const accepted = response.items?.find((item) => item.request_id === pending.request_id);
    // A terminal/cancelled id is acknowledged separately even though absent from pending items.
    const current = readQueue().filter((item) => item.request_id !== pending.request_id);
    writeQueue(accepted ? [...current, accepted] : current);
    applySnapshot(response.items);
  }
}
