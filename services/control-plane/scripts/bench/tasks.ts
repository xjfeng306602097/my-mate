import fs from "node:fs";
import type { BenchTask } from "./types.js";

/** Read a .jsonl (one task per line) or .json (array or single object) file. */
export function loadTasksFile(file: string): BenchTask[] {
  const text = fs.readFileSync(file, "utf8").replace(/^﻿/u, "");
  let raw: unknown[];
  if (file.endsWith(".jsonl")) {
    raw = text.split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line));
  } else {
    const parsed = JSON.parse(text);
    raw = Array.isArray(parsed) ? parsed : [parsed];
  }
  return raw.map((item, index) => validateTask(item, `${file}#${index + 1}`));
}

export function validateTask(value: unknown, label = "task"): BenchTask {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}: task must be an object`);
  const task = value as Record<string, unknown>;
  const str = (key: string) => typeof task[key] === "string" ? (task[key] as string) : "";
  if (!str("instance_id")) throw new Error(`${label}: instance_id is required`);
  if (!str("problem_statement")) throw new Error(`${label}: problem_statement is required`);
  if (!str("repo_path") && !str("repo") && !(task.fixture_files && typeof task.fixture_files === "object")) {
    throw new Error(`${label}: one of repo_path, repo or fixture_files is required`);
  }
  if (str("repo") && !str("base_commit")) throw new Error(`${label}: base_commit is required with repo`);
  const argv = (key: string, required: boolean): string[] | undefined => {
    const v = task[key];
    if (v === undefined && !required) return undefined;
    if (!Array.isArray(v) || !v.length || v.some(x => typeof x !== "string")) throw new Error(`${label}: ${key} must be a non-empty string array`);
    return v as string[];
  };
  const list = (key: string): string[] => {
    const v = task[key];
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some(x => typeof x !== "string")) throw new Error(`${label}: ${key} must be a string array`);
    return v as string[];
  };
  const fail = list("fail_to_pass");
  if (!fail.length) throw new Error(`${label}: fail_to_pass must not be empty`);
  return { ...(task as object), test_command: argv("test_command", true)!, setup_command: argv("setup_command", false),
    fail_to_pass: fail, pass_to_pass: list("pass_to_pass") } as BenchTask;
}

/** SWE-bench stores FAIL_TO_PASS / PASS_TO_PASS as JSON-encoded strings; accept both forms. */
function listField(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string" && value.trim()) {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map(String);
  }
  return [];
}

export type TestCommandMap = Record<string, string[]>;

export function importSweBenchLite(jsonl: string, commands: TestCommandMap, options: { repoBase?: string } = {}): BenchTask[] {
  const base = options.repoBase ?? "https://github.com/";
  return jsonl.split(/\r?\n/u).filter(line => line.trim()).map((line, index) => {
    const row = JSON.parse(line) as Record<string, unknown>;
    const repo = String(row.repo || "");
    const command = commands[repo] || commands["*"];
    if (!command) throw new Error(`line ${index + 1}: no test_command mapping for repo "${repo}" (add it to the mapping file or use "*")`);
    return validateTask({
      instance_id: row.instance_id,
      repo: /^[a-z]+:\/\//iu.test(repo) ? repo : `${base}${repo}.git`,
      base_commit: row.base_commit,
      problem_statement: row.problem_statement,
      test_command: command,
      fail_to_pass: listField(row.FAIL_TO_PASS),
      pass_to_pass: listField(row.PASS_TO_PASS),
    }, `line ${index + 1}`);
  });
}
