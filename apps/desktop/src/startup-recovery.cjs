function startupFailurePresentation(error) {
  const detail = error instanceof Error ? error.stack || error.message : String(error);
  const storageBlocked = /RELATIONAL_STARTUP_GATE_BLOCKED|storage.*migration|schema.*migration/iu.test(detail);
  return {
    type: "error",
    title: "My Mate could not start",
    message: storageBlocked
      ? "The local data upgrade could not finish."
      : "My Mate could not start its local services.",
    detail: storageBlocked
      ? "The app has paused startup. Open the logs to inspect the upgrade failure, then retry."
      : "Retry startup, or open the logs to inspect the problem. Technical details are available below.",
    buttons: ["Retry startup", "Open logs", "Technical details", "Quit"],
    defaultId: 0,
    cancelId: 3,
    noLink: true,
  };
}

async function showStartupRecovery({ error, showMessageBox, openLogs }) {
  const presentation = startupFailurePresentation(error);
  while (true) {
    const { response } = await showMessageBox(presentation);
    if (response === 0) return "retry";
    if (response === 1) {
      const failure = await openLogs();
      if (failure) {
        await showMessageBox({
          type: "error", title: "Could not open logs", message: "The logs folder could not be opened.",
          detail: String(failure), buttons: ["Back"], noLink: true,
        });
      }
    } else if (response === 2) {
      await showMessageBox({
        type: "error", title: "Startup technical details", message: presentation.message,
        detail: error instanceof Error ? error.stack || error.message : String(error),
        buttons: ["Back"], noLink: true,
      });
    } else {
      return "quit";
    }
  }
}

module.exports = { startupFailurePresentation, showStartupRecovery };
