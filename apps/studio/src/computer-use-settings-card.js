const PLATFORM_LABELS = {
  win32: "Windows (win32)",
  darwin: "macOS (darwin)",
  linux: "Linux (linux)",
};

const INSTALL_HINTS = {
  win32: "Install vercel-labs/agent-desktop (agent-desktop.exe) on PATH or set MY_MATE_AGENT_DESKTOP_BIN. Zero Python required.",
  darwin: "Install vercel-labs/agent-desktop into /opt/homebrew/bin or ~/.local/bin, or set MY_MATE_AGENT_DESKTOP_BIN. Zero Python required.",
  linux: "Install vercel-labs/agent-desktop into ~/.local/bin or /usr/local/bin, or set MY_MATE_AGENT_DESKTOP_BIN. Zero Python required.",
};

function defaultStatus() {
  return {
    ready: false,
    engine: "agent-desktop",
    platform: "unknown",
    binary_path: null,
    requires_python: false,
    global_consent: false,
    active_lock_session_id: null,
    detail: "",
  };
}

function normalizeStatus(raw) {
  const fallback = defaultStatus();
  if (!raw || typeof raw !== "object") return fallback;
  return {
    ready: Boolean(raw.ready),
    engine: typeof raw.engine === "string" && raw.engine.trim() ? raw.engine.trim() : fallback.engine,
    platform: typeof raw.platform === "string" && raw.platform.trim() ? raw.platform.trim() : fallback.platform,
    binary_path: typeof raw.binary_path === "string" && raw.binary_path.trim() ? raw.binary_path.trim() : null,
    requires_python: raw.requires_python === true,
    global_consent: Boolean(raw.global_consent),
    active_lock_session_id:
      typeof raw.active_lock_session_id === "string" && raw.active_lock_session_id.trim()
        ? raw.active_lock_session_id.trim()
        : null,
    detail: typeof raw.detail === "string" ? raw.detail.trim() : "",
  };
}

function formatPlatform(platform) {
  return Object.hasOwn(PLATFORM_LABELS, platform) ? PLATFORM_LABELS[platform] : platform;
}

function installHintForPlatform(platform) {
  return Object.hasOwn(INSTALL_HINTS, platform)
    ? INSTALL_HINTS[platform]
    : "Install vercel-labs/agent-desktop on PATH or set MY_MATE_AGENT_DESKTOP_BIN. Zero Python required.";
}

export function renderComputerUseSettingsCard() {
  return `<section class="computer-use-settings-card"><div><h3>Computer Use (Zero-Python Desktop Control)</h3><p>Control native desktop applications via agent-desktop without Python. Manage global desktop consent and exclusive session locks.</p></div><button type="button" class="secondary" data-computer-use-open>Manage Computer Use</button></section>`;
}

