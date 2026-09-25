function readPortBase(environment) {
  const raw = environment.MY_MATE_DESKTOP_PORT_BASE;
  if (raw == null || String(raw).trim() === "") return 6372;
  const normalized = String(raw).trim();
  if (!/^\d+$/u.test(normalized)) {
    throw new Error("MY_MATE_DESKTOP_PORT_BASE must be an integer between 1 and 65533.");
  }
  const base = Number(normalized);
  if (!Number.isSafeInteger(base) || base < 1 || base > 65_533) {
    throw new Error("MY_MATE_DESKTOP_PORT_BASE must be an integer between 1 and 65533.");
  }
  return base;
}

function resolveExactLoopbackBase(name, configured, expected) {
  const value = String(configured || expected).trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be an HTTP loopback URL for this Desktop port base.`);
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.port !== new URL(expected).port ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`${name} must equal ${expected} for the configured MY_MATE_DESKTOP_PORT_BASE.`);
  }
  return expected;
}

export function resolveDesktopE2eEndpoints(environment = process.env) {
  const controlPlanePort = readPortBase(environment);
  const gatewayPort = controlPlanePort + 1;
  const studioPort = controlPlanePort + 2;
  const controlPlaneBase = `http://127.0.0.1:${controlPlanePort}`;
  const gatewayBase = `http://127.0.0.1:${gatewayPort}`;
  const studioBase = `http://127.0.0.1:${studioPort}`;
  return {
    controlPlanePort,
    gatewayPort,
    studioPort,
    controlPlaneBase: resolveExactLoopbackBase("MY_MATE_CONTROL_PLANE_URL", environment.MY_MATE_CONTROL_PLANE_URL, controlPlaneBase),
    gatewayBase: resolveExactLoopbackBase("MY_MATE_DESKTOP_E2E_GATEWAY_URL", environment.MY_MATE_DESKTOP_E2E_GATEWAY_URL, gatewayBase),
    studioBase: resolveExactLoopbackBase("MY_MATE_DESKTOP_URL", environment.MY_MATE_DESKTOP_URL, studioBase),
  };
}

/**
 * Validate the launch record written by an Electron E2E harness against the
 * exact environment used by its source entrypoint. A stale record otherwise
 * sends HTTP/CDP clients to an older Desktop instance and reports a renderer
 * hang after startup actually succeeded.
 */
export function assertDesktopLaunchRecord(record, entryEnvironment) {
  const configuredBase = readPortBase(entryEnvironment);
  const configuredCdp = String(entryEnvironment.MY_MATE_DESKTOP_CDP_PORT || "").trim();
  if (!/^\d+$/u.test(configuredCdp)) {
    throw new Error("MY_MATE_DESKTOP_CDP_PORT must be an integer when validating a Desktop launch record.");
  }
  const expectedCdp = Number(configuredCdp);
  if (!Number.isSafeInteger(expectedCdp) || expectedCdp < 1 || expectedCdp > 65_535) {
    throw new Error("MY_MATE_DESKTOP_CDP_PORT must be an integer between 1 and 65535.");
  }
  const recordBase = Number(record?.port_base);
  const recordCdp = Number(record?.cdp_port);
  if (recordBase !== configuredBase || recordCdp !== expectedCdp) {
    throw new Error(
      `Desktop launch record ports (${recordBase}/${recordCdp}) do not match the Electron entry environment (${configuredBase}/${expectedCdp}).`,
    );
  }
  return { portBase: configuredBase, cdpPort: expectedCdp };
}
