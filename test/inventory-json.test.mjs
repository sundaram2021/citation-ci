import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isSensitiveTarget, inventoryCitations, mergeInventory, parseInventoryJson, readInventoryJson,
  relativeTarget, serializeInventory, targetUrl, writeInventoryJson} from '../src/inventory-json.ts';
import {loadInventory} from '../src/inventory.ts';

const site = new URL('https://docs.test');
const commit = 'd'.repeat(40);
const now = '2026-12-10T00:00:00.000Z';

function reference(path = 'docs/guide.md', line = 3, extra = {}) {
  return {provider: 'github', repository: 'acme/docs', commit, path, line,
    permalink: `https://github.com/acme/docs/blob/${commit}/${path}#L${line}`, verifiedAt: now, ...extra};
}

function base(overrides = {}) {
  return {schemaVersion: 1, productionOrigin: 'https://docs.test/', generatedAt: now,
    discovery: {production: {method: 'sitemap', coverage: 'complete'},
      github: {coverage: 'complete', verifiedAt: now, scopes: ['org:acme']}},
    targets: [{url: '/guide#keys', discoverySources: ['github', 'sitemap'], references: [reference()]}], ...overrides};
}

test('serializes deterministically and round-trips through validation', () => {
  const inventory = parseInventoryJson(JSON.stringify(base({
    targets: [
      {url: '/z', discoverySources: [], references: [reference('b.md', 2), reference('a.md', 9)]},
      {url: '/a', discoverySources: ['crawl'], references: []}
    ]
  })), site);
  assert.deepEqual(inventory.targets.map(target => target.url), ['/a', '/z']);
  assert.deepEqual(inventory.targets[1].references.map(item => item.path), ['a.md', 'b.md']);
  const text = serializeInventory(inventory);
  assert.ok(text.endsWith('\n'));
  assert.equal(text, serializeInventory(parseInventoryJson(text, site)));
  assert.equal(parseInventoryJson(text, site).productionOrigin, 'https://docs.test/');
});

test('rejects unsupported or unsafe inventories', () => {
  const cases = [
    [{schemaVersion: 2}, /schemaVersion/],
    [{productionOrigin: 'https://other.test/'}, /does not match/],
    [{generatedAt: 'yesterday'}, /generatedAt/],
    [{targets: [{url: 'https://evil.test/x', discoverySources: [], references: []}]}, /origin-relative/],
    [{targets: [{url: '/x', discoverySources: ['unknown'], references: []}]}, /discovery source/],
    [{targets: [{url: '/x', discoverySources: ['github', 'github'], references: []}]}, /duplicates/],
    [{targets: [{url: '/x', discoverySources: [], references: [reference('a.md', 1, {permalink: `https://evil.test/acme/docs/blob/${commit}/a.md`})]}]}, /permalink/],
    [{targets: [{url: '/x', discoverySources: [], references: [reference('a.md', 1, {commit: 'e'.repeat(40)})]}]}, /permalink/],
    [{targets: [{url: '/x', discoverySources: [], references: [reference('a.md', 1, {permalink: `https://github.com/acme/docs/blob/${commit}/b.md#L1`})]}]}, /permalink/],
    [{targets: [{url: '/x', discoverySources: [], references: [reference('a.md', 1, {permalink: `https://github.com/acme/docs/blob/${commit}/a.md#L2`})]}]}, /permalink/],
    [{targets: [{url: '/x', discoverySources: [], references: [reference('a.md', 1, {permalink: `https://github.com/acme/docs/blob/${commit}/a.md`})]}]}, /permalink/],
    [{targets: [{url: '/x', discoverySources: [], references: [reference('a.md', 1, {line: undefined})]}]}, /permalink/],
    [{targets: [{url: '/x', discoverySources: [], references: [reference('../a.md')]}]}, /repository-relative/],
    [{targets: [{url: '/x', discoverySources: [], references: [reference('a.md', 0)]}]}, /line/],
    [{targets: [{url: '/x', discoverySources: [], references: [reference('a.md', 1), reference('a.md', 1)]}]}, /duplicate source locations/],
    [{targets: [{url: '/x', discoverySources: [], references: []}, {url: '/x', discoverySources: [], references: []}]}, /duplicate target/],
    [{targets: 'nope'}, /targets/],
    [{targets: []}, /at least one target/],
    [{targets: [{url: '/x?token=secret', discoverySources: [], references: []}]}, /credential-like/]
  ];
  for (const [patch, message] of cases)
    assert.throws(() => parseInventoryJson(JSON.stringify(base(patch)), site), message);
  assert.throws(() => parseInventoryJson('{', site), /valid JSON/);
  assert.throws(() => parseInventoryJson('[]', site), /JSON object/);
  assert.throws(() => targetUrl('//evil.test/x', site), /origin-relative/);
  assert.throws(() => targetUrl('/x?token=secret', site),
    error => /credential-like/.test(error.message) && !error.message.includes('secret'));
});

