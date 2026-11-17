const assert = require("node:assert/strict");
const test = require("node:test");
const { injectStudioBearerAuthorization, isStudioApiRequest } = require("../src/studio-request-auth.cjs");

const studioUrl = "http://127.0.0.1:6374/";

test("Studio request auth recognizes same-origin API fetches and WebSocket upgrades", () => {
  assert.equal(isStudioApiRequest("http://127.0.0.1:6374/api/auth/me", studioUrl), true);
  assert.equal(isStudioApiRequest("ws://127.0.0.1:6374/api/sessions/s1/conversation", studioUrl), true);
  assert.equal(isStudioApiRequest("http://127.0.0.1:6374/", studioUrl), false);
  assert.equal(isStudioApiRequest("http://127.0.0.1:6375/api/auth/me", studioUrl), false);
  assert.equal(isStudioApiRequest("https://example.test/api/auth/me", studioUrl), false);
});

test("Studio request auth replaces renderer Authorization only for the trusted API origin", () => {
  const headers = injectStudioBearerAuthorization({
    requestUrl: "ws://127.0.0.1:6374/api/sessions/s1/conversation",
    requestHeaders: { authorization: "Bearer renderer-token", "x-request-id": "req_1" },
    studioUrl,
    bearerToken: "desktop-token",
  });
  assert.deepEqual(headers, { "x-request-id": "req_1", Authorization: "Bearer desktop-token" });

  const untouched = injectStudioBearerAuthorization({
    requestUrl: "https://example.test/api/auth/me",
    requestHeaders: { authorization: "Bearer renderer-token" },
    studioUrl,
    bearerToken: "desktop-token",
  });
  assert.deepEqual(untouched, { authorization: "Bearer renderer-token" });
});