export function installComputerUseSettings({
  request,
  documentRef = globalThis.document,
} = {}) {
  if (typeof request !== "function" || !documentRef) {
    return null;
  }

  let panel = null;
  let status = defaultStatus();
  let noticeMessage = "";
  let errorMessage = "";
  let busy = false;

  const element = (tag, text, className) => {
    const node = documentRef.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };

  const setDisabledAll = (disabled) => {
    if (!panel) return;
    for (const btn of panel.querySelectorAll("button")) {
      btn.disabled = disabled;
    }
    for (const input of panel.querySelectorAll("input")) {
      input.disabled = disabled;
    }
  };

  const runAction = (action) => async (...args) => {
    if (busy) return;
    busy = true;
    errorMessage = "";
    setDisabledAll(true);
    try {
      await action(...args);
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error || "Operation failed.");
      noticeMessage = "";
      render();
    } finally {
      busy = false;
      setDisabledAll(false);
    }
  };

  const button = (text, action, className = "secondary", dataset = null) => {
    const node = element("button", text, className);
    node.type = "button";
    if (dataset) {
      for (const [key, value] of Object.entries(dataset)) {
        node.dataset[key] = value;
      }
    }
    node.addEventListener("click", runAction(action));
    return node;
  };

  async function refresh() {
    const response = await request("/api/computer-use/status");
    status = normalizeStatus(response);
    render();
  }

  function render() {
    if (!panel) return;
    panel.replaceChildren();

    const heading = element("div", "", "computer-use-settings-heading");
    heading.append(
      element("h2", "Computer Use"),
      button("Close", () => panel.close(), "secondary", { computerUseAction: "close" }),
    );
    panel.append(heading);
    panel.append(
      element(
        "p",
        "Native desktop automation powered by agent-desktop (Zero Python). Grant global consent before agents can observe or interact with desktop windows.",
      ),
    );

    const alertNode = element("p", errorMessage, "error-message");
    alertNode.setAttribute("role", "alert");
    panel.append(alertNode);

    const noticeNode = element("p", noticeMessage, "computer-use-settings-notice");
    noticeNode.setAttribute("role", "status");
    panel.append(noticeNode);

    // Engine & binary readiness block
    const runtimeSection = element("section", "", "computer-use-settings-block");
    const runtimeHeader = element("div", "", "computer-use-status-header");
    const readinessBadge = element(
      "span",
      status.ready ? "Binary ready" : "Binary not found",
      `computer-use-badge ${status.ready ? "is-ready" : "is-missing"}`,
    );
    readinessBadge.dataset.computerUseReadiness = status.ready ? "ready" : "missing";
    runtimeHeader.append(element("h3", "Runtime & Binary Readiness"), readinessBadge);
    runtimeSection.append(runtimeHeader);

    const metaList = element("div", "", "computer-use-meta-grid");
    const engineRow = element("div", "", "computer-use-meta-row");
    const zeroPythonBadge = element(
      "span",
      status.requires_python ? "Python required" : "Zero Python",
      "computer-use-pill",
    );
    zeroPythonBadge.dataset.computerUseZeroPython = status.requires_python ? "false" : "true";
    engineRow.append(
      element("span", "Engine", "computer-use-meta-label"),
      element("strong", status.engine, "computer-use-meta-value"),
      zeroPythonBadge,
    );

    const platformRow = element("div", "", "computer-use-meta-row");
    const platformValue = element("strong", formatPlatform(status.platform), "computer-use-meta-value");
    platformValue.dataset.computerUsePlatform = status.platform;
    platformRow.append(element("span", "Platform", "computer-use-meta-label"), platformValue);
    metaList.append(engineRow, platformRow);

    if (status.binary_path) {
      const binaryRow = element("div", "", "computer-use-meta-row");
      const binaryCode = element("code", status.binary_path);
      binaryCode.dataset.computerUseBinaryPath = status.binary_path;
      binaryRow.append(element("span", "Binary path", "computer-use-meta-label"), binaryCode);
      metaList.append(binaryRow);
    }
    runtimeSection.append(metaList);

    if (status.detail) {
      runtimeSection.append(element("p", status.detail, "computer-use-detail"));
    }

    if (!status.ready) {
      const hintBox = element("div", "", "computer-use-install-hint");
      hintBox.dataset.computerUseInstallHint = "true";
      hintBox.append(
        element("p", installHintForPlatform(status.platform)),
        element("code", "cargo install --git https://github.com/vercel-labs/agent-desktop"),
      );
      runtimeSection.append(hintBox);
    }

    const runtimeActions = element("div", "", "computer-use-settings-actions");
    runtimeActions.append(
      button("Recheck status", refresh, "secondary", { computerUseAction: "refresh" }),
    );
    runtimeSection.append(runtimeActions);
    panel.append(runtimeSection);

    // Global consent block
    const consentSection = element("section", "", "computer-use-settings-block");
    consentSection.append(element("h3", "Global Consent"));

    const consentLabel = element("label", "", "computer-use-consent-toggle");
    const consentCheckbox = element("input");
    consentCheckbox.type = "checkbox";
    consentCheckbox.checked = Boolean(status.global_consent);
    consentCheckbox.dataset.computerUseField = "global_consent";
    consentCheckbox.addEventListener(
      "change",
      runAction(async () => {
        const nextGranted = Boolean(consentCheckbox.checked);
        const updated = await request("/api/computer-use/consent", {
          method: "PUT",
          body: JSON.stringify({ granted: nextGranted }),
        });
        status = normalizeStatus(updated);
        noticeMessage = status.global_consent
          ? "Global Computer Use consent granted."
          : "Global Computer Use consent revoked.";
        render();
      }),
    );
    consentLabel.append(
      consentCheckbox,
      element("strong", "Enable global desktop control consent"),
    );
    consentSection.append(consentLabel);

    const securityNote = element("div", "", "computer-use-security-note");
    securityNote.dataset.computerUseSecurityNote = "true";
    securityNote.append(
      element("strong", "Security model: Headless semantic actions vs. headed: true physical input"),
      element(
        "p",
        "By default, Computer Use permits only headless semantic accessibility actions (snapshot, click, set-value, toggle, select, clear, scroll) addressed by scoped element refs (@scope:eN) without hijacking your cursor or focus.",
      ),
      element(
        "p",
        "Physical foreground input commands (type, right-click, double-click, drag, focus-window) are blocked unless an action explicitly opts in with headed: true. You can revoke global consent here at any time.",
      ),
    );
    consentSection.append(securityNote);
    panel.append(consentSection);

    // Exclusive session lock block
    const lockSection = element("section", "", "computer-use-settings-block");
    const lockHeader = element("div", "", "computer-use-status-header");
    const isLocked = Boolean(status.active_lock_session_id);
    const lockBadge = element(
      "span",
      isLocked ? "Locked" : "Unlocked",
      `computer-use-badge ${isLocked ? "is-locked" : "is-unlocked"}`,
    );
    lockBadge.dataset.computerUseLockState = isLocked ? "locked" : "unlocked";
    lockHeader.append(element("h3", "Exclusive Session Lock"), lockBadge);
    lockSection.append(lockHeader);

    if (isLocked) {
      const lockedSessionId = status.active_lock_session_id;
      const lockInfo = element("div", "", "computer-use-lock-row");
      const sessionCode = element("code", lockedSessionId);
      sessionCode.dataset.computerUseLockSession = lockedSessionId;
      lockInfo.append(
        element("span", "Held by session: "),
        sessionCode,
      );
      lockSection.append(
        lockInfo,
        button(
          "Release Lock",
          async () => {
            const result = await request("/api/computer-use/release-lock", {
              method: "POST",
              body: JSON.stringify({ session_id: lockedSessionId }),
            });
            if (result?.status && typeof result.status === "object") {
              status = normalizeStatus(result.status);
            } else {
              await refresh();
              return;
            }
            noticeMessage = `Released desktop control lock for session ${lockedSessionId}.`;
            render();
          },
          "secondary",
          { computerUseAction: "release-lock" },
        ),
      );
    } else {
      lockSection.append(
        element(
          "p",
          "No session currently holds the exclusive desktop control lock. Only one session may control the desktop at a time.",
        ),
      );
    }
    panel.append(lockSection);
  }

  async function open() {
    if (panel?.open) return;
    if (!panel) {
      panel = element("dialog", "", "computer-use-settings-panel");
      panel.setAttribute("aria-label", "Computer Use settings");
    }
    if (!panel.isConnected) documentRef.body.append(panel);
    errorMessage = "";
    noticeMessage = "";
    panel.replaceChildren(element("p", "Loading Computer Use status…"));
    if (typeof panel.showModal === "function") panel.showModal();
    try {
      await refresh();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error || "Failed to load Computer Use status.");
      const heading = element("div", "", "computer-use-settings-heading");
      heading.append(
        element("h2", "Computer Use"),
        button("Close", () => panel.close(), "secondary", { computerUseAction: "close" }),
      );
      const alertNode = element("p", message, "error-message");
      alertNode.setAttribute("role", "alert");
      const actions = element("div", "", "computer-use-settings-actions");
      actions.append(
        button("Retry", refresh, "primary", { computerUseAction: "retry" }),
        button("Close", () => panel.close(), "secondary", { computerUseAction: "close" }),
      );
      panel.replaceChildren(heading, alertNode, actions);
    }
  }

  const handleDocumentClick = async (event) => {
    const trigger = event?.target?.closest?.("[data-computer-use-open]");
    if (!trigger) return;
    await open();
  };

  documentRef.addEventListener("click", handleDocumentClick);

  return {
    open,
    close: () => panel?.close?.(),
    refresh,
    getPanel: () => panel,
    getStatus: () => ({ ...status }),
    destroy: () => {
      documentRef.removeEventListener("click", handleDocumentClick);
      panel?.remove?.();
      panel = null;
    },
  };
}
