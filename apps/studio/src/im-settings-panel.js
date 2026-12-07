const PLATFORM_META = {
  feishu: {
    id: "feishu",
    label: "Feishu (飞书)",
    webhookPath: "/api/im/webhooks/feishu",
    enableLabel: "Enable Feishu (飞书) channel",
    tokenLabel: "Verification Token",
    tokenPlaceholder: "Enter Feishu Verification Token",
    encryptLabel: "Encrypt Key",
    encryptPlaceholder: "Enter Feishu Encrypt Key (optional)",
  },
  wecom: {
    id: "wecom",
    label: "WeCom (企业微信)",
    webhookPath: "/api/im/webhooks/wecom",
    enableLabel: "Enable WeCom (企业微信) channel",
    tokenLabel: "Callback Token",
    tokenPlaceholder: "Enter WeCom Callback Token",
    encryptLabel: "EncodingAESKey",
    encryptPlaceholder: "Enter 43-character EncodingAESKey",
  },
};

const PLATFORM_ORDER = ["feishu", "wecom"];

function emptyChannelStatus(platform) {
  return {
    config: {
      platform,
      enabled: false,
      workspace_id: "default",
      app_id: "",
      has_app_secret: false,
      ...(platform === "wecom" ? { corp_id: "", agent_id: "" } : {}),
      has_verification_token: false,
      has_encrypt_key: false,
      allowed_user_ids: [],
      default_session_mode: "reuse",
      updated_at: "",
    },
    bindings: [],
    active_pairing_codes: 0,
  };
}

function normalizeChannelsResponse(response) {
  const byPlatform = {
    feishu: emptyChannelStatus("feishu"),
    wecom: emptyChannelStatus("wecom"),
  };
  const items = Array.isArray(response?.channels) ? response.channels : [];
  for (const item of items) {
    const platform = item?.config?.platform;
    if (platform === "feishu" || platform === "wecom") {
      byPlatform[platform] = {
        config: { ...emptyChannelStatus(platform).config, ...item.config },
        bindings: Array.isArray(item.bindings) ? item.bindings : [],
        active_pairing_codes: Number(item.active_pairing_codes || 0),
      };
    }
  }
  return {
    channels: byPlatform,
    webhookPaths: {
      feishu: response?.webhook_paths?.feishu || PLATFORM_META.feishu.webhookPath,
      wecom: response?.webhook_paths?.wecom || PLATFORM_META.wecom.webhookPath,
    },
  };
}

export function renderImChannelsSettingsCard() {
  return `<section class="im-settings-card"><div><h3>Enterprise IM channels</h3><p>Connect Feishu (飞书) and WeCom (企业微信) to chat, review approvals, and receive task deliverables.</p></div><button type="button" class="secondary" data-im-settings-open>Manage IM channels</button></section>`;
}

