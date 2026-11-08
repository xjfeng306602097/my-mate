import fs from "node:fs";
import path from "node:path";
import { DesktopControl } from "../../src/desktop-control.js";

const directory = process.argv[2];
const control = new DesktopControl({ directory });
try {
  await control.acquire(async () => {
    fs.writeFileSync(path.join(directory, "stopped.txt"), "stopped");
    control.release();
  });
  process.send?.({ ok: true });
} catch (error) {
  process.send?.({ ok: false, code: (error as { code?: string }).code });
}
setInterval(() => {}, 1_000);
