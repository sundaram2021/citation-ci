import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import type { Citation, Source } from './check.ts';

export const INVENTORY_SCHEMA_VERSION = 1;
export const MAX_INVENTORY_BYTES = 16 * 1024 * 1024;

const MAX_TARGETS = 10000;
const MAX_REFERENCES_PER_TARGET = 100;
const MAX_REFERENCES = 20000;
const MAX_PATH_LENGTH = 1024;
const MAX_URL_LENGTH = 8192;
const MAX_PERMALINK_LENGTH = 2048;
const MAX_REPOSITORY_LENGTH = 140;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const DISCOVERY_SOURCES = new Set(['sitemap', 'crawl', 'combined', 'source', 'file', 'github']);
const PRODUCTION_METHODS = new Set(['sitemap', 'crawl', 'combined', 'source', 'file', 'none']);
const COVERAGE = new Set(['complete', 'partial']);
// Query parameter names whose values are commonly credentials or one-time codes.
const SENSITIVE_PARAMETER = /^(?:access_?token|token|api_?key|apikey|key|secret|client_secret|password|passwd|auth|authorization|sig|signature|session|sessionid|session_id|code|credential|credentials)$/i;

export type JsonReference = {
  provider: 'github';
  repository: string;
  commit: string;
  path: string;
  line?: number;
  permalink: string;
  verifiedAt: string;
};

export type JsonTarget = { url: string; discoverySources: string[]; references: JsonReference[] };

export type JsonInventory = {
  schemaVersion: 1;
  productionOrigin: string;
  generatedAt: string;
  discovery: {
    production?: { method: string; coverage: 'complete' | 'partial' };
    github?: { coverage: 'complete' | 'partial'; verifiedAt: string; scopes: string[] };
  };
  targets: JsonTarget[];
};

export type InventoryUpdate = {
  production?: { method: string; coverage: 'complete' | 'partial' };
  github?: { coverage: 'complete' | 'partial'; verifiedAt: string; scopes: string[] };
  /** Origin-relative target paths (pathname + search + hash) to references. */
  references: Map<string, JsonReference[]>;
  /** Origin-relative target paths observed by production discovery. */
  productionTargets: Set<string>;
  /** Saved per-target discovery sources carried from a loaded JSON inventory. */
  sources?: Map<string, string[]>;
  /** Overrides the generation timestamp, mainly for deterministic tests. */
  now?: string;
};

export type MergeStats = {
  newTargets: number;
  existingTargets: number;
  verifiedReferences: number;
  retainedReferences: number;
  truncatedReferences: number;
};