export function installImChannelsSettings({
  request,
  documentRef = globalThis.document,
  navigatorRef = globalThis.navigator,
} = {}) {
  if (typeof request !== "function" || !documentRef) {
    return null;
  }

  let panel = null;
  let activePlatform = "feishu";
  let channels = {
    feishu: emptyChannelStatus("feishu"),
    wecom: emptyChannelStatus("wecom"),
  };
  let webhookPaths = {
    feishu: PLATFORM_META.feishu.webhookPath,
    wecom: PLATFORM_META.wecom.webhookPath,
  };
  let pairingByPlatform = { feishu: null, wecom: null };
  let testResultByPlatform = { feishu: null, wecom: null };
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
  };

  const runAction = (action) => async () => {
    if (busy) return;
    busy = true;
    errorMessage = "";
    setDisabledAll(true);
    try {
      await action();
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
    const response = await request("/api/im/channels");
    const normalized = normalizeChannelsResponse(response);
    channels = normalized.channels;
    webhookPaths = normalized.webhookPaths;
    render();
  }

  function buildTextField({ label, fieldName, value, placeholder }) {
    const wrapper = element("label", label, "im-settings-field");
    const input = element("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = value || "";
    input.placeholder = placeholder || "";
    input.dataset.imField = fieldName;
    wrapper.append(input);
    return { wrapper, input };
  }

  function buildSecretField({ label, fieldName, configured, placeholder }) {
    const wrapper = element("label", "", "im-settings-field");
    const header = element("span", "", "im-secret-label-row");
    header.append(
      element("span", label),
      element(
        "span",
        configured ? "Configured" : "Not set",
        `im-secret-badge ${configured ? "is-set" : "is-empty"}`,
      ),
    );
    const input = element("input");
    input.type = "password";
    input.autocomplete = "new-password";
    input.spellcheck = false;
    // Write-only field: never echo or prefill any secret value.
    input.value = "";
    input.placeholder = configured
      ? "Configured (leave blank to keep existing secret)"
      : placeholder;
    input.dataset.imField = fieldName;
    const hint = element(
      "small",
      "Write-only credential. Saved secrets are never displayed again.",
    );
    wrapper.append(header, input, hint);
    return { wrapper, input };
  }

  function render() {
    if (!panel) return;
    panel.replaceChildren();

    const meta = PLATFORM_META[activePlatform];
    const currentStatus = channels[activePlatform] || emptyChannelStatus(activePlatform);
    const config = currentStatus.config;
    const pairing = pairingByPlatform[activePlatform];
    const testResult = testResultByPlatform[activePlatform];

    const heading = element("div", "", "im-settings-heading");
    heading.append(
      element("h2", "Enterprise IM channels"),
      button("Close", () => panel.close(), "secondary", { imAction: "close" }),
    );
    panel.append(heading);
    panel.append(
      element(
        "p",
        "Connect Feishu (飞书) or WeCom (企业微信) to chat with My Mate, approve high-risk actions, and receive deliverables. Access is deny-by-default until users are paired or allowlisted.",
      ),
    );

    const alertNode = element("p", errorMessage, "error-message");
    alertNode.setAttribute("role", "alert");
    panel.append(alertNode);

    const noticeNode = element("p", noticeMessage, "im-settings-notice");
    noticeNode.setAttribute("role", "status");
    panel.append(noticeNode);

    // Platform tabs
    const tabs = element("div", "", "im-platform-tabs");
    tabs.setAttribute("role", "tablist");
    for (const platformId of PLATFORM_ORDER) {
      const tabMeta = PLATFORM_META[platformId];
      const tabStatus = channels[platformId]?.config;
      const isSelected = platformId === activePlatform;
      const tabBtn = element(
        "button",
        "",
        `im-platform-tab${isSelected ? " is-active" : ""}`,
      );
      tabBtn.type = "button";
      tabBtn.setAttribute("role", "tab");
      tabBtn.setAttribute("aria-selected", isSelected ? "true" : "false");
      tabBtn.dataset.imTab = platformId;
      tabBtn.append(
        element("span", tabMeta.label),
        element(
          "span",
          tabStatus?.enabled ? "Enabled" : "Disabled",
          `im-status-pill ${tabStatus?.enabled ? "is-enabled" : "is-disabled"}`,
        ),
      );
      tabBtn.addEventListener("click", () => {
        if (busy || activePlatform === platformId) return;
        activePlatform = platformId;
        errorMessage = "";
        noticeMessage = "";
        render();
      });
      tabs.append(tabBtn);
    }
    panel.append(tabs);

    // Webhook callback path block
    const webhookPath = webhookPaths[activePlatform] || meta.webhookPath;
    const webhookBox = element("div", "", "im-webhook-box");
    const webhookText = element("div", "", "im-webhook-info");
    webhookText.append(
      element("span", "Webhook callback path", "im-webhook-label"),
      element("code", webhookPath),
    );
    webhookBox.append(
      webhookText,
      button(
        "Copy path",
        async () => {
          if (navigatorRef?.clipboard?.writeText) {
            await navigatorRef.clipboard.writeText(webhookPath);
          }
          noticeMessage = `Copied ${webhookPath}.`;
          render();
        },
        "secondary",
        { imAction: "copy-webhook" },
      ),
    );
    panel.append(webhookBox);

    // Configuration form block
    const formSection = element("section", "", "im-settings-block");
    formSection.append(element("h3", `${meta.label} configuration`));

    const enabledLabel = element("label", "", "im-settings-toggle");
    const enabledInput = element("input");
    enabledInput.type = "checkbox";
    enabledInput.checked = Boolean(config.enabled);
    enabledInput.dataset.imField = "enabled";
    enabledLabel.append(enabledInput, element("strong", meta.enableLabel));
    formSection.append(enabledLabel);

    let appIdField = null;
    let corpIdField = null;
    let agentIdField = null;

    if (activePlatform === "feishu") {
      appIdField = buildTextField({
        label: "App ID",
        fieldName: "app_id",
        value: config.app_id,
        placeholder: "cli_xxxxxxxxxxxxxxxx",
      });
      formSection.append(appIdField.wrapper);
    } else {
      corpIdField = buildTextField({
        label: "Corp ID",
        fieldName: "corp_id",
        value: config.corp_id,
        placeholder: "wwxxxxxxxxxxxxxxxx",
      });
      agentIdField = buildTextField({
        label: "Agent ID",
        fieldName: "agent_id",
        value: config.agent_id,
        placeholder: "1000002",
      });
      formSection.append(corpIdField.wrapper, agentIdField.wrapper);
    }

    const appSecretField = buildSecretField({
      label: "App Secret",
      fieldName: "app_secret",
      configured: Boolean(config.has_app_secret),
      placeholder: activePlatform === "feishu" ? "Enter Feishu App Secret" : "Enter WeCom App Secret",
    });
    const verificationTokenField = buildSecretField({
      label: meta.tokenLabel,
      fieldName: "verification_token",
      configured: Boolean(config.has_verification_token),
      placeholder: meta.tokenPlaceholder,
    });
    const encryptKeyField = buildSecretField({
      label: meta.encryptLabel,
      fieldName: "encrypt_key",
      configured: Boolean(config.has_encrypt_key),
      placeholder: meta.encryptPlaceholder,
    });
    formSection.append(
      appSecretField.wrapper,
      verificationTokenField.wrapper,
      encryptKeyField.wrapper,
    );

    const sessionModeWrapper = element("label", "Default session mode", "im-settings-field");
    const sessionModeSelect = element("select");
    sessionModeSelect.dataset.imField = "default_session_mode";
    const reuseOpt = element("option", "Reuse active session");
    reuseOpt.value = "reuse";
    const perChatOpt = element("option", "Separate session per chat");
    perChatOpt.value = "per_chat";
    sessionModeSelect.append(reuseOpt, perChatOpt);
    sessionModeSelect.value = config.default_session_mode === "per_chat" ? "per_chat" : "reuse";
    sessionModeWrapper.append(sessionModeSelect);
    formSection.append(sessionModeWrapper);

    const allowedUsersField = buildTextField({
      label: "Allowed user IDs (optional, comma-separated)",
      fieldName: "allowed_user_ids",
      value: Array.isArray(config.allowed_user_ids) ? config.allowed_user_ids.join(", ") : "",
      placeholder: activePlatform === "feishu" ? "ou_xxx, ou_yyy" : "zhangsan, lisi",
    });
    formSection.append(allowedUsersField.wrapper);

    const formActions = element("div", "", "im-settings-actions");
    formActions.append(
      button(
        "Save settings",
        async () => {
          const payload = {
            enabled: Boolean(enabledInput.checked),
            default_session_mode: sessionModeSelect.value === "per_chat" ? "per_chat" : "reuse",
            allowed_user_ids: allowedUsersField.input.value
              .split(/[\n,]+/u)
              .map((entry) => entry.trim())
              .filter(Boolean),
          };
          if (appIdField) payload.app_id = appIdField.input.value.trim();
          if (corpIdField) payload.corp_id = corpIdField.input.value.trim();
          if (agentIdField) payload.agent_id = agentIdField.input.value.trim();

          const nextAppSecret = appSecretField.input.value.trim();
          const nextVerificationToken = verificationTokenField.input.value.trim();
          const nextEncryptKey = encryptKeyField.input.value.trim();
          // Clear secret inputs immediately before submitting.
          appSecretField.input.value = "";
          verificationTokenField.input.value = "";
          encryptKeyField.input.value = "";

          if (nextAppSecret) payload.app_secret = nextAppSecret;
          if (nextVerificationToken) payload.verification_token = nextVerificationToken;
          if (nextEncryptKey) payload.encrypt_key = nextEncryptKey;

          const result = await request(`/api/im/channels/${activePlatform}`, {
            method: "PUT",
            body: JSON.stringify(payload),
          });
          if (result?.channel?.config) {
            channels[activePlatform] = {
              config: { ...emptyChannelStatus(activePlatform).config, ...result.channel.config },
              bindings: Array.isArray(result.channel.bindings)
                ? result.channel.bindings
                : currentStatus.bindings,
              active_pairing_codes: Number(result.channel.active_pairing_codes || 0),
            };
          } else {
            await refresh();
          }
          noticeMessage = `Saved ${meta.label} settings.`;
          render();
        },
        "primary",
        { imAction: "save" },
      ),
      button(
        "Test connection",
        async () => {
          const result = await request(`/api/im/channels/${activePlatform}/test`, {
            method: "POST",
          });
          testResultByPlatform[activePlatform] = result;
          noticeMessage = "";
          render();
        },
        "secondary",
        { imAction: "test" },
      ),
    );
    formSection.append(formActions);

    if (testResult) {
      const resultBanner = element(
        "p",
        testResult.message || (testResult.ok ? "Connection verified." : "Connection test failed."),
        `im-test-result ${testResult.ok ? "is-ok" : "is-error"}`,
      );
      resultBanner.dataset.imTestResult = testResult.ok ? "ok" : "error";
      formSection.append(resultBanner);
    }
    panel.append(formSection);

    // One-time pairing block
    const pairingSection = element("section", "", "im-settings-block");
    pairingSection.append(
      element("h3", "Pair an IM user"),
      element(
        "p",
        "Generate a single-use 6-character pairing code (valid for 5 minutes). Ask the user to send /pair <CODE> to the bot.",
      ),
      button(
        "Generate pairing code",
        async () => {
          const result = await request(`/api/im/channels/${activePlatform}/pairing-code`, {
            method: "POST",
          });
          pairingByPlatform[activePlatform] = result?.pairing || null;
          noticeMessage = "One-time pairing code generated.";
          render();
        },
        "secondary",
        { imAction: "pair" },
      ),
    );

    if (pairing?.code) {
      const codeBox = element("div", "", "im-pairing-box");
      const codeOut = element("output", pairing.code, "im-pairing-code");
      codeOut.setAttribute("aria-label", "IM pairing code");
      codeOut.dataset.imPairingCode = pairing.code;
      const expiryLabel = pairing.expires_at
        ? `Expires ${new Date(pairing.expires_at).toLocaleTimeString()}`
        : "Expires in 5 minutes";
      codeBox.append(
        codeOut,
        element("small", `${expiryLabel} · Send "/pair ${pairing.code}" or "${pairing.code}" to the bot.`),
      );
      pairingSection.append(codeBox);
    }
    panel.append(pairingSection);

    // Paired users block
    const bindingsSection = element("section", "", "im-settings-block");
    const bindingsHeader = element("div", "", "im-bindings-header");
    bindingsHeader.append(
      element("h3", "Paired users"),
      button("Refresh", refresh, "secondary", { imAction: "refresh" }),
    );
    bindingsSection.append(bindingsHeader);

    const bindings = Array.isArray(currentStatus.bindings) ? currentStatus.bindings : [];
    if (bindings.length === 0) {
      bindingsSection.append(element("p", "No paired users yet."));
    } else {
      for (const binding of bindings) {
        const row = element("div", "", "im-binding-row");
        row.dataset.imBindingUser = binding.external_user_id;
        const info = element("div", "", "im-binding-info");
        info.append(
          element("strong", binding.display_name || binding.external_user_id),
          element(
            "small",
            binding.active_session_id
              ? `${binding.external_user_id} · Session ${binding.active_session_id}`
              : binding.external_user_id,
          ),
        );
        row.append(
          info,
          button(
            "Revoke",
            async () => {
              const encoded = encodeURIComponent(binding.external_user_id);
              const result = await request(
                `/api/im/channels/${activePlatform}/bindings/${encoded}`,
                { method: "DELETE" },
              );
              if (result?.channel?.config) {
                channels[activePlatform] = {
                  config: { ...emptyChannelStatus(activePlatform).config, ...result.channel.config },
                  bindings: Array.isArray(result.channel.bindings) ? result.channel.bindings : [],
                  active_pairing_codes: Number(result.channel.active_pairing_codes || 0),
                };
              } else {
                await refresh();
              }
              noticeMessage = `Revoked access for ${binding.display_name || binding.external_user_id}.`;
              render();
            },
            "secondary",
            { imRevoke: binding.external_user_id },
          ),
        );
        bindingsSection.append(row);
      }
    }
    panel.append(bindingsSection);
  }

  async function open() {
    if (panel?.open) return;
    if (!panel) {
      panel = element("dialog", "", "im-settings-panel");
      panel.setAttribute("aria-label", "Enterprise IM channels settings");
    }
    if (!panel.isConnected) documentRef.body.append(panel);
    errorMessage = "";
    noticeMessage = "";
    panel.replaceChildren(element("p", "Loading enterprise IM settings…"));
    if (typeof panel.showModal === "function") panel.showModal();
    try {
      await refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error || "Failed to load IM channels.");
      const heading = element("div", "", "im-settings-heading");
      heading.append(
        element("h2", "Enterprise IM Channels"),
        button("Close", () => panel.close(), "secondary", { imAction: "close" }),
      );
      const alertNode = element("p", message, "error-message");
      alertNode.setAttribute("role", "alert");
      const actions = element("div", "", "im-settings-actions");
      actions.append(
        button("Retry", refresh, "primary", { imAction: "retry" }),
        button("Close", () => panel.close(), "secondary", { imAction: "close" }),
      );
      panel.replaceChildren(heading, alertNode, actions);
    }
  }

  const handleDocumentClick = async (event) => {
    const trigger = event?.target?.closest?.("[data-im-settings-open]");
    if (!trigger) return;
    await open();
  };

  documentRef.addEventListener("click", handleDocumentClick);

  return {
    open,
    close: () => panel?.close?.(),
    refresh,
    getPanel: () => panel,
    getActivePlatform: () => activePlatform,
    destroy: () => {
      documentRef.removeEventListener("click", handleDocumentClick);
      panel?.remove?.();
      panel = null;
    },
  };
}
