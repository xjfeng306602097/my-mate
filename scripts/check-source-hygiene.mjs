import { execFileSync } from "node:child_process";
import { assertPublicSourcePaths } from "./desktop-release-binding.mjs";

// Include tracked files even when a later .gitignore rule would hide them.
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8", windowsHide: true })
  .split("\0").filter(Boolean);
assertPublicSourcePaths(files);
console.log(`Source file hygiene passed (${files.length} paths).`);
