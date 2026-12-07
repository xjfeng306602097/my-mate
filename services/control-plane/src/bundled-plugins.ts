import type { CapabilityPluginModule } from "./plugin-host.js";
import { webHostScopeKeyForSession } from "./agent-dag-web-host-circuit.js";
import { fetchWeb, searchWeb } from "./web-capabilities.js";
import { memoryCorePlugin } from "./memory-capabilities.js";
import { skillsCorePlugin } from "./skill-capabilities.js";
import { rootSessionFor } from "./web-source-store.js";

const webCorePlugin: CapabilityPluginModule = {
  register(context) {
    context.registerTool("web_search", async ({ arguments: args, session }) => {
      return await searchWeb(String(args.query || "").trim(), Number(args.limit || 5), {
        allowedDomains: Array.isArray(args.allowed_domains) ? args.allowed_domains.filter((value): value is string => typeof value === "string") : [],
        blockedDomains: Array.isArray(args.blocked_domains) ? args.blocked_domains.filter((value): value is string => typeof value === "string") : [],
        scopeKey: webHostScopeKeyForSession(session),
      });
    });
    context.registerTool("web_fetch", async ({ arguments: args, session }) => {
      return await fetchWeb({
        url: String(args.url || "").trim(),
        max_chars: Number(args.max_chars || 30_000),
        format: args.format === "html" ? "html" : "text",
        find: typeof args.find === "string" ? args.find : undefined,
        cache_scope: JSON.stringify([session.workspace_id || "default", rootSessionFor(session)]),
      });
    });
  },
};

const bundledPlugins = new Map<string, CapabilityPluginModule>([
  ["web.core", webCorePlugin],
  ["memory.core", memoryCorePlugin],
  ["skills.core", skillsCorePlugin],
]);

export function getBundledPluginModule(pluginId: string): CapabilityPluginModule | null {
  return bundledPlugins.get(pluginId) || null;
}
