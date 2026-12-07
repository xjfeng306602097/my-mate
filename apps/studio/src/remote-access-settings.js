const TUNNEL_STATUS_LABELS = {
  stopped: "Stopped",
  starting: "Starting",
  running: "Running",
  error: "Error",
};

const CLOUDFLARED_DOWNLOAD_URL = "https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/";

export function renderRemoteAccessSettings({ desktopHost }) {
  if (!desktopHost?.remote?.control) return "";
  return `<section class="remote-access-settings-card"><div><h3>Phone access</h3><p>Continue this computer’s conversations from a paired phone.</p></div><button class="secondary" data-remote-open>Manage phone access</button></section>`;
}

export function installRemoteAccessSettings(desktopHost) {
  if (!desktopHost?.remote?.control) return;
  let panel = null, status = null, busy = false;
  const element = (tag, text, className) => { const node = document.createElement(tag); if (text) node.textContent = text; if (className) node.className = className; return node; };
  const control = request => desktopHost.remote.control(request);
  const command = action => async () => {
    if (busy) return;
    busy = true;
    const alertNode = panel.querySelector("[role=alert]");
    if (alertNode) alertNode.textContent = "";
    for (const btn of panel.querySelectorAll("button")) btn.disabled = true;
    try { await action(); }
    catch (error) {
      const currentAlert = panel.querySelector("[role=alert]");
      if (currentAlert) currentAlert.textContent = error.message;
    }
    finally {
      busy = false;
      for (const btn of panel.querySelectorAll("button")) {
        btn.disabled = btn.dataset.tunnelDisabled === "true";
      }
    }
  };
  const button = (text, action, className = "secondary", disabled = false) => {
    const node = element("button", text, className);
    node.type = "button";
    if (disabled) {
      node.disabled = true;
      node.dataset.tunnelDisabled = "true";
    }
    node.addEventListener("click", command(action));
    return node;
  };

  function renderTunnelSection(tunnel) {
    const section = element("section", "", "remote-settings-block remote-tunnel-section");
    const stateKey = Object.hasOwn(TUNNEL_STATUS_LABELS, tunnel.state) ? tunnel.state : "stopped";
    const isActive = stateKey === "running" || stateKey === "starting";
    const binaryMissing = tunnel.binaryAvailable === false;

    const header = element("div", "", "remote-tunnel-header");
    header.append(
      element("h3", "One-click Cloudflare Tunnel"),
      element("span", TUNNEL_STATUS_LABELS[stateKey], `remote-tunnel-badge is-${stateKey}`),
    );
    section.append(header);
    section.append(element("p", "Expose this computer over HTTPS without port forwarding so your phone can connect on any network."));

    if (binaryMissing) {
      const missing = element("div", "", "remote-tunnel-missing");
      missing.append(
        element("p", "cloudflared was not detected on this computer. Install cloudflared to enable managed tunnels."),
        element("code", "winget install Cloudflare.cloudflared  # Windows\nbrew install cloudflared               # macOS"),
      );
      const downloadRow = element("div", "", "remote-tunnel-actions");
      const download = element("a", "Download cloudflared");
      download.href = CLOUDFLARED_DOWNLOAD_URL;
      download.target = "_blank";
      download.rel = "noopener noreferrer";
      downloadRow.append(
        download,
        button("Recheck cloudflared", async () => { status = await control({ action: "status" }); render(); }),
      );
      missing.append(downloadRow);
      section.append(missing);
    } else if (tunnel.binaryAvailable === true) {
      const modeText = stateKey === "running"
        ? (tunnel.mode === "named" ? "Named Tunnel active (fixed domain)." : "Quick Tunnel active (temporary trycloudflare.com URL).")
        : stateKey === "starting"
          ? "Starting cloudflared tunnel…"
          : "cloudflared detected and ready.";
      section.append(element("p", modeText, "remote-tunnel-meta"));
    }

    if (typeof tunnel.publicOrigin === "string" && /^https:\/\//iu.test(tunnel.publicOrigin)) {
      const originBox = element("div", "", "remote-tunnel-origin");
      const link = element("a", tunnel.publicOrigin);
      link.href = tunnel.publicOrigin;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      originBox.append(
        link,
        button("Copy URL", () => navigator.clipboard.writeText(tunnel.publicOrigin)),
      );
      section.append(originBox);
    }

    if (tunnel.lastError) {
      section.append(element("p", tunnel.lastError, "remote-tunnel-error"));
    }

    const actions = element("div", "", "remote-tunnel-actions");
    const quickLabel = isActive && tunnel.mode === "quick" ? "Restart Quick Tunnel" : "Quick Tunnel";
    const quickButton = button(quickLabel, async () => {
      const result = await control({ action: "tunnel-start-quick" });
      status = result;
      if (result?.qr) {
        render(result);
        return;
      }
      if (status.enabled && status.publicOrigin) {
        try {
          const qrResult = await control({ action: "qr-https" });
          status = qrResult;
          render(qrResult);
          return;
        } catch (qrError) {
          render();
          const currentAlert = panel.querySelector("[role=alert]");
          if (currentAlert) currentAlert.textContent = qrError.message;
          return;
        }
      }
      render();
    }, isActive ? "secondary" : "primary", binaryMissing);
    quickButton.dataset.tunnelAction = "quick";
    actions.append(quickButton);

    if (isActive) {
      const stopButton = button("Stop Tunnel", async () => {
        status = await control({ action: "tunnel-stop" });
        render();
      }, "secondary");
      stopButton.dataset.tunnelAction = "stop";
      actions.append(stopButton);
    }
    section.append(actions);

    const namedDetails = element("details", "", "remote-tunnel-named");
    if (tunnel.mode === "named") namedDetails.open = true;
    namedDetails.append(
      element("summary", "Fixed Domain (Named Tunnel)"),
      element("p", "Connect your own Cloudflare domain for a permanent HTTPS address. Paste the tunnel token or the cloudflared install command."),
    );

    const domainField = element("label", "Fixed HTTPS hostname", "remote-settings-field");
    const domainInput = element("input");
    domainInput.type = "url";
    domainInput.autocomplete = "off";
    domainInput.placeholder = "https://phone.example.com";
    const suggestedNamedOrigin = tunnel.mode === "named" && tunnel.publicOrigin
      ? tunnel.publicOrigin
      : (status.publicOrigin && !status.publicOrigin.endsWith(".trycloudflare.com") ? status.publicOrigin : "");
    domainInput.value = suggestedNamedOrigin;
    domainField.append(domainInput);

    const tokenField = element("label", "Tunnel token (or cloudflared install command)", "remote-settings-field");
    const tokenInput = element("input");
    tokenInput.type = "password";
    tokenInput.autocomplete = "off";
    tokenInput.spellcheck = false;
    tokenInput.placeholder = "eyJ... or cloudflared service install <token>";
    tokenInput.value = "";
    tokenField.append(tokenInput, element("small", "Passed via environment variable only and never shown again after saving."));

    const namedButton = button("Start Named Tunnel", async () => {
      const publicOrigin = domainInput.value.trim();
      const token = tokenInput.value;
      if (!publicOrigin) throw new Error("Enter your fixed https:// hostname before starting a Named Tunnel.");
      if (!token.trim()) throw new Error("Paste your Cloudflare Tunnel token or install command.");
      tokenInput.value = "";
      const result = await control({ action: "tunnel-start-named", token, publicOrigin });
      status = result;
      render(result?.qr ? result : undefined);
    }, isActive && tunnel.mode === "named" ? "secondary" : "primary", binaryMissing);
    namedButton.dataset.tunnelAction = "named";

    namedDetails.append(domainField, tokenField, namedButton);
    section.append(namedDetails);
    return section;
  }

  function render(pairing) {
    panel.replaceChildren();
    const heading = element("div", "", "remote-settings-heading");
    heading.append(element("h2", "Phone access"), button("Close", () => panel.close())); panel.append(heading);
    panel.append(element("p", "Pair your phone to continue conversations, review actions, and stop tasks. Models and tools run on this computer."));
    const alert = element("p", "", "error-message"); alert.setAttribute("role", "alert"); panel.append(alert);
    if (status.publicOrigin || status.phoneLinkAvailable || status.lanAddresses?.length) {
      const scan = element("section", "", "remote-settings-block");
      scan.append(element("h3", "Connect phone"), element("p", "Open My Mate on Android, scan the QR code, then confirm on this computer."));
      if (status.enabled && status.publicOrigin) scan.append(button("Show public HTTPS QR", async () => {
        status = await control({ action: "qr-https" }); render(status);
      }, "primary"));
      if (status.lanAddresses?.length) {
        const label = element("label", "Computer address on Wi-Fi", "remote-settings-field");
        const select = element("select");
        for (const { name, address } of status.lanAddresses) {
          const option = element("option", `${name} · ${address}`); option.value = address; select.append(option);
        }
        const preferred = status.lanAddress || status.lanAddresses.find(item => /wi-fi|wlan/i.test(item.name))?.address;
        if (preferred && status.lanAddresses.some(item => item.address === preferred)) select.value = preferred;
        label.append(select); scan.append(label);
        scan.append(button("Show same Wi-Fi QR", async () => {
          status = await control({ action: "qr-lan", address: select.value }); render(status);
        }, status.enabled && status.publicOrigin ? "secondary" : "primary"));
      }
      if (status.phoneLinkAvailable) scan.append(button("Show remote pairing QR", async () => { status = await control({ action: "qr" }); render(status); }));
      if (pairing?.qr) {
        const qr = element("img"); qr.src = pairing.qr; qr.alt = "One-time My Mate pairing QR code";
        qr.width = 240; qr.height = 240;
        if (pairing.qrMode === "lan") scan.append(element("p", `Phone must reach ${status.lanAddress}:${status.lanPort} on this Wi-Fi network.`));
        if (pairing.qrMode === "https") scan.append(element("p", `Public HTTPS verified for ${status.publicOrigin}. The phone can scan on mobile data or another Wi-Fi.`));
        scan.append(qr, element("small", `Expires ${new Date(pairing.expiresAt).toLocaleTimeString()}`));
      }
      panel.append(scan);
    }
    if (status.tunnel && typeof status.tunnel === "object") {
      panel.append(renderTunnelSection(status.tunnel));
    }
    const enabled = element("label", "", "remote-settings-toggle");
    const toggle = element("input"); toggle.type = "checkbox"; toggle.checked = status.enabled;
    enabled.append(toggle, element("strong", "Allow paired phones")); panel.append(enabled);
    const originLabel = element("label", "Phone HTTPS address", "remote-settings-field");
    const origin = element("input"); origin.type = "url"; origin.placeholder = "https://phone.example.com"; origin.value = status.publicOrigin || ""; originLabel.append(origin); panel.append(originLabel);
    panel.append(button("Save access settings", async () => {
      status = await control({ action: "configure", enabled: toggle.checked, publicOrigin: origin.value }); render();
    }, "primary"));
    if (status.enabled) {
      panel.append(element("p", "Closing the Desktop window keeps My Mate running in the system tray. Use the tray menu to quit and stop tasks.", "remote-settings-note"));
      const tunnel = element("details", "", "remote-settings-block");
      tunnel.append(element("summary", "Set up Cloudflare Tunnel"), element("p", "In Cloudflare, add a public hostname to a named tunnel with HTTP as the service type. Set the service URL to this computer’s phone access address."),
        element("code", status.localUrl), button("Copy tunnel service URL", () => navigator.clipboard.writeText(status.localUrl)),
        element("p", "Run the tunnel connector on this computer. Save the public HTTPS address above, then select Show public HTTPS QR to verify the tunnel and pair a phone."));
      panel.append(tunnel);
      const network = element("details", "", "remote-settings-block");
      network.append(element("summary", "Connect over Tailscale"), element("p", "Connect the PC and phone to your Tailscale network. Run this command on the PC, then save the HTTPS address that Tailscale reports. Check existing Serve routes before changing them."));
      const copy = element("code", status.serveCommand); network.append(copy);
      network.append(button("Copy command", () => navigator.clipboard.writeText(status.serveCommand)));
      if (status.publicOrigin) {
        const link = element("a", status.publicOrigin); link.href = status.publicOrigin; link.target = "_blank"; link.rel = "noopener noreferrer"; network.append(link);
      } else network.append(element("p", "A local test address is available below. Remote access needs the HTTPS address above."));
      const local = element("a", `Local preview: ${status.localUrl}`); local.href = status.localUrl; local.target = "_blank"; local.rel = "noopener noreferrer"; network.append(local); panel.append(network);
      const pairingBlock = element("section", "", "remote-settings-block"); pairingBlock.append(element("h3", "Pair a phone"), element("p", "Generate a code when your phone is ready. The code works once and expires after five minutes."));
      pairingBlock.append(button("Generate pairing code", async () => { const result = await control({ action: "pair" }); render(result); }));
      if (pairing?.code) { const code = element("output", pairing.code.match(/.{1,4}/g).join(" "), "remote-pairing-code"); code.setAttribute("aria-label", "Pairing code"); pairingBlock.append(code, element("small", `Expires ${new Date(pairing.expiresAt).toLocaleTimeString()}`)); }
      panel.append(pairingBlock);
    }
    const devices = element("section", "", "remote-settings-block"); devices.append(element("h3", "Paired devices"));
    const active = status.devices.filter(device => !device.revokedAt && Date.parse(device.expiresAt) > Date.now());
    for (const device of active) {
      const row = element("div", "", "remote-device-row"); row.append(element("span", device.name), button("Revoke access", async () => { status = await control({ action: "revoke", deviceId: device.id }); render(); })); devices.append(row);
    }
    if (!active.length) devices.append(element("p", "No phones are paired."));
    devices.append(button("Refresh devices", async () => { status = await control({ action: "status" }); render(); })); panel.append(devices);
    if (status.startupAvailable) {
      const startup = element("label", "", "remote-settings-toggle"); const check = element("input"); check.type = "checkbox"; check.checked = status.openAtLogin;
      check.addEventListener("change", command(async () => { status = await control({ action: "startup", enabled: check.checked }); render(); })); startup.append(check, element("span", "Start My Mate when I sign in")); panel.append(startup);
    }
  }
  document.addEventListener("click", async event => {
    if (!event.target.closest("[data-remote-open]")) return;
    if (panel?.open) return;
    panel ||= element("dialog", "", "remote-settings-panel");
    panel.setAttribute("aria-label", "Phone access settings");
    if (!panel.isConnected) document.body.append(panel);
    panel.replaceChildren(element("p", "Loading phone access…")); panel.showModal();
    try { status = await control({ action: "status" }); render(); }
    catch (error) { panel.replaceChildren(element("p", error.message), button("Close", () => panel.close())); }
  });
}