test('refuses to write an empty inventory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'inventory-empty-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'inventory.json');
  const {inventory} = mergeInventory(undefined, site, {
    production: {method: 'file', coverage: 'complete'},
    references: new Map(), productionTargets: new Set(), now
  });
  await assert.rejects(writeInventoryJson(file, inventory, site), /at least one target/);
  await assert.rejects(stat(file), /ENOENT/);
});

test('caps references per target when merging', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'inventory-cap-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'inventory.json');
  const references = Array.from({length: 101}, (_, index) => reference('a.md', index + 1));
  const {inventory} = mergeInventory(undefined, site, {
    references: new Map([['/a', references]]), productionTargets: new Set(), now
  });
  assert.equal(inventory.targets[0].references.length, 100);
  await writeInventoryJson(file, inventory, site);
  assert.equal((await readInventoryJson(site, file)).inventory.targets[0].references.length, 100);
});

test('reports truncation when retained and new references exceed the per-target cap', () => {
  const existing = {schemaVersion: 1, productionOrigin: 'https://docs.test/', generatedAt: now, discovery: {},
    targets: [{url: '/a', discoverySources: ['file'],
      references: Array.from({length: 100}, (_, index) => reference('a.md', index + 1))}]};
  const {inventory, stats} = mergeInventory(existing, site, {
    references: new Map([['/a', [reference('new.md', 1)]]]), productionTargets: new Set(), now
  });
  assert.equal(stats.truncatedReferences, 1);
  assert.equal(inventory.targets[0].references.length, 100);
});

test('keeps the newer verification when merging an older snapshot', () => {
  const newer = reference('docs/guide.md', 3, {verifiedAt: '2026-12-11T00:00:00.000Z'});
  const existing = parseInventoryJson(JSON.stringify(base({
    targets: [{url: '/guide#keys', discoverySources: ['github'], references: [newer]}]
  })), site);
  const {inventory} = mergeInventory(existing, site, {
    references: new Map([['/guide#keys', [reference('docs/guide.md', 3)]]]), productionTargets: new Set(), now
  });
  assert.equal(inventory.targets[0].references[0].verifiedAt, '2026-12-11T00:00:00.000Z');
  const replaced = mergeInventory(existing, site, {
    references: new Map([['/guide#keys', [reference('docs/guide.md', 3, {verifiedAt: '2026-12-12T00:00:00.000Z'})]]]),
    productionTargets: new Set(), now
  }).inventory;
  assert.equal(replaced.targets[0].references[0].verifiedAt, '2026-12-12T00:00:00.000Z');
});

test('carries saved discovery sources for loaded targets', () => {
  const {inventory} = mergeInventory(undefined, site, {
    production: {method: 'sitemap', coverage: 'complete'},
    sources: new Map([['/guide', ['github']]]),
    references: new Map(), productionTargets: new Set(), now
  });
  assert.deepEqual(inventory.targets[0].discoverySources, ['github']);
});

test('drops sensitive targets from an existing inventory when merging', () => {
  const existing = {schemaVersion: 1, productionOrigin: 'https://docs.test/', generatedAt: now, discovery: {},
    targets: [{url: '/legacy?token=x', discoverySources: ['file'], references: []}]};
  const {inventory} = mergeInventory(existing, site, {
    production: {method: 'file', coverage: 'complete'},
    references: new Map([['/guide', [reference()]]]), productionTargets: new Set(['/guide']), now
  });
  assert.deepEqual(inventory.targets.map(target => target.url), ['/guide']);
});

