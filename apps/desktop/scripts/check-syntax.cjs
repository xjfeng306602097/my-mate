const { spawnSync } = require("node:child_process");
const { readdirSync } = require("node:fs");

const sourceFiles = ["electron", "src"]
  .flatMap((directory) =>
    readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(?:cjs|js)$/.test(entry.name))
      .map((entry) => `${directory}/${entry.name}`),
  )
  .concat("scripts/build-windows.cjs", "scripts/dev.cjs")
  .sort();

for (const file of sourceFiles) {
  const result = spawnSync(process.execPath, ["--check", file], { stdio: "inherit" });
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}
