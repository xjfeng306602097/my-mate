const assert = require("node:assert/strict");
const test = require("node:test");
const {
  LegacyDomAutomation,
  clickRisk,
  collectInteractive,
  consoleLevel,
  flattenFrameTree,
  keySequence,
  withTimeout,
} = require("../src/browser-automation.cjs");

function axNode(role, name, extra = {}) {
  return {
    role: { value: role },
    name: { value: name },
    backendDOMNodeId: extra.backendDOMNodeId ?? 1,
    ...extra,
  };
}

function property(name, value) {
  return { name, value: { value } };
}

test("collectInteractive assigns document-order refs and keeps sensitive values out of the payload", () => {
  const nodes = [
    axNode("textbox", "Email", { backendDOMNodeId: 11, value: { value: "person@example.com" } }),
    axNode("textbox", "Password", { backendDOMNodeId: 12, value: { value: "hunter2!" }, properties: [property("protected", true)] }),
    axNode("button", "Sign in", { backendDOMNodeId: 13 }),
    axNode("heading", "Welcome", { backendDOMNodeId: 14 }),
    axNode("button", "", { backendDOMNodeId: 15, ignored: true }),
    axNode("link", "Docs", { backendDOMNodeId: 0 }),
  ];
  const { interactive, refs, elements_truncated } = collectInteractive([{ frame: { main: true, frameId: "main" }, sessionId: "S1", nodes }]);
  assert.deepEqual(interactive.map((entry) => entry.ref), ["@e1", "@e2", "@e3"]);
  assert.deepEqual(interactive.map((entry) => entry.role), ["textbox", "textbox", "button"]);
  assert.equal(interactive[0].value, "person@example.com");
  assert.equal(interactive[0].protected, undefined);
  assert.equal(interactive[1].value, undefined);
  assert.equal(interactive[1].value_length, 8);
  assert.equal(interactive[1].sensitive, true);
  assert.equal(interactive[1].protected, true);
  assert.equal(interactive[2].name, "Sign in");
  assert.equal(elements_truncated, false);
  assert.deepEqual(refs.map((entry) => entry.backendNodeId), [11, 12, 13]);
  assert.deepEqual(refs.map((entry) => entry.sessionId), ["S1", "S1", "S1"]);
  assert.deepEqual(refs.map((entry) => entry.protected), [false, true, false]);
});

test("collectInteractive marks password autocomplete and sensitive labels as protected", () => {
  const nodes = [
    axNode("textbox", "Account", { backendDOMNodeId: 21, value: { value: "123456" }, properties: [property("autocomplete", "one-time-code")] }),
    axNode("textbox", "Card number", { backendDOMNodeId: 22, value: { value: "4242424242424242" } }),
    axNode("searchbox", "Search", { backendDOMNodeId: 23, value: { value: "wireless mouse" } }),
  ];
  const { interactive } = collectInteractive([{ frame: { main: true }, nodes }]);
  assert.equal(interactive[0].protected, true);
  assert.equal(interactive[0].value, undefined);
  assert.equal(interactive[0].value_length, 6);
  assert.equal(interactive[1].value, "4242424242424242");
  assert.equal(interactive[1].protected, undefined);
  assert.equal(interactive[2].value, "wireless mouse");
});

test("collectInteractive bounds entries, reports truncation, and annotates non-main frames", () => {
  const nodes = Array.from({ length: 40 }, (_value, index) => axNode("button", `Action ${index + 1}`, { backendDOMNodeId: index + 1 }));
  const { interactive, elements_truncated } = collectInteractive([{ frame: { main: false, index: 2, url: "https://widgets.example/frame" }, nodes }], { maxElements: 26 });
  assert.equal(interactive.length, 26);
  assert.equal(elements_truncated, true);
  assert.equal(interactive[0].ref, "@e1");
  assert.equal(interactive[25].ref, "@e26");
  assert.deepEqual(interactive[0].frame, { index: 2, url: "https://widgets.example/frame" });
  const clamped = collectInteractive([{ frame: { main: true }, nodes }], { maxElements: 1 });
  assert.equal(clamped.interactive.length, 25, "maxElements clamps up to the documented minimum");
});