test('merges conservatively, retaining old references and targets', () => {
  const existing = parseInventoryJson(JSON.stringify(base({
    targets: [{url: '/guide#keys', discoverySources: ['sitemap'], references: [reference('old.md', 1)]},
      {url: '/retired', discoverySources: ['sitemap'], references: []}]
  })), site);
  const {inventory, stats} = mergeInventory(existing, site, {
    production: {method: 'crawl', coverage: 'partial'},
    github: {coverage: 'partial', verifiedAt: '2026-12-11T00:00:00Z', scopes: ['org:acme', 'repo:acme/docs']},
    references: new Map([['/guide#keys', [reference('new.md', 5)]], ['/new', [reference('new.md', 1)]]]),
    productionTargets: new Set(['/guide#keys', '/fresh']),
    now
  });
  assert.deepEqual(inventory.targets.map(target => target.url), ['/fresh', '/guide#keys', '/new', '/retired']);
  const guide = inventory.targets.find(target => target.url === '/guide#keys');
  assert.deepEqual(guide.references.map(item => item.path), ['new.md', 'old.md']);
  assert.equal(guide.references.find(item => item.path === 'old.md').verifiedAt, now);
  assert.deepEqual(guide.discoverySources, ['crawl', 'github', 'sitemap']);
  assert.deepEqual(inventory.targets.find(target => target.url === '/retired').discoverySources, ['sitemap']);
  assert.deepEqual(inventory.targets.find(target => target.url === '/fresh').discoverySources, ['crawl']);
  assert.deepEqual(inventory.discovery, {production: {method: 'crawl', coverage: 'partial'},
    github: {coverage: 'partial', verifiedAt: '2026-12-11T00:00:00Z', scopes: ['org:acme', 'repo:acme/docs']}});
  assert.equal(inventory.generatedAt, now);
  assert.deepEqual(stats, {newTargets: 2, existingTargets: 2, verifiedReferences: 2, retainedReferences: 1, truncatedReferences: 0});
});

test('tracks verification per target when one source line references several targets', () => {
  const shared = reference('shared.md', 7);
  const {inventory, stats} = mergeInventory(undefined, site, {
    references: new Map([['/a', [shared]], ['/b', [shared]]]),
    productionTargets: new Set(),
    now
  });
  assert.deepEqual(inventory.targets.map(target => target.url), ['/a', '/b']);
  assert.ok(inventory.targets.every(target => target.references.length === 1));
  assert.deepEqual(stats, {newTargets: 2, existingTargets: 0, verifiedReferences: 2, retainedReferences: 0, truncatedReferences: 0});
});

test('refuses to replace a readable inventory with one that fails reader limits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'inventory-json-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'inventory.json');
  const references = Array.from({length: 101}, (_, index) => reference('a.md', index + 1));
  const inventory = {schemaVersion: 1, productionOrigin: 'https://docs.test/', generatedAt: now, discovery: {},
    targets: [{url: '/a', discoverySources: [], references}]};
  await assert.rejects(writeInventoryJson(file, inventory, site), /at most 100/);
  await assert.rejects(stat(file), /ENOENT/);
});

test('detects sensitive query parameters and preserves valid relative targets', () => {
  assert.equal(isSensitiveTarget(new URL('https://docs.test/x?access_token=a')), true);
  assert.equal(isSensitiveTarget(new URL('https://docs.test/x?code=1')), true);
  assert.equal(isSensitiveTarget(new URL('https://docs.test/x?q=1')), false);
  assert.equal(relativeTarget(new URL('https://docs.test/a%20b?x=1#h')), '/a%20b?x=1#h');
  assert.equal(targetUrl('/a%20b?x=1#h', site).href, 'https://docs.test/a%20b?x=1#h');
});

test('writes atomically, reads back, and delegates JSON loading through the inventory loader', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'inventory-json-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'inventory.json');
  const {inventory} = mergeInventory(undefined, site, {
    production: {method: 'file', coverage: 'complete'},
    github: {coverage: 'complete', verifiedAt: now, scopes: ['org:acme']},
    references: new Map([['/guide', [reference('a.md', 1), reference('b.md', 2)]]]),
    productionTargets: new Set(),
    now
  });
  await writeInventoryJson(file, inventory, site);
  assert.equal((await stat(file)).mode & 0o777, 0o644);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), inventory);
  const loaded = await readInventoryJson(site, file);
  assert.deepEqual(loaded.inventory, inventory);
  const citations = inventoryCitations(inventory, site);
  assert.equal(citations[0].url.href, 'https://docs.test/guide');
  assert.equal(citations[0].count, 1);
  assert.equal(citations[0].sources.length, 2);
  assert.equal(citations[0].sources[0].provider, 'github');
  assert.equal(citations[0].sources[0].line, 1);
  const delegated = await loadInventory(site, file);
  assert.deepEqual(delegated.json, inventory);
  assert.equal(delegated.citations.length, 1);
  await assert.rejects(readInventoryJson(site, join(dir, 'missing.json')), /ENOENT/);
});

test('rejects inventories for another origin and oversized files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'inventory-json-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'inventory.json');
  await writeFile(file, JSON.stringify(base({productionOrigin: 'https://other.test/'})));
  await assert.rejects(readInventoryJson(site, file), /does not match/);
  await assert.rejects(loadInventory(site, file), /does not match/);
});
