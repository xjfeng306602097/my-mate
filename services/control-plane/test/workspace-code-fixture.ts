import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { resetTestRoot } from "./helpers.js";

export const FIXTURE_FILES: Record<string, string> = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler" }, include: ["src"] }),
  "src/util.ts": "export function greet(name: string): string {\n  return `hi ${name}`;\n}\nexport interface Config { port: number }\n",
  "src/main.ts": "import { greet } from \"./util\";\nconst n: number = \"oops\";\nexport const message = greet(\"a\") + greet(\"b\");\nvoid n;\n",
  "src/other.ts": "import { greet, type Config } from \"./util\";\nexport const cfg: Config = { port: 1 };\nexport const x = greet(\"c\");\n",
  "tools/helper.py": "class Helper:\n    pass\n\n\ndef compute_total(items):\n    return len(items)\n",
  "secret/private.ts": "export const hidden = 1;\n",
  "node_modules/pkg/index.ts": "export const ignored = 1;\n",
};

export function fixture(files: Record<string, string> = FIXTURE_FILES) {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-code-intel-"));
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content, "utf8");
  }
  const session = createSession({ initial_message: "Navigate code", created_by: "test" });
  registerWorkspaceBinding({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    desktopInstanceId: "desktop-code-intel-test",
    capabilityId: "capability-code-intel-test",
    rootPath: root,
    access: "sandbox-write",
    scope: "session",
  });
  return { root, session, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

export async function callTool(session: ReturnType<typeof createSession>, name: string, args: Record<string, unknown>) {
  return executeConversationTool({ session, call: { id: `call-${Math.random()}`, name, arguments: args } });
}
