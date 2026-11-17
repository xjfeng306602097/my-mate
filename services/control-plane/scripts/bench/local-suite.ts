import fs from "node:fs";
import path from "node:path";
import { loadTasksFile } from "./tasks.js";
import type { BenchTask } from "./types.js";

export const LOCAL_TASKS_DIR = path.join(import.meta.dirname, "tasks", "local");

export function loadLocalSuite(dir = LOCAL_TASKS_DIR): BenchTask[] {
  return fs.readdirSync(dir).filter(name => name.endsWith(".json")).sort()
    .flatMap(name => loadTasksFile(path.join(dir, name)));
}
