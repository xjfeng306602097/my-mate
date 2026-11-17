function normalizedPort(url) {
  if (url.port) return url.port;
  return ["https:", "wss:"].includes(url.protocol) ? "443" : "80";
}

function hasCompatibleProtocol(targetProtocol, studioProtocol) {
  return (studioProtocol === "http:" && ["http:", "ws:"].includes(targetProtocol)) ||
    (studioProtocol === "https:" && ["https:", "wss:"].includes(targetProtocol));
}

function isStudioApiRequest(requestUrl, studioUrl) {
  try {
    const target = new URL(requestUrl);
    const studio = new URL(studioUrl);
    return target.hostname.toLowerCase() === studio.hostname.toLowerCase() &&
      normalizedPort(target) === normalizedPort(studio) &&
      hasCompatibleProtocol(target.protocol, studio.protocol) &&
      (target.pathname === "/api" || target.pathname.startsWith("/api/"));
  } catch {
    return false;
  }
}

function injectStudioBearerAuthorization({ requestUrl, requestHeaders, studioUrl, bearerToken }) {
  if (!isStudioApiRequest(requestUrl, studioUrl)) return requestHeaders;
  const headers = { ...(requestHeaders || {}) };
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === "authorization") delete headers[name];
  }
  if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
  return headers;
}

module.exports = { injectStudioBearerAuthorization, isStudioApiRequest };