test("collectInteractive exposes link targets without credentials or query strings", () => {
  const nodes = [
    axNode("link", "Open", {
      backendDOMNodeId: 31,
      properties: [property("url", "https://user:pass@example.com/docs?token=abc#intro")],
    }),
    axNode("checkbox", "Remember me", { backendDOMNodeId: 32, properties: [property("checked", true), property("disabled", false)] }),
    axNode("button", "Submit", {
      backendDOMNodeId: 33,
      properties: [property("placeholder", "Search the catalog")],
      description: { value: "Press Enter to search" },
    }),
  ];
  const { interactive } = collectInteractive([{ frame: { main: true }, nodes }]);
  assert.equal(interactive[0].href, "https://example.com/docs");
  assert.equal(interactive[1].checked, true);
  assert.equal(interactive[1].disabled, false);
  assert.equal(interactive[2].placeholder, "Search the catalog");
  assert.equal(interactive[2].description, "Press Enter to search");
});

test("flattenFrameTree walks nested frames with parent ids and depth", () => {
  const tree = {
    frame: { id: "root", url: "https://example.com/app?secret=1" },
    childFrames: [
      {
        frame: { id: "child-a", parentId: "root", url: "https://example.com/child" },
        childFrames: [{ frame: { id: "grandchild", parentId: "child-a", url: "about:blank" } }],
      },
      { frame: { id: "child-b", parentId: "root", name: "payments", url: "https://pay.example/frame" } },
    ],
  };
  assert.deepEqual(flattenFrameTree(tree), [
    { frameId: "root", parentId: "", url: "https://example.com/app", name: "", depth: 0 },
    { frameId: "child-a", parentId: "root", url: "https://example.com/child", name: "", depth: 1 },
    { frameId: "grandchild", parentId: "child-a", url: "about:blank", name: "", depth: 2 },
    { frameId: "child-b", parentId: "root", url: "https://pay.example/frame", name: "payments", depth: 1 },
  ]);
});

test("keySequence maps named keys, modifiers, and single characters", () => {
  assert.deepEqual(keySequence("Enter"), { key: "Enter", code: "Enter", keyCode: 13, text: "\r", modifiers: 0 });
  assert.deepEqual(keySequence("enter"), { key: "Enter", code: "Enter", keyCode: 13, text: "\r", modifiers: 0 });
  assert.deepEqual(keySequence("Control+A"), { key: "A", code: "KeyA", keyCode: 65, text: undefined, modifiers: 2 });
  assert.deepEqual(keySequence("Shift+Tab"), { key: "Tab", code: "Tab", keyCode: 9, text: undefined, modifiers: 8 });
  assert.deepEqual(keySequence("Meta+Shift+z"), { key: "Z", code: "KeyZ", keyCode: 90, text: undefined, modifiers: 12 });
  assert.deepEqual(keySequence("7"), { key: "7", code: "Digit7", keyCode: 55, text: "7", modifiers: 0 });
  assert.deepEqual(keySequence("Shift+7"), { key: "7", code: "Digit7", keyCode: 55, text: "7", modifiers: 8 });
  assert.equal(keySequence("Space").key, " ");
  for (const invalid of ["", "   ", "Hyper+K", "NotAKey"]) {
    assert.throws(() => keySequence(invalid), (error) => error?.code === "browser_key_invalid");
  }
});

test("clickRisk flags protected actions and ignores ordinary navigation", () => {
  assert.equal(clickRisk({ name: "Pay now" }), true);
  assert.equal(clickRisk({ name: "Delete account" }), true);
  assert.equal(clickRisk({ name: "confirm order" }), true);
  assert.equal(clickRisk({ name: "提交订单" }), true);
  assert.equal(clickRisk({ name: "立即搜索" }), false);
  assert.equal(clickRisk({ name: "Sign in" }), false);
  assert.equal(clickRisk({ label: "Open documentation" }), false);
  assert.equal(clickRisk(undefined), false);
});

test("consoleLevel normalizes runtime levels", () => {
  assert.equal(consoleLevel("warn"), "warning");
  assert.equal(consoleLevel("warning"), "warning");
  assert.equal(consoleLevel("error"), "error");
  assert.equal(consoleLevel("debug"), "debug");
  assert.equal(consoleLevel("verbose"), "info");
  assert.equal(consoleLevel(undefined), "info");
});

test("withTimeout rejects with the supplied code and preserves fast results", async () => {
  assert.equal(await withTimeout(Promise.resolve("ok"), 1_000, "browser_timeout", "slow"), "ok");
  await assert.rejects(
    () => withTimeout(new Promise(() => undefined), 10, "browser_timeout", "Browser did not answer."),
    (error) => error?.code === "browser_timeout" && /did not answer/u.test(error.message),
  );
});

