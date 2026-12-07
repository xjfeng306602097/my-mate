export interface WorkspacePathScope {
  read_globs?: string[];
  write_globs?: string[];
  deny_globs?: string[];
}

export type WorkspacePathAccess = "read" | "write";

export const DEFAULT_WORKSPACE_DENY_GLOBS = [
  ".git/**",
  ".ssh/**",
  ".aws/**",
  ".azure/**",
  ".gnupg/**",
  "**/.env",
  "**/*.pem",
  "**/*.p12",
  "**/*.pfx",
  "**/*.key",
  "**/*.keystore",
];

const SENSITIVE_SEGMENTS = new Set([".git", ".ssh", ".aws", ".azure", ".gnupg", "credentials", "secrets"]);
const SENSITIVE_NAMES = /^(?:\.env(?:\..+)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|p12|pfx|key|keystore|kdbx))$/iu;

export function isWorkspaceConfigurationTemplate(value: string): boolean {
  return /^\.env(?:\.[\w-]+)*\.(?:example|sample|template|dist)$/iu.test(value);
}

export function isSensitiveWorkspacePath(value: string): boolean {
  const segments = value.replaceAll("\\", "/").split("/");
  return segments.some((segment, index) => SENSITIVE_SEGMENTS.has(segment.toLowerCase()) || (SENSITIVE_NAMES.test(segment)
    && !(index === segments.length - 1 && isWorkspaceConfigurationTemplate(segment))));
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

export function normalizeWorkspaceRelativePath(value: string, allowRoot = false): string {
  const candidate = String(value || "").trim().replaceAll("\\", "/");
  if (allowRoot && (!candidate || candidate === ".")) return ".";
  if (!candidate || candidate.startsWith("/") || /^[A-Za-z]:\//u.test(candidate)) {
    throw Object.assign(new Error("Workspace paths must be relative to the authorized project root."), { code: "workspace_scope_path_invalid" });
  }
  const segments = candidate.replace(/^\.\//u, "").split("/").filter((segment) => segment && segment !== ".");
  if (!segments.length || segments.some((segment) => segment === "..")) {
    throw Object.assign(new Error("Workspace paths cannot escape the authorized project root."), { code: "workspace_scope_path_invalid" });
  }
  return segments.join("/");
}

export function normalizeWorkspaceGlobs(value: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const globs = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().replaceAll("\\", "/").replace(/^\.\//u, ""))
    .filter((item) => item && !item.startsWith("/") && !/^[A-Za-z]:\//u.test(item) && !item.split("/").includes(".."));
  return unique(globs);
}

export function normalizeWorkspacePathScope(
  scope: WorkspacePathScope | null | undefined,
  access: { read: boolean; write: boolean },
): Required<WorkspacePathScope> {
  return {
    read_globs: access.read ? normalizeWorkspaceGlobs(scope?.read_globs, ["**/*"]) : [],
    write_globs: access.write ? normalizeWorkspaceGlobs(scope?.write_globs, ["**/*"]) : [],
    deny_globs: unique([...DEFAULT_WORKSPACE_DENY_GLOBS, ...normalizeWorkspaceGlobs(scope?.deny_globs)]),
  };
}

function globExpression(glob: string): RegExp {
  const normalized = glob.toLowerCase();
  let expression = "^";
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!;
    if (char === "*" && normalized[index + 1] === "*") {
      if (normalized[index + 2] === "/") {
        expression += "(?:.*/)?";
        index += 2;
      } else {
        expression += ".*";
        index += 1;
      }
    } else if (char === "*") expression += "[^/]*";
    else if (char === "?") expression += "[^/]";
    else expression += char.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&");
  }
  return new RegExp(`${expression}$`, "u");
}

export function matchesWorkspaceGlob(relativePath: string, glob: string): boolean {
  const candidate = normalizeWorkspaceRelativePath(relativePath).toLowerCase();
  return globExpression(glob).test(candidate);
}

function literalPrefix(glob: string): string {
  const wildcard = glob.search(/[?*]/u);
  return (wildcard < 0 ? glob : glob.slice(0, wildcard)).replace(/\/$/u, "").toLowerCase();
}

export function workspacePathCanTraverse(relativePath: string, scopes: WorkspacePathScope[], access: WorkspacePathAccess = "read"): boolean {
  if (relativePath === ".") return true;
  const candidate = normalizeWorkspaceRelativePath(relativePath).toLowerCase();
  if (isSensitiveWorkspacePath(candidate)) return false;
  return scopes.every((scope) => {
    const normalized = normalizeWorkspacePathScope(scope, { read: true, write: true });
    if (normalized.deny_globs.some((glob) => matchesWorkspaceGlob(candidate, glob) || literalPrefix(glob) === candidate)) return false;
    const allowed = access === "write" ? normalized.write_globs : normalized.read_globs;
    return allowed.some((glob) => {
      const prefix = literalPrefix(glob);
      return matchesWorkspaceGlob(candidate, glob) || !prefix || prefix === candidate || prefix.startsWith(`${candidate}/`) || candidate.startsWith(`${prefix}/`);
    });
  });
}

export function workspacePathAllowed(relativePath: string, access: WorkspacePathAccess, scopes: WorkspacePathScope[]): boolean {
  const candidate = normalizeWorkspaceRelativePath(relativePath);
  if (isSensitiveWorkspacePath(candidate)) return false;
  return scopes.every((scope) => {
    const normalized = normalizeWorkspacePathScope(scope, { read: true, write: true });
    if (normalized.deny_globs.some((glob) => matchesWorkspaceGlob(candidate, glob))) return false;
    const allowed = access === "write" ? normalized.write_globs : normalized.read_globs;
    return allowed.some((glob) => matchesWorkspaceGlob(candidate, glob));
  });
}

export function assertWorkspacePathAllowed(relativePath: string, access: WorkspacePathAccess, scopes: WorkspacePathScope[]): string {
  const normalized = normalizeWorkspaceRelativePath(relativePath);
  if (!workspacePathAllowed(normalized, access, scopes)) {
    throw Object.assign(new Error(`Agent Workspace ${access} access is not allowed for ${normalized}.`), {
      code: "workspace_scope_denied",
      path: normalized,
      access,
    });
  }
  return normalized;
}
