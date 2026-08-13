import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const appSource = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
const styleSource = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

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
