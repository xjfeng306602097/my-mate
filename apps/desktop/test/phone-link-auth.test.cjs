const assert = require("node:assert/strict");
const test = require("node:test");
const { PhoneInvitation, signalingOrigin } = require("../src/phone-link-auth.cjs");

test("desktop invitations can be claimed once and cannot survive identity change or expiry", () => {
  let now = 1;
  const pair = new PhoneInvitation(() => now);
  const first = pair.issue("profile-a");
  assert.equal(pair.claim(first.secret, "profile-b"), null);
  const claim = pair.claim(first.secret, "profile-a");
  assert.ok(claim);
  assert.equal(pair.claim(first.secret, "profile-a"), null);
  assert.equal(pair.consume(claim, "profile-b"), false);
  assert.equal(pair.consume(claim, "profile-a"), true);
  assert.equal(pair.consume(claim, "profile-a"), false);
  const second = pair.issue("profile-a");
  now = second.expiresAt;
  assert.equal(pair.claim(second.secret, "profile-a"), null);
  assert.equal(signalingOrigin("wss://relay.example.test/"), "wss://relay.example.test");
  assert.throws(() => signalingOrigin("ws://127.0.0.1:6380"));
  assert.throws(() => signalingOrigin("ws://other.example.test:6380", true));
});
