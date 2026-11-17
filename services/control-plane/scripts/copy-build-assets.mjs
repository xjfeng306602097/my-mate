import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(serviceRoot, "src", "db", "migrations");
const destination = path.join(serviceRoot, "dist", "src", "db", "migrations");

if (!fs.existsSync(source)) {
  throw new Error(`Control Plane migration source is missing: ${source}`);
}

fs.mkdirSync(path.dirname(destination), { recursive: true });
fs.cpSync(source, destination, { recursive: true, force: true });
fs.copyFileSync(path.join(serviceRoot, "src", "web-document-extractor.mjs"), path.join(serviceRoot, "dist", "src", "web-document-extractor.mjs"));
fs.copyFileSync(path.join(serviceRoot, "src", "desktop-driver-supervisor.mjs"), path.join(serviceRoot, "dist", "src", "desktop-driver-supervisor.mjs"));

const migrations = fs.readdirSync(destination, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /^\d{4,}-[a-z0-9][a-z0-9_-]*\.sql$/u.test(entry.name));
if (!migrations.length) {
  throw new Error(`Control Plane build did not stage any SQL migrations: ${destination}`);
}

const configSource = path.join(serviceRoot, "config");
if (fs.existsSync(configSource)) fs.cpSync(configSource, path.join(serviceRoot, "dist", "config"), { recursive: true, force: true });
