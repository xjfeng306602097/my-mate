export function shouldRunStartupConversationRecovery(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  if (environment.MY_MATE_DESKTOP_RUNTIME !== "1") return true;
  return environment.MY_MATE_DESKTOP_STARTUP_CONVERSATION_RECOVERY !== "0";
}
