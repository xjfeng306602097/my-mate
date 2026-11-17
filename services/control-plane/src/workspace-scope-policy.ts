export {
  DEFAULT_WORKSPACE_DENY_GLOBS,
  isSensitiveWorkspacePath,
  isWorkspaceConfigurationTemplate,
  assertWorkspacePathAllowed,
  matchesWorkspaceGlob,
  normalizeWorkspaceGlobs,
  normalizeWorkspacePathScope,
  normalizeWorkspaceRelativePath,
  workspacePathAllowed,
  workspacePathCanTraverse,
  type WorkspacePathAccess,
  type WorkspacePathScope,
} from "@my-mate/shared-types/workspace-path-scope";
