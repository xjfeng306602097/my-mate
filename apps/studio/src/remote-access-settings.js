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
    for (const button of panel.querySelectorAll("button")) button.disabled = true;
    try { await action(); }
    catch (error) { panel.querySelector("[role=alert]").textContent = error.message; }
    finally { busy = false; for (const button of panel.querySelectorAll("button")) button.disabled = false; }
  };
  const button = (text, action, className = "secondary") => { const node = element("button", text, className); node.type = "button"; node.addEventListener("click", command(action)); return node; };
  function render(pairing) {
    panel.replaceChildren();
    const heading = element("div", "", "remote-settings-heading");
    heading.append(element("h2", "Phone access"), button("Close", () => panel.close())); panel.append(heading);
    panel.append(element("p", "Pair your phone to continue conversations, review actions, and stop tasks. Models and tools run on this computer."));
    const alert = element("p", "", "error-message"); alert.setAttribute("role", "alert"); panel.append(alert);
    if (status.phoneLinkAvailable) {
      const scan = element("section", "", "remote-settings-block");
      scan.append(element("h3", "Connect phone"), element("p", "Open My Mate on Android, scan the QR code, then confirm on this computer."));
      scan.append(button("Show pairing QR", async () => { status = await control({ action: "qr" }); render(status); }, "primary"));
      if (pairing?.qr) {
        const qr = element("img"); qr.src = pairing.qr; qr.alt = "One-time My Mate pairing QR code";
        qr.width = 240; qr.height = 240;
        scan.append(qr, element("small", `Expires ${new Date(pairing.expiresAt).toLocaleTimeString()}`));
      }
      panel.append(scan);
    }
    const enabled = element("label", "", "remote-settings-toggle");
    const toggle = element("input"); toggle.type = "checkbox"; toggle.checked = status.enabled;
    enabled.append(toggle, element("strong", "Allow paired phones")); panel.append(enabled);
    const originLabel = element("label", "Phone HTTPS address", "remote-settings-field");
    const origin = element("input"); origin.type = "url"; origin.placeholder = "https://my-pc.example.ts.net"; origin.value = status.publicOrigin || ""; originLabel.append(origin); panel.append(originLabel);
    panel.append(button("Save access settings", async () => {
      status = await control({ action: "configure", enabled: toggle.checked, publicOrigin: origin.value }); render();
    }, "primary"));
    if (status.enabled) {
      panel.append(element("p", "Closing the Desktop window keeps My Mate running in the system tray. Use the tray menu to quit and stop tasks.", "remote-settings-note"));
      const network = element(status.phoneLinkAvailable ? "details" : "section", "", "remote-settings-block");
      network.append(element(status.phoneLinkAvailable ? "summary" : "h3", "Connect over Tailscale"), element("p", "Connect the PC and phone to your Tailscale network. Run this command on the PC, then save the HTTPS address that Tailscale reports. Check existing Serve routes before changing them."));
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
