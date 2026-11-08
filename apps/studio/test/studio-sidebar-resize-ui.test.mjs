import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const appSource = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
const styleSource = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const awardStyleSource = readFileSync(new URL("../src/styles/award-ui.css", import.meta.url), "utf8");

test("left navigation sidebar is a persistent, keyboard-accessible resize control", () => {
  assert.match(appSource, /data-studio-sidebar-resize-handle/u);
  assert.match(appSource, /aria-label="Resize navigation sidebar"/u);
  assert.match(appSource, /function applyStudioSidebarWidth/u);
  assert.match(appSource, /STUDIO_SIDEBAR_WIDTH_STORAGE/u);
  assert.match(appSource, /persistStudioSidebarWidth\(state\.ui\.studioSidebarWidth\)/u);
  assert.match(appSource, /studioSidebarResize\.startWidth \+ event\.clientX - studioSidebarResize\.startX/u);
  assert.match(appSource, /\["ArrowLeft", "ArrowRight", "Home", "End"\]/u);
  assert.match(styleSource, /--studio-sidebar-width/u);
  assert.match(styleSource, /\.studio-sidebar-resize-handle/u);
  assert.match(styleSource, /@media \(min-width: 701px\)/u);
});

test("Advanced navigation hover does not move full-width links outside the scroll panel", () => {
  const hoverRule = awardStyleSource.match(/\.desktop-nav-advanced-group \.desktop-nav-item:hover[^{}]*\{([^}]+)\}/u);
  assert.ok(hoverRule, "Advanced navigation keeps its hover feedback");
  assert.match(hoverRule[1], /background:/u);
  assert.doesNotMatch(hoverRule[1], /transform\s*:/u, "horizontal translation creates a scrollbar in the vertical scroll panel");
});
