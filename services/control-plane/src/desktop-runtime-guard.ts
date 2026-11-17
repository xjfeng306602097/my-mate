export function assertDesktopRuntimeConfiguration(environment: NodeJS.ProcessEnv = process.env): void {
  const desktopRuntime = String(environment.MY_MATE_DESKTOP_RUNTIME || "").trim() === "1";
  const legacyRunFixture = String(environment.MY_MATE_ENABLE_LEGACY_RUN_CREATION || "").trim() === "1";
  if (desktopRuntime && legacyRunFixture) {
    throw new Error(
      "MY_MATE_ENABLE_LEGACY_RUN_CREATION=1 is test-only and cannot start the Desktop Control Plane.",
    );
  }
}
