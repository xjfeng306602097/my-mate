// docs/146 U-25: the calm theme ("Style 2") is the default look, loads last,
// and the previous look comes back with one stored choice.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const read = (relative) => fs.readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

function runThemeScript(stored, { throws = false } = {}) {
  const attributes = {};
  const context = {
    document: { documentElement: { setAttribute: (name, value) => { attributes[name] = value; } } },
    window: { localStorage: { getItem: (key) => { if (throws) throw new Error("blocked"); return key === "my-mate.ui-theme" ? stored : null; } } },
  };
  vm.runInNewContext(read("src/ui-theme.js"), context);
  return attributes["data-ui-theme"];
}

test("the calm foundation and award experience layer load last, with their switch in the head", () => {
  const html = read("index.html");
  const links = [...html.matchAll(/href="\/src\/([^"?]+)\?/gu)].map((match) => match[1]);
  assert.deepEqual(links.slice(-2), ["styles/theme-calm.css", "styles/award-ui.css"]);
  assert.match(html, /<script src="\/src\/ui-theme\.js\?v=[^"]+"><\/script>\s*<\/head>/u, "a classic script in the head applies the theme before the first paint");
});

test("the theme is on by default and the previous look is one stored choice away", () => {
  assert.equal(runThemeScript(null), "calm");
  assert.equal(runThemeScript("classic"), "classic");
  assert.equal(runThemeScript("anything-else"), "calm");
  assert.equal(runThemeScript(null, { throws: true }), "calm");
  const css = read("src/styles/theme-calm.css");
  assert.match(css, /^:root:not\(\[data-ui-theme="classic"\]\) \{/mu, "every rule is scoped so classic turns it off");
  // Style 2 rules: ink primary actions, one accent, soft single shadow, 600 max weight.
  assert.match(css, /\.primary \{[^}]*background: var\(--color-ink\)/u);
  assert.match(css, /--shadow-soft:/u);
  assert.doesNotMatch(css, /font-weight:\s*(?:650|700|800|900)/u);
});

test("light conversation code pairs a readable foreground with its background without changing highlighted code palettes", () => {
  const css = read("src/styles/theme-calm.css");
  assert.match(css, /\.conversation-markdown pre \{[^}]*background: var\(--color-surface-sunken\); color: var\(--color-text\)/u);
  assert.match(css, /\.conversation-markdown pre code \{[^}]*background: transparent; color: inherit/u);
  assert.match(css, /\.conversation-markdown \.artifact-code-block pre,\s*\.conversation-markdown \.artifact-mermaid-source \{ background: #101828; color: #e4e7ec; \}/u);
});