function createLegacyWebContents(result = {}) {
  const calls = [];
  const sent = [];
  return {
    calls,
    sent,
    async executeJavaScript(script) {
      calls.push(script);
      if (typeof result === "function") return result(script);
      return result;
    },
    sendInputEvent(event) {
      sent.push(event);
    },
    async capturePage() {
      return { toPNG: () => Buffer.from("png") };
    },
    getURL() {
      return "https://example.com/page?q=1";
    },
  };
}

test("LegacyDomAutomation keeps refs from its snapshot and rejects stale references", async () => {
  const webContents = createLegacyWebContents({
    url: "https://example.com/page?q=1#top",
    title: "Example",
    text: "hello",
    truncated: false,
    interactive: [{ ref: "@e1", role: "button", name: "Continue", label: "Continue" }],
  });
  const automation = new LegacyDomAutomation({ webContents });
  const snapshot = await automation.snapshot({ maxChars: 5_000, maxElements: 50 });
  assert.equal(snapshot.url, "https://example.com/page");
  assert.equal(snapshot.title, "Example");
  assert.equal(snapshot.text, "hello");
  assert.equal(snapshot.interactive[0].name, "Continue");
  assert.equal(automation.requireRef("@e1"), "@e1");
  assert.throws(() => automation.requireRef("@e9"), (error) => error?.code === "browser_ref_stale" && /snapshot/u.test(error.message));
});

test("LegacyDomAutomation maps driver failures onto capability error codes", async () => {
  const webContents = createLegacyWebContents((script) => {
    if (script.includes("data-my-mate-ref")) return { ok: false, code: "browser_ref_stale", message: "Element reference is stale; take a new snapshot." };
    return { ok: true };
  });
  const automation = new LegacyDomAutomation({ webContents });
  automation.refs = new Map([["@e1", { ref: "@e1" }]]);
  await assert.rejects(() => automation.click("@e1"), (error) => error?.code === "browser_ref_stale");
  await assert.rejects(() => automation.type("@e1", "hello"), (error) => error?.code === "browser_ref_stale");
});

test("LegacyDomAutomation types through the native value setter and reports lengths", async () => {
  const webContents = createLegacyWebContents({ ok: true, length: 5 });
  const automation = new LegacyDomAutomation({ webContents });
  automation.refs = new Map([["@e2", { ref: "@e2" }]]);
  const result = await automation.type("@e2", "hello");
  assert.deepEqual(result, { ref: "@e2", length: 5, value_length: 5, submitted: false });
  assert.match(webContents.calls.at(-1), /InputEvent/u);
});

test("LegacyDomAutomation synthesizes the HTML5 drag sequence when CDP input is unavailable", async () => {
  const webContents = createLegacyWebContents(() => ({ ok: true }));
  const automation = new LegacyDomAutomation({ webContents });
  automation.refs = new Map([["@e1", { ref: "@e1" }], ["@e2", { ref: "@e2" }]]);
  const result = await automation.drag("@e1", "@e2");
  assert.deepEqual(result, { method: "dom", from: "@e1", to: "@e2" });
  const script = webContents.calls.at(-1);
  for (const type of ["dragstart", "dragenter", "dragover", "drop", "dragend"]) {
    assert.match(script, new RegExp(`"${type}"`, "u"), `${type} must be dispatched`);
  }
  assert.match(script, /DataTransfer/u);
  await assert.rejects(() => automation.drag("@e1", "@e9"), (error) => error?.code === "browser_ref_stale");
});

test("LegacyDomAutomation sends named keys through sendInputEvent", async () => {
  const webContents = createLegacyWebContents(() => ({ ok: true }));
  const automation = new LegacyDomAutomation({ webContents });
  const result = await automation.press("Enter");
  assert.equal(result.key, "Enter");
  assert.deepEqual(webContents.sent.map((event) => event.type), ["keyDown", "char", "keyUp"]);
  assert.equal(webContents.sent[1].keyCode, "\r");
  webContents.sent.length = 0;
  await automation.press("Control+A");
  assert.deepEqual(webContents.sent.map((event) => event.type), ["keyDown", "keyUp"]);
  assert.equal(webContents.sent[0].keyCode, "A");
});
