import { createPublicKey } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanSkillPackage } from "./skill-marketplace.js";
import type { SkillCatalogSourceRecord } from "./types.js";
import { isPlainObject } from "./utils.js";
import { safeWebRequest } from "./web-network.js";

type CatalogSource = Pick<SkillCatalogSourceRecord, "kind" | "location" | "public_key">;
type CatalogEntry = { id: string; version: string; name: string; url: string; digest: string };

const skillIdPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const digestPattern = /^[0-9a-f]{64}$/u;
const packageLimit = 4 * 1024 * 1024;

export function isRemoteSkillCatalog(source: Pick<CatalogSource, "kind" | "location">): boolean {
  return source.kind === "http" || /^(?:https?):\/\//iu.test(source.location);
}

export function validateRemoteSkillCatalog(source: CatalogSource): URL {
  const url = new URL(source.location);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Enter a public HTTPS Skill catalog URL without credentials, query parameters, or a fragment.");
  }
  const pem = typeof source.public_key === "string" ? source.public_key.trim() : "";
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----$/u.test(pem) ||
    createPublicKey(pem).asymmetricKeyType !== "ed25519") {
    throw new Error("Remote Skill catalogs require an Ed25519 public key.");
  }
  return url;
}

async function readJson(url: URL, maxBytes: number, request: typeof safeWebRequest): Promise<Record<string, unknown>> {
  const response = await request({
    url, headers: { accept: "application/json" }, max_bytes: maxBytes,
    timeout_ms: 12_000, same_origin_redirects: true,
  });
  if (response.status !== 200) throw new Error(`Skill catalog request failed (HTTP ${response.status}).`);
  const value: unknown = JSON.parse(Buffer.from(response.body).toString("utf8"));
  if (!isPlainObject(value) || value.schema_version !== 1) throw new Error("Unknown Skill catalog or package format.");
  return value;
}

export async function readRemoteSkillCatalog(source: CatalogSource, request = safeWebRequest): Promise<CatalogEntry[]> {
  const catalogUrl = validateRemoteSkillCatalog(source);
  const catalog = await readJson(catalogUrl, 256 * 1024, request);
  if (!Array.isArray(catalog.packages) || catalog.packages.length > 100) throw new Error("A Skill catalog must contain at most 100 entries.");
  const identities = new Set<string>();
  return catalog.packages.map((entry) => {
    if (!isPlainObject(entry) || typeof entry.id !== "string" || !skillIdPattern.test(entry.id) || entry.id.length > 100 ||
      typeof entry.version !== "string" || !versionPattern.test(entry.version) || entry.version.length > 64 ||
      typeof entry.name !== "string" || !entry.name.trim() || entry.name.length > 160 ||
      typeof entry.digest !== "string" || !digestPattern.test(entry.digest) || typeof entry.url !== "string" || entry.url.length > 2048) {
      throw new Error("Invalid remote Skill catalog entry.");
    }
    const identity = `${entry.id}@${entry.version}`;
    if (identities.has(identity)) throw new Error("The Skill catalog repeats a package version.");
    identities.add(identity);
    const url = new URL(entry.url, catalogUrl);
    if (url.origin !== catalogUrl.origin || url.username || url.password || url.hash) throw new Error("Remote packages must use the catalog origin.");
    return { id: entry.id, version: entry.version, name: entry.name, url: url.href, digest: entry.digest };
  });
}

function writePackage(root: string, bundle: Record<string, unknown>): void {
  if (!Array.isArray(bundle.files) || !bundle.files.length || bundle.files.length > 128) throw new Error("Invalid remote Skill file count.");
  let total = 0;
  const files = new Set<string>();
  for (const file of bundle.files) {
    if (!isPlainObject(file) || typeof file.path !== "string" || file.path.length > 200 || typeof file.content_base64 !== "string") {
      throw new Error("Invalid remote Skill file.");
    }
    const segments = file.path.split("/");
    if (segments.some((segment) => !/^[a-z0-9_.-]+$/iu.test(segment) || segment === "." || segment === ".." || /\.$/u.test(segment) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment))) throw new Error("Invalid remote Skill path.");
    const normalized = file.path.toLowerCase();
    if (normalized === "my-mate.installation.json") throw new Error("Remote Skill packages cannot include installation state.");
    if (files.has(normalized)) throw new Error("The remote Skill lists the same file twice.");
    files.add(normalized);
    const bytes = Buffer.from(file.content_base64, "base64");
    total += bytes.length;
    if (total > packageLimit || bytes.toString("base64") !== file.content_base64) throw new Error("Invalid or oversized remote Skill content.");
    const target = path.join(root, ...segments);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
  }
}

export async function withRemoteSkillPackage<T>(
  source: CatalogSource, identity: string, use: (root: string, scan: ReturnType<typeof scanSkillPackage>) => T,
  request = safeWebRequest,
): Promise<T> {
  const entry = (await readRemoteSkillCatalog(source, request)).find((item) => `${item.id}@${item.version}` === identity);
  if (!entry) throw new Error("The remote Skill version is no longer in the catalog. Refresh and select again.");
  const bundle = await readJson(new URL(entry.url), 6 * 1024 * 1024, request);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-remote-skill-"));
  try {
    writePackage(root, bundle);
    const scan = scanSkillPackage(root, source.public_key);
    if (scan.installable) {
      const manifest: unknown = JSON.parse(fs.readFileSync(path.join(root, "my-mate.skill.json"), "utf8"));
      if (!isPlainObject(manifest) || manifest.id !== entry.id || manifest.version !== entry.version || scan.package_digest !== entry.digest) {
        throw new Error("The signed Skill identity or digest differs from its catalog entry.");
      }
    }
    return use(root, { ...scan, source_path: identity });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
