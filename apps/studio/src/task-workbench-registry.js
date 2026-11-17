/**
 * The task workbench deliberately keeps view registration separate from the
 * task rail.  A descriptor's loader resolves shared view code, while a model
 * creates any session-scoped view resource from that code.
 */
export const TASK_WORKBENCH_VIEW_IDS = Object.freeze(["workflow", "outputs", "workspace", "preview"]);
// Processes are part of the Workflow projection, not a navigable Workspace
// child. Keeping the list here as the source of truth prevents the rail from
// accidentally exposing a second, duplicate process view.
export const TASK_WORKBENCH_WORKSPACE_VIEW_IDS = Object.freeze(["explorer", "changes"]);

const DEFAULT_VIEW_ID = "workflow";
const DEFAULT_WORKSPACE_VIEW_ID = "explorer";

function normalizedId(value) {
  return String(value || "").trim().toLowerCase();
}

function defaultLoader(id) {
  return async () => ({ id });
}

function normalizeDescriptor(input, { workspace = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Task workbench view descriptor must be an object.");
  }
  const id = normalizedId(input.id);
  if (!id) throw new TypeError("Task workbench view descriptor requires an id.");
  if (input.loader != null && typeof input.loader !== "function") {
    throw new TypeError(`Task workbench view \"${id}\" loader must be a function.`);
  }
  return Object.freeze({
    id,
    label: String(input.label || id),
    parentId: workspace ? "workspace" : "",
    loader: input.loader || defaultLoader(id),
  });
}

function builtinDescriptors() {
  return TASK_WORKBENCH_VIEW_IDS.map((id) => normalizeDescriptor({
    id,
    label: id === "workflow" ? "Workflow" : id[0].toUpperCase() + id.slice(1),
  }));
}

function builtinWorkspaceDescriptors() {
  return TASK_WORKBENCH_WORKSPACE_VIEW_IDS.map((id) => normalizeDescriptor({
    id,
    label: id[0].toUpperCase() + id.slice(1),
  }, { workspace: true }));
}

/**
 * A registry owns only descriptor/module lifetime.  It caches successful
 * loader results once for the registry and invokes an optional module-level
 * disposer once when the registry is disposed.  Per-session resources belong
 * to createTaskWorkbenchModel instead.
 */
export function createTaskWorkbenchRegistry({ views = [], workspaceViews = [] } = {}) {
  const rootViews = new Map();
  const childViews = new Map();
  const moduleCache = new Map();
  let disposed = false;

  const registerInto = (target, descriptor, options = {}) => {
    if (disposed) throw new Error("Task workbench registry is disposed.");
    const normalized = normalizeDescriptor(descriptor, { workspace: target === childViews });
    const existing = target.get(normalized.id);
    if (existing && !options.replace) {
      throw new Error(`Task workbench view \"${normalized.id}\" is already registered.`);
    }
    const cacheKey = normalized.parentId ? `workspace/${normalized.id}` : normalized.id;
    if (existing && moduleCache.has(cacheKey)) {
      throw new Error(`Task workbench view \"${normalized.id}\" is loaded and cannot be replaced.`);
    }
    target.set(normalized.id, normalized);
    return normalized;
  };

  for (const descriptor of builtinDescriptors()) registerInto(rootViews, descriptor);
  for (const descriptor of builtinWorkspaceDescriptors()) registerInto(childViews, descriptor);
  for (const descriptor of views) registerInto(rootViews, descriptor, { replace: true });
  for (const descriptor of workspaceViews) registerInto(childViews, descriptor, { replace: true });

  const get = (id) => rootViews.get(normalizedId(id)) || null;
  const getWorkspaceView = (id) => childViews.get(normalizedId(id)) || null;

  const resolveRoute = (input = {}) => {
    const raw = typeof input === "string" ? { viewId: input } : input || {};
    const requested = normalizedId(raw.viewId || raw.id);
    const slashIndex = requested.indexOf("/");
    const requestedRoot = slashIndex >= 0 ? requested.slice(0, slashIndex) : requested;
    const requestedChild = slashIndex >= 0 ? requested.slice(slashIndex + 1) : normalizedId(raw.workspaceViewId);
    const viewId = get(requestedRoot) ? requestedRoot : DEFAULT_VIEW_ID;
    const workspaceViewId = getWorkspaceView(requestedChild)
      ? requestedChild
      : DEFAULT_WORKSPACE_VIEW_ID;
    return Object.freeze({ viewId, workspaceViewId: viewId === "workspace" ? workspaceViewId : "" });
  };

  const descriptorForRoute = (route) => {
    const resolved = resolveRoute(route);
    return resolved.viewId === "workspace"
      ? getWorkspaceView(resolved.workspaceViewId)
      : get(resolved.viewId);
  };

  const load = async (input) => {
    if (disposed) throw new Error("Task workbench registry is disposed.");
    const descriptor = typeof input === "object" && input?.loader ? input : descriptorForRoute(input);
    if (!descriptor) return null;
    const key = descriptor.parentId ? `workspace/${descriptor.id}` : descriptor.id;
    if (!moduleCache.has(key)) {
      const pending = Promise.resolve().then(() => descriptor.loader());
      moduleCache.set(key, pending);
      pending.catch(() => moduleCache.delete(key));
    }
    return moduleCache.get(key);
  };

  const dispose = async () => {
    if (disposed) return { errors: [] };
    disposed = true;
    const modules = await Promise.allSettled([...moduleCache.values()]);
    const errors = [];
    for (const result of modules) {
      if (result.status !== "fulfilled" || typeof result.value?.dispose !== "function") continue;
      try {
        await result.value.dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    moduleCache.clear();
    return { errors };
  };

  return Object.freeze({
    defaultViewId: DEFAULT_VIEW_ID,
    defaultWorkspaceViewId: DEFAULT_WORKSPACE_VIEW_ID,
    get,
    getWorkspaceView,
    listViews: () => [...rootViews.values()],
    listWorkspaceViews: () => [...childViews.values()],
    resolveRoute,
    descriptorForRoute,
    register: (descriptor, options) => registerInto(rootViews, descriptor, options),
    registerWorkspaceView: (descriptor, options) => registerInto(childViews, descriptor, options),
    load,
    dispose,
  });
}

export const taskWorkbenchRegistry = createTaskWorkbenchRegistry();