function fail(message: string): never {
  throw new Error('Invalid citation inventory: ' + message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function boundedString(value: unknown, name: string, max: number) {
  if (typeof value !== 'string' || !value || value.length > max) fail(`${name} must be a string of 1 to ${max} characters`);
  if (/[\u0000-\u001f\u007f]/.test(value)) fail(`${name} contains control characters`);
  return value;
}

function isoDate(value: unknown, name: string) {
  const text = boundedString(value, name, 64);
  const time = Date.parse(text);
  if (!Number.isFinite(time) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(text))
    fail(`${name} must be an ISO 8601 UTC timestamp`);
  return text;
}

export function isSensitiveTarget(url: URL) {
  for (const name of url.searchParams.keys()) if (SENSITIVE_PARAMETER.test(name)) return true;
  return false;
}

export function relativeTarget(url: URL) {
  return url.pathname + url.search + url.hash;
}

/** Paths are stored origin-relative; anything that resolves elsewhere is rejected. */
export function targetUrl(raw: string, site: URL) {
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) fail('target url must be an origin-relative path');
  if (raw.length > MAX_URL_LENGTH) fail(`target url exceeds ${MAX_URL_LENGTH} characters`);
  let url: URL;
  try { url = new URL(raw, site); } catch { fail('target url is not a valid URL'); }
  if (url.origin !== site.origin || url.username || url.password) fail('target url must stay on the production origin without credentials');
  if (isSensitiveTarget(url)) fail('target url must not contain credential-like query parameters');
  if (relativeTarget(url) !== raw) fail('target url must be a canonical origin-relative path');
  return url;
}

function reference(raw: unknown): JsonReference {
  if (!isObject(raw)) fail('reference must be an object');
  if (raw.provider !== 'github') fail('reference provider must be github');
  const repository = boundedString(raw.repository, 'reference repository', MAX_REPOSITORY_LENGTH);
  if (!REPOSITORY.test(repository)) fail('reference repository must be owner/name');
  const commit = boundedString(raw.commit, 'reference commit', 40);
  if (commit && !COMMIT.test(commit)) fail('reference commit must be a 40-character lowercase SHA');
  const path = boundedString(raw.path, 'reference path', MAX_PATH_LENGTH);
  if (path.startsWith('/') || path.split('/').some(part => part === '.' || part === '..')) fail('reference path must be repository-relative');
  let line: number | undefined;
  if (raw.line !== undefined) {
    if (!Number.isSafeInteger(raw.line) || (raw.line as number) < 1 || (raw.line as number) > 1e9) fail('reference line must be a positive integer');
    line = raw.line as number;
  }
  const permalink = boundedString(raw.permalink, 'reference permalink', MAX_PERMALINK_LENGTH);
  let link: URL;
  try { link = new URL(permalink); } catch { fail('reference permalink is not a valid URL'); }
  // The visible repository/path/line label must match the immutable link reviewers are sent to.
  const expectedPath = `/${repository}/blob/${commit}/${path.split('/').map(encodeURIComponent).join('/')}`;
  const expectedHash = line === undefined ? '' : `#L${line}`;
  if (link.protocol !== 'https:' || link.hostname !== 'github.com' || link.username || link.password ||
      link.pathname !== expectedPath || link.search || link.hash !== expectedHash)
    fail('reference permalink must link to the reference path and line in the same repository and commit');
  return { provider: 'github', repository, commit, path, line, permalink, verifiedAt: isoDate(raw.verifiedAt, 'reference verifiedAt') };
}

function target(raw: unknown, site: URL) {
  if (!isObject(raw)) fail('target must be an object');
  const url = boundedString(raw.url, 'target url', MAX_URL_LENGTH);
  targetUrl(url, site);
  if (!Array.isArray(raw.discoverySources) || raw.discoverySources.length > 8) fail('target discoverySources must be a bounded array');
  const sources = raw.discoverySources.map((value: unknown) => {
    const name = boundedString(value, 'discovery source', 32);
    if (!DISCOVERY_SOURCES.has(name)) fail(`unsupported discovery source ${name}`);
    return name;
  });
  if (new Set(sources).size !== sources.length) fail('target discoverySources contains duplicates');
  if (!Array.isArray(raw.references) || raw.references.length > MAX_REFERENCES_PER_TARGET)
    fail(`target references must be an array of at most ${MAX_REFERENCES_PER_TARGET}`);
  const references = raw.references.map(reference);
  const seen = new Set<string>();
  for (const item of references) {
    const identity = item.repository + '\n' + item.path + '\n' + (item.line ?? '');
    if (seen.has(identity)) fail('target contains duplicate source locations');
    seen.add(identity);
  }
  references.sort(compareReferences);
  return { url, discoverySources: [...sources].sort(), references };
}

function compareReferences(a: JsonReference, b: JsonReference) {
  return a.repository.localeCompare(b.repository) || a.path.localeCompare(b.path) ||
    (a.line ?? 0) - (b.line ?? 0) || a.commit.localeCompare(b.commit);
}

function compareTargets(a: JsonTarget, b: JsonTarget) {
  return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
}

export function parseInventoryJson(text: string, site: URL): JsonInventory {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { fail('file is not valid JSON'); }
  if (!isObject(raw)) fail('file must contain a JSON object');
  if (raw.schemaVersion !== INVENTORY_SCHEMA_VERSION)
    fail(`unsupported schemaVersion ${String(raw.schemaVersion)}; expected ${INVENTORY_SCHEMA_VERSION}`);
  const origin = boundedString(raw.productionOrigin, 'productionOrigin', 2048);
  let parsedOrigin: URL;
  try { parsedOrigin = new URL(origin); } catch { fail('productionOrigin is not a valid URL'); }
  if (parsedOrigin.href !== site.href || parsedOrigin.origin !== site.origin)
    fail(`productionOrigin ${origin} does not match ${site.origin}`);
  const generatedAt = isoDate(raw.generatedAt, 'generatedAt');
  if (!isObject(raw.discovery)) fail('discovery must be an object');
  const discovery: JsonInventory['discovery'] = {};
  if (raw.discovery.production !== undefined) {
    if (!isObject(raw.discovery.production)) fail('discovery.production must be an object');
    const method = boundedString(raw.discovery.production.method, 'discovery.production.method', 32);
    if (!PRODUCTION_METHODS.has(method)) fail(`unsupported production discovery method ${method}`);
    const coverage = raw.discovery.production.coverage;
    if (typeof coverage !== 'string' || !COVERAGE.has(coverage)) fail('discovery.production.coverage must be complete or partial');
    discovery.production = { method, coverage: coverage as 'complete' | 'partial' };
  }
  if (raw.discovery.github !== undefined) {
    if (!isObject(raw.discovery.github)) fail('discovery.github must be an object');
    const coverage = raw.discovery.github.coverage;
    if (typeof coverage !== 'string' || !COVERAGE.has(coverage)) fail('discovery.github.coverage must be complete or partial');
    const verifiedAt = isoDate(raw.discovery.github.verifiedAt, 'discovery.github.verifiedAt');
    if (!Array.isArray(raw.discovery.github.scopes) || raw.discovery.github.scopes.length > 8)
      fail('discovery.github.scopes must be a bounded array');
    const scopes = raw.discovery.github.scopes.map((value: unknown) => boundedString(value, 'discovery.github scope', 200));
    discovery.github = { coverage: coverage as 'complete' | 'partial', verifiedAt, scopes };
  }
  if (!Array.isArray(raw.targets) || raw.targets.length > MAX_TARGETS)
    fail(`targets must be an array of at most ${MAX_TARGETS}`);
  if (raw.targets.length === 0) fail('targets must contain at least one target');
  const targets = raw.targets.map((value: unknown) => target(value, site));
  const seen = new Set<string>();
  let references = 0;
  for (const item of targets) {
    if (seen.has(item.url)) fail(`duplicate target ${item.url}`);
    seen.add(item.url);
    references += item.references.length;
    if (references > MAX_REFERENCES) fail(`inventory exceeds ${MAX_REFERENCES} references`);
  }
  targets.sort(compareTargets);
  return { schemaVersion: INVENTORY_SCHEMA_VERSION, productionOrigin: site.href, generatedAt, discovery, targets };
}

export function serializeInventory(inventory: JsonInventory) {
  return JSON.stringify(inventory, null, 2) + '\n';
}

async function readBounded(file: string) {
  const info = await stat(file);
  if (info.size > MAX_INVENTORY_BYTES) throw new Error(`Citation inventory exceeds ${MAX_INVENTORY_BYTES} bytes`);
  return readFile(file, 'utf8');
}

export function inventoryCitations(inventory: JsonInventory, site: URL): Citation[] {
  return inventory.targets.map(item => ({
    url: targetUrl(item.url, site),
    count: 1,
    engines: new Set<string>(),
    sources: item.references.map(referenceSource)
  })).sort((a, b) => b.sources!.length - a.sources!.length || a.url.href.localeCompare(b.url.href));
}

export function referenceSource(item: JsonReference): Source {
  return { repo: item.repository, commit: item.commit, path: item.path, line: item.line, permalink: item.permalink,
    provider: 'github', verifiedAt: item.verifiedAt };
}

export async function readInventoryJson(site: URL, file: string) {
  const inventory = parseInventoryJson(await readBounded(file), site);
  return { inventory, citations: inventoryCitations(inventory, site) };
}

export async function readInventoryJsonLenient(site: URL, file: string) {
  const text = await readBounded(file);
  try {
    return parseInventoryJson(text, site);
  } catch (error) {
    if (!(error instanceof Error) || !/credential-like query parameters/.test(error.message)) throw error;
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { throw error; }
    if (!isObject(raw) || !Array.isArray(raw.targets)) throw error;
    // Legacy snapshots may still contain credential-bearing targets; drop them instead of aborting a refresh.
    raw.targets = raw.targets.filter(item => {
      if (!isObject(item) || typeof item.url !== 'string') return true;
      try { return !isSensitiveTarget(new URL(item.url, site)); } catch { return true; }
    });
    return parseInventoryJson(JSON.stringify(raw), site);
  }
}

export async function writeInventoryJson(file: string, inventory: JsonInventory, site: URL) {
  const body = serializeInventory(inventory);
  if (Buffer.byteLength(body) > MAX_INVENTORY_BYTES) throw new Error(`Citation inventory exceeds ${MAX_INVENTORY_BYTES} bytes`);
  // Never replace a readable inventory with data that the reader would reject.
  parseInventoryJson(body, site);
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, body, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export function mergeInventory(existing: JsonInventory | undefined, site: URL, update: InventoryUpdate): { inventory: JsonInventory; stats: MergeStats } {
  const targets = new Map<string, JsonTarget>();
  for (const item of existing?.targets ?? []) {
    // Credential-bearing targets are never retained or re-exported, even from legacy files.
    if (isSensitiveTarget(new URL(item.url, site))) continue;
    targets.set(item.url, { ...item, references: [...item.references] });
  }
  const stats: MergeStats = { newTargets: 0, existingTargets: 0, verifiedReferences: 0, retainedReferences: 0,
    truncatedReferences: 0 };
  const verified = new Set<string>();
  // A single source line can reference several targets; verification is tracked per target.
  const identityOf = (url: string, ref: JsonReference) => url + '\n' + ref.repository + '\n' + ref.path + '\n' + (ref.line ?? '');

  const ensure = (url: string) => {
    let item = targets.get(url);
    if (!item) {
      item = { url, discoverySources: [], references: [] };
      targets.set(url, item);
      stats.newTargets++;
    }
    return item;
  };
  for (const url of update.productionTargets) {
    const item = ensure(url);
    const source = update.production?.method;
    if (source && DISCOVERY_SOURCES.has(source) && !item.discoverySources.includes(source)) item.discoverySources.push(source);
  }
  for (const [url, sources] of update.sources ?? []) {
    const item = ensure(url);
    for (const source of sources)
      if (DISCOVERY_SOURCES.has(source) && !item.discoverySources.includes(source)) item.discoverySources.push(source);
  }
  for (const [url, references] of update.references) {
    const item = ensure(url);
    if (!item.discoverySources.includes('github')) item.discoverySources.push('github');
    const byIdentity = new Map(item.references.map(ref => [ref.repository + '\n' + ref.path + '\n' + (ref.line ?? ''), ref]));
    for (const ref of references) {
      const identity = ref.repository + '\n' + ref.path + '\n' + (ref.line ?? '');
      if (verified.has(identityOf(url, ref))) continue;
      verified.add(identityOf(url, ref));
      stats.verifiedReferences++;
      // An older snapshot must never roll back a newer verification of the same source location.
      const previous = byIdentity.get(identity);
      if (!previous || Date.parse(ref.verifiedAt) >= Date.parse(previous.verifiedAt)) byIdentity.set(identity, ref);
    }
    const mergedReferences = [...byIdentity.values()].sort(compareReferences);
    if (mergedReferences.length > MAX_REFERENCES_PER_TARGET) stats.truncatedReferences++;
    item.references = mergedReferences.slice(0, MAX_REFERENCES_PER_TARGET);
  }
  for (const item of targets.values()) {
    item.discoverySources.sort();
    item.references.sort(compareReferences);
  }
  stats.existingTargets = targets.size - stats.newTargets;
  for (const item of targets.values())
    stats.retainedReferences += item.references.filter(ref => !verified.has(identityOf(item.url, ref))).length;
  const inventory: JsonInventory = {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    productionOrigin: site.href,
    generatedAt: update.now ?? new Date().toISOString(),
    discovery: {
      ...(update.production ? { production: update.production } : existing?.discovery.production ? { production: existing.discovery.production } : {}),
      ...(update.github ? { github: update.github } : existing?.discovery.github ? { github: existing.discovery.github } : {})
    },
    targets: [...targets.values()].sort(compareTargets)
  };
  return { inventory, stats };
}
