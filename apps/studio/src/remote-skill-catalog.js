export function isRemoteSkillSource(source) {
  return source.kind === "http" || /^https?:\/\//iu.test(source.location || "");
}

export function createRemoteSkillCatalogManager({ request, escapeHtml, render, refreshRegistry, workspaceId }) {
  let workspace = null;
  let sourceId = "";
  let packages = [];
  let review = null;
  let loading = false;
  let error = "";
  let notice = "";
  let draft = {};

  function resetWorkspace() {
    if (workspace === workspaceId()) return;
    workspace = workspaceId();
    sourceId = "";
    packages = [];
    review = null;
    error = "";
    notice = "";
    draft = {};
  }

  async function run(action, button) {
    resetWorkspace();
    if (loading) return;
    const root = button.closest(".remote-skill-catalog");
    const values = Object.fromEntries([...root.querySelectorAll("[data-remote-skill-field]")].map((field) => [field.dataset.remoteSkillField, field.value.trim()]));
    if (action === "add") draft = values;
    const owner = workspace;
    loading = true;
    error = "";
    notice = "";
    render();
    try {
      if (action === "add") {
        if (!values.name || !values.url || !values.key) throw new Error("Enter a name, HTTPS URL, and Ed25519 public key.");
        const source = await request("/api/skill-host/sources", {
          method: "POST",
          body: JSON.stringify({ source_id: `remote-${crypto.getRandomValues(new Uint32Array(3)).join("-")}`, name: values.name, kind: "http", location: values.url, public_key: values.key }),
        });
        if (owner !== workspaceId()) return;
        await refreshRegistry();
        if (owner !== workspaceId()) return;
        sourceId = source.source_id;
        draft = {};
      }
      if (action === "list" || action === "add") {
        sourceId = action === "list" ? values.source : sourceId;
        packages = [];
        review = null;
        if (!sourceId) throw new Error("Choose a remote catalog first.");
        const result = await request(`/api/skill-host/sources/${encodeURIComponent(sourceId)}/packages`);
        if (owner === workspaceId()) packages = result.items || [];
      } else if (action === "scan") {
        const selected = packages.find((item) => `${item.id}@${item.version}` === button.dataset.package);
        if (!selected) throw new Error("Refresh the catalog and select a version.");
        review = null;
        const scan = await request("/api/skill-host/marketplace/scan", {
          method: "POST", body: JSON.stringify({ source_id: sourceId, source_path: button.dataset.package }),
        });
        if (owner !== workspaceId()) return;
        if (scan.installable && scan.package_digest !== selected.digest) throw new Error("The catalog entry changed. Refresh and review it again.");
        review = { ...scan, identity: button.dataset.package };
      } else if (action === "install" && review?.installable) {
        const result = await request("/api/skill-host/marketplace/install", {
          method: "POST", body: JSON.stringify({
            source_id: sourceId, source_path: review.identity, expected_package_digest: review.package_digest,
            approve_permission_delta: review.permission_delta?.requires_review === true,
            approve_permission_scopes: true,
          }),
        });
        if (owner !== workspaceId()) return;
        review = null;
        await refreshRegistry();
        notice = `Installed ${result.item.name} v${result.item.version}.`;
      }
    } catch (failure) {
      if (owner === workspaceId()) {
        if (action === "install") review = null;
        error = failure.message || "Remote Skill operation failed.";
      }
    } finally {
      loading = false;
      render();
    }
  }

  function panel(sources) {
    resetWorkspace();
    const remote = sources.filter((item) => item.enabled && isRemoteSkillSource(item));
    const selected = remote.find((item) => item.source_id === sourceId);
    const disabled = loading ? "disabled" : "";
    const delta = review?.permission_delta;
    return `<section class="remote-skill-catalog">
      <h4>Remote Skills</h4>
      <div class="skill-host-install">
        <label>Catalog<select data-remote-skill-field="source" ${disabled}><option value="">Choose catalog</option>${remote.map((source) => `<option value="${escapeHtml(source.source_id)}" ${sourceId === source.source_id ? "selected" : ""}>${escapeHtml(source.name)}</option>`).join("")}</select></label>
        <button class="secondary" data-action="remote-skill-list" ${disabled}>Browse</button>
      </div>
      <details ${draft.name || draft.url || draft.key ? "open" : ""}><summary>Add trusted catalog</summary><div class="skill-host-install">
        <label>Name<input data-remote-skill-field="name" maxlength="160" value="${escapeHtml(draft.name || "")}" ${disabled} /></label>
        <label>Catalog HTTPS URL<input type="url" data-remote-skill-field="url" maxlength="2048" value="${escapeHtml(draft.url || "")}" ${disabled} /></label>
        <label>Ed25519 public key<textarea data-remote-skill-field="key" maxlength="8192" ${disabled}>${escapeHtml(draft.key || "")}</textarea></label>
        <button class="secondary" data-action="remote-skill-add" ${disabled}>Add & browse</button>
      </div></details>
      ${error ? `<p role="alert" class="danger-text">${escapeHtml(error)}</p>` : ""}
      ${notice ? `<p role="status">${escapeHtml(notice)}</p>` : ""}
      ${selected ? `<p>${escapeHtml(selected.name)} · ${packages.length} version(s)</p>` : ""}
      ${packages.length ? `<ul>${packages.map((item) => `<li>${escapeHtml(item.name)} · v${escapeHtml(item.version)} <button class="mini-button" data-action="remote-skill-scan" data-package="${escapeHtml(`${item.id}@${item.version}`)}" ${disabled}>Scan</button></li>`).join("")}</ul>` : ""}
      ${review ? `<div class="skill-scan-result ${review.installable ? "ready" : "blocked"}">
        <strong>${escapeHtml(review.identity)}</strong><span>${escapeHtml(review.signature)} · ${review.file_count} files · ${review.total_bytes} bytes</span>
        <small>Digest ${escapeHtml(review.package_digest)}</small>
        ${(review.blockers || []).map((blocker) => `<small class="danger-text">${escapeHtml(blocker.message)}</small>`).join("")}
        ${delta ? `<small>Tools ${escapeHtml((delta.added_tools || []).join(", ") || "none")} · Scopes ${escapeHtml((delta.requested_permission_scopes || []).join(", ") || "none")} · Scripts ${escapeHtml((delta.added_scripts || []).join(", ") || "none")} · Capabilities ${escapeHtml((delta.added_capabilities || []).join(", ") || "none")}</small>` : ""}
        ${review.installable ? `<button class="primary" data-action="remote-skill-install" ${disabled}>Approve & install</button>` : ""}
      </div>` : ""}
    </section>`;
  }

  return { run, panel };
}
