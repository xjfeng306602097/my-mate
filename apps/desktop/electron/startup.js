const serviceLabels = Object.freeze({
  "control-plane": "Control Plane",
  "api-gateway": "API Gateway",
  studio: "Studio",
});

const serviceOrder = Object.keys(serviceLabels);
const serviceList = document.querySelector("#service-list");
const summary = document.querySelector("#startup-summary");
const elapsed = document.querySelector("#startup-elapsed");
const hint = document.querySelector("#startup-hint");
const startedAt = Date.now();

function normalizedStatus(value) {
  return ["starting", "ready", "failed", "restarting", "stopped"].includes(value)
    ? value
    : "waiting";
}

function renderServices(services = []) {
  const byId = new Map(services.map((service) => [service.id, service]));
  serviceList.replaceChildren(...serviceOrder.map((id) => {
    const service = byId.get(id);
    const status = normalizedStatus(service?.status);
    const row = document.createElement("div");
    row.className = "service-row";

    const name = document.createElement("span");
    name.className = "service-name";
    name.textContent = serviceLabels[id];

    const value = document.createElement("span");
    value.className = "service-status";
    value.dataset.status = status;
    value.textContent = status;

    row.append(name, value);
    return row;
  }));

  if (services.some((service) => service.status === "failed")) {
    summary.textContent = "A local service could not start. My Mate will show recovery details.";
    return;
  }
  const readyCount = services.filter((service) => service.status === "ready").length;
  summary.textContent = readyCount > 0
    ? `${readyCount} of ${serviceOrder.length} local services ready...`
    : "Preparing local services...";
}

function updateElapsed() {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  elapsed.textContent = seconds === 0 ? "Starting now" : `Waiting ${seconds} seconds`;
  hint.textContent = seconds >= 60
    ? "Startup is taking longer than expected. This window will stay open while recovery continues."
    : seconds >= 20
      ? "Still starting. You can keep this window open."
      : "";
}

renderServices();
updateElapsed();
setInterval(updateElapsed, 1000);
window.myMateDesktop?.onServiceStatus((services) => renderServices(Array.isArray(services) ? services : []));
