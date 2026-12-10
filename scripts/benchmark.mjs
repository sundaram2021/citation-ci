// Measures the external discovery and inventory paths without network access.
// Run with: node scripts/benchmark.mjs
import {performance} from 'node:perf_hooks';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {discoverExternal} from '../src/github-search.ts';
import {mergeInventory, parseInventoryJson, serializeInventory, writeInventoryJson} from '../src/inventory-json.ts';

const site = new URL('https://docs.example');
const commit = 'd'.repeat(40);

function github({files, links}) {
  const items = Array.from({length: files}, (_, index) => ({path: `docs/guide${index}.md`, sha: 'a'.repeat(40),
    repository: {full_name: 'acme/docs'}}));
  const content = Array.from({length: links}, (_, index) => `[Guide ${index}](https://docs.example/guide#section-${index})`).join('\n');
  return async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      const page = Number(url.searchParams.get('page'));
      return Response.json({total_count: files, incomplete_results: false, items: items.slice((page - 1) * 100, page * 100)});
    }
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return Response.json({type: 'file', encoding: 'base64', size: Buffer.byteLength(content), sha: 'a'.repeat(40),
      content: Buffer.from(content).toString('base64')});
  };
}

async function measure(label, run) {
  const started = performance.now();
  const result = await run();
  return {label, milliseconds: Math.round(performance.now() - started), result};
}

function duplicates() {
  const items = Array.from({length: 100}, (_, index) => ({path: `docs/guide${index}.md`, sha: 'a'.repeat(40),
    repository: {full_name: 'acme/docs'}}));
  const content = '[Guide](https://docs.example/guide#keys)';
  return async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      const page = Number(url.searchParams.get('page'));
      return Response.json({total_count: 100, incomplete_results: false, items: items.slice((page - 1) * 100, page * 100)});
    }
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return Response.json({type: 'file', encoding: 'base64', size: Buffer.byteLength(content), sha: 'a'.repeat(40),
      content: Buffer.from(content).toString('base64')});
  };
}

const small = await measure('100 files x 4 links', () => discoverExternal(site,
  {org: 'acme', maxResults: 100, maxRequests: 500, deadline: Date.now() + 60000, token: 't'}, github({files: 100, links: 4})));
const large = await measure('1000 files x 2 links', () => discoverExternal(site,
  {org: 'acme', maxResults: 1000, maxRequests: 2000, deadline: Date.now() + 120000, token: 't'}, github({files: 1000, links: 2})));
const duplicate = await measure('100 files x 4 duplicate links', () => discoverExternal(site,
  {org: 'acme', maxResults: 100, maxRequests: 500, deadline: Date.now() + 60000, token: 't'},
  duplicates()));

const references = new Map();
for (let target = 0; target < 10000; target++) {
  references.set(`/guide${target}`, Array.from({length: 2}, (_, index) => ({
    provider: 'github', repository: 'acme/docs', commit, path: `docs/guide${index}.md`, line: target + 1,
    permalink: `https://github.com/acme/docs/blob/${commit}/docs/guide${index}.md#L${target + 1}`,
    verifiedAt: '2026-12-10T00:00:00.000Z'})));
}
const inventory = await measure('10000 targets x 2 references merge', () => mergeInventory(undefined, site,
  {references, productionTargets: new Set(references.keys()), now: '2026-12-10T00:00:00.000Z'}));
const text = serializeInventory(inventory.result.inventory);
const parsed = await measure('parse 10000-target inventory', () => parseInventoryJson(text, site));
const dir = await mkdtemp(join(tmpdir(), 'citation-benchmark-'));
const written = await measure('write 10000-target inventory', () => writeInventoryJson(join(dir, 'inventory.json'), inventory.result.inventory, site));
await rm(dir, {recursive: true, force: true});

const rows = [
  ['GitHub discovery, 100 files x 4 links', small.milliseconds, `${small.result.stats.references} references`],
  ['GitHub discovery, 1000 files x 2 links', large.milliseconds, `${large.result.stats.references} references`],
  ['GitHub discovery, 100 files x 1 duplicate link', duplicate.milliseconds, `${duplicate.result.stats.references} unique references`],
  ['Inventory merge, 10000 targets x 2 references', inventory.milliseconds, `${(text.length / 1024 / 1024).toFixed(1)} MiB`],
  ['Inventory parse, 10000 targets', parsed.milliseconds, `${parsed.result.targets.length} targets`],
  ['Inventory atomic write, 10000 targets', written.milliseconds, 'temporary file + rename']
];
console.log('| Scenario | Time (ms) | Details |');
console.log('| --- | ---: | --- |');
for (const [label, milliseconds, details] of rows) console.log(`| ${label} | ${milliseconds} | ${details} |`);
