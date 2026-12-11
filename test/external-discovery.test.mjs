import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseInventoryJson} from '../src/inventory-json.ts';

const commit = 'd'.repeat(40);
const blob = 'e'.repeat(40);

async function startProduction({robots = 200, robotsBody = 'User-agent: *\nAllow: /\n', topAnchor = false,
  extraBody = '<p>Extra</p>', sitemapPath = '/guide', corridor = false, sitemapDelay = 0} = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    requests.push(path);
    if (path === '/robots.txt') {
      if (robots !== 200) { response.writeHead(robots); response.end('unavailable'); return; }
      response.writeHead(200, {'content-type': 'text/plain'}); response.end(robotsBody); return;
    }
    if (path === '/sitemap.xml') {
      if (sitemapDelay) await new Promise(resolve => setTimeout(resolve, sitemapDelay));
      response.writeHead(200, {'content-type': 'application/xml'});
      response.end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}${sitemapPath}</loc></url></urlset>`);
      return;
    }
    if (corridor && path === '/docs/guide') { response.writeHead(301, {location: '/docs'}); response.end(); return; }
    if (corridor && path === '/docs') { response.writeHead(302, {location: '/docs/real'}); response.end(); return; }
    if (path === '/docs/real') { response.writeHead(200, {'content-type': 'text/html'});
      response.end('<h2 id="keys">Keys</h2>'); return; }
    if (path === '/guide') { response.writeHead(200, {'content-type': 'text/html'});
      response.end(`${topAnchor ? '<div id="top"></div>' : ''}<h2 id="keys">Keys</h2><span id="legacy">Legacy</span>`); return; }
    if (path === '/extra') { response.writeHead(200, {'content-type': 'text/html'}); response.end(extraBody); return; }
    response.writeHead(404, {'content-type': 'text/html'}); response.end('missing');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {origin, requests, close: () => new Promise(resolve => server.close(resolve))};
}

function transport(origin, {items, unauthorized, extraFragments = false, links, previewOrigin, searchDelay = 0,
  contentDelay = 0} = {}) {
  const readme = (links ?? [
    `[Keys](${origin}/guide#keys)`,
    `[Keys again](${origin}/guide#keys)`,
    `[Extra](${origin}/extra)`,
    `[Legacy](${origin}/guide#legacy)`,
    `[Secret](${origin}/auth?token=hidden)`,
    '[Foreign](https://other.test/nope)',
    ...(extraFragments ? [`[A](${origin}/extra#a)`, `[B](${origin}/extra#b)`] : [])
  ]).join('\n');
  const search = items ?? [{path: 'README.md', sha: blob, repository: {full_name: 'acme/docs', private: false}}];
  return `const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, opts) => {
    const url = new URL(input);
    const auth = new Headers(opts.headers).get('authorization');
    if (url.origin === '${origin}') return realFetch(input, opts);
    ${previewOrigin ? `if (url.origin === '${previewOrigin}') return realFetch(input, opts);` : ''}
    if (url.hostname === 'api.github.com') {
      if (${unauthorized ? 'true' : 'false'}) return new Response('{}', {status: 401});
      if (auth !== 'Bearer g') throw new Error('missing GitHub token');
      if (url.pathname === '/search/code') {
        ${searchDelay ? `await new Promise(resolve => setTimeout(resolve, ${searchDelay}));` : ''}
        if (url.searchParams.get('q') !== '"127.0.0.1" in:file org:acme') throw new Error('unexpected query ' + url.searchParams.get('q'));
        return Response.json({total_count: ${search.length}, incomplete_results: false, items: ${JSON.stringify(search)}});
      }
      if (url.pathname === '/repos/acme/docs/commits/HEAD') return Response.json({sha: '${commit}'});
      if (url.pathname === '/repos/acme/docs/contents/README.md') {
        ${contentDelay ? `await new Promise(resolve => setTimeout(resolve, ${contentDelay}));` : ''}
        if (url.searchParams.get('ref') !== '${commit}') throw new Error('unpinned content request');
        return Response.json({type: 'file', encoding: 'base64', size: ${Buffer.byteLength(readme)},
          sha: '${blob}', content: ${JSON.stringify(Buffer.from(readme).toString('base64'))}});
      }
      throw new Error('unexpected GitHub request ' + url.pathname);
    }
    if (url.hostname === 'preview.test') {
      if (url.pathname === '/auth') throw new Error('sensitive target must never be requested');
      if (url.pathname === '/guide') return new Response('<h2>Keys moved</h2>', {headers: {'content-type': 'text/html'}});
      if (url.pathname === '/extra') return new Response('<p>Extra</p><span id="a"></span><span id="b"></span>', {headers: {'content-type': 'text/html'}});
    }
    throw new Error('unexpected request ' + url.href);
  };`;
}

function spawnCli(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, {env});
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({status, stdout, stderr}));
  });
}

function run(dir, script, origin, extra = []) {
  return spawnCli(['--import', 'data:text/javascript;base64,' + Buffer.from(script).toString('base64'),
    'src/cli.ts', '--production', origin, '--preview', 'https://preview.test', '--auto-discover',
    '--discovery-mode', 'sitemap', '--external-discovery', 'github', '--github-org', 'acme', ...extra],
    {...process.env, GH_SOURCE_TOKEN: 'g', GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      GITHUB_OUTPUT: join(dir, 'output'), CITATION_COMMENT_FILE: join(dir, 'comment')});
}

test('discovers verified references, reports them, and writes a mergeable inventory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-discovery-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  const result = await run(dir, transport(production.origin), production.origin, ['--output', inventoryFile, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.match(report.summary, /external github: 5 verified references in 1 files across 1 repositories/);
  const guide = report.rows.find(row => row.path === '/guide#keys');
  assert.equal(guide.verdict, 'regression');
  assert.equal(guide.sources[0].permalink, `https://github.com/acme/docs/blob/${commit}/README.md#L1`);
  const extra = report.rows.find(row => row.path === '/extra');
  assert.equal(extra.verdict, 'pass');
  assert.equal(extra.sources.length, 1);
  const legacy = report.rows.find(row => row.path === '/guide#legacy');
  assert.equal(legacy.verdict, 'regression');
  assert.equal(legacy.production, 'HTTP 200');
  assert.ok(report.rows.every(row => !row.path.includes('hidden')));
  assert.doesNotMatch(result.stdout + result.stderr, /hidden/);

  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.deepEqual(inventory.discovery.github.scopes, ['org:acme']);
  assert.equal(inventory.discovery.github.coverage, 'complete');
  assert.deepEqual(inventory.targets.map(target => target.url), ['/extra', '/guide', '/guide#keys', '/guide#legacy']);
  const refs = inventory.targets[2].references;
  assert.equal(refs.length, 2);
  assert.ok(refs.every(ref => ref.permalink.startsWith(`https://github.com/acme/docs/blob/${commit}/README.md#L`)));
  assert.deepEqual(inventory.targets[2].discoverySources, ['github', 'sitemap']);

  const summary = await readFile(join(dir, 'summary'), 'utf8');
  assert.match(summary, /External: github org:acme, 5 verified references/);
  assert.ok(summary.includes(`<a href="https://github.com/acme/docs/blob/${commit}/README.md#L1"`));
  assert.match(await readFile(join(dir, 'comment'), 'utf8'), /"permalink":"https:\/\/github.com\/acme\/docs\/blob\//);
  assert.doesNotMatch(await readFile(join(dir, 'comment'), 'utf8'), /hidden/);
  assert.match(await readFile(join(dir, 'output'), 'utf8'), /comparison-complete=true/);
});

test('refresh retains previously verified references when GitHub returns nothing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-refresh-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  assert.equal((await run(dir, transport(production.origin), production.origin, ['--output', inventoryFile])).status, 1);
  const before = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  const result = await run(dir, transport(production.origin, {items: []}), production.origin, ['--output', inventoryFile, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const after = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.deepEqual(after.targets.map(target => target.url), before.targets.map(target => target.url));
  assert.deepEqual(after.targets[1].references.map(ref => ref.permalink), before.targets[1].references.map(ref => ref.permalink));
  assert.equal(after.discovery.github.verifiedAt, before.discovery.github.verifiedAt);
});

test('generation without a preview writes an inventory without comparing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-generate-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  const result = await spawnCli(['--import', 'data:text/javascript;base64,' + Buffer.from(transport(production.origin)).toString('base64'),
    'src/cli.ts', '--production', production.origin, '--auto-discover', '--discovery-mode', 'sitemap',
    '--external-discovery', 'github', '--github-org', 'acme', '--output', inventoryFile, '--json'],
    {...process.env, GH_SOURCE_TOKEN: 'g', GITHUB_OUTPUT: join(dir, 'output')});
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.rows, []);
  assert.match(report.summary, /targets inventoried/);
  assert.match(await readFile(join(dir, 'output'), 'utf8'), /comparison-complete=true/);
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.ok(inventory.targets.some(target => target.url === '/guide#keys'));
});

test('validates external discovery flags', async () => {
  const base = [process.execPath, 'src/cli.ts', '--production', 'https://docs.test'];
  const runArgs = args => spawnCli([...base.slice(1), ...args], process.env);
  const cases = [
    [['--external-discovery', 'sitemap', '--auto-discover'], /must be github/],
    [['--github-org', 'acme', '--auto-discover'], /require --external-discovery github/],
    [['--external-discovery', 'github', '--github-org', 'acme', '--preview', 'https://preview.test'], /requires --auto-discover/],
    [['--external-discovery', 'github', '--auto-discover'], /requires --github-org or --github-repo/],
    [['--external-discovery', 'github', '--github-org', 'bad org', '--auto-discover'], /organization/],
    [['--external-discovery', 'github', '--github-org', 'acme', '--preview', 'https://preview.test', '--github-max-results', '0', '--auto-discover'], /github-max-results/],
    [['--external-discovery', 'github', '--github-org', 'acme', '--preview', 'https://preview.test', '--github-max-requests', '2001', '--auto-discover'], /github-max-requests/],
    [['--file', 'x.csv'], /--production ORIGIN/]
  ];
  for (const [args, message] of cases) {
    const result = await runArgs(args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
  }
});

test('generation from a file records its targets in the inventory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-file-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const citations = join(dir, 'citations.txt');
  await writeFile(citations, 'https://docs.test/guide#keys\nhttps://docs.test/secret?token=hidden\n');
  const inventoryFile = join(dir, 'inventory.json');
  const result = await spawnCli(['src/cli.ts', '--production', 'https://docs.test', '--file', citations,
    '--output', inventoryFile, '--json'], {...process.env});
  assert.equal(result.status, 0, result.stderr);
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL('https://docs.test'));
  assert.deepEqual(inventory.targets.map(target => target.url), ['/guide#keys']);
  assert.deepEqual(inventory.targets[0].discoverySources, ['file']);
  assert.deepEqual(inventory.discovery.production, {method: 'file', coverage: 'complete'});
  assert.match(JSON.parse(result.stdout).summary, /1 targets inventoried/);
});

test('a refresh keeps its inventory when GitHub authentication fails', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-401-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  assert.equal((await run(dir, transport(production.origin), production.origin, ['--output', inventoryFile])).status, 1);
  const before = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  const result = await run(dir, transport(production.origin, {unauthorized: true}), production.origin,
    ['--output', inventoryFile, '--json']);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /retaining the existing inventory/);
  const after = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.deepEqual(after.targets, before.targets);
  assert.equal(after.discovery.github.coverage, 'partial');
  assert.equal(after.discovery.github.verifiedAt, before.discovery.github.verifiedAt);
});

test('excluded paths are never inspected or inventoried from external references', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-exclude-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  const result = await run(dir, transport(production.origin), production.origin,
    ['--exclude-path', '/extra', '--output', inventoryFile, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.rows.every(row => !row.path.startsWith('/extra')));
  assert.ok(report.external.warnings.some(warning => /outside the configured include\/exclude paths/.test(warning)));
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.ok(inventory.targets.every(target => target.url !== '/extra'));
});

test('source-repository references are preserved in generated inventories', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-source-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const inventoryFile = join(dir, 'inventory.json');
  const published = '2'.repeat(40), tree = '3'.repeat(40);
  const script = `globalThis.fetch = async (input, opts) => {
    const url = new URL(input);
    if (new Headers(opts.headers).get('authorization') !== 'Bearer g') throw new Error('missing token');
    if (url.pathname === '/repos/acme/docs/commits/HEAD') return Response.json({sha: '${published}', commit: {tree: {sha: '${tree}'}}});
    if (url.pathname === '/repos/acme/docs/git/trees/${tree}') return Response.json({tree: [{path: 'README.md', type: 'blob', mode: '100644', size: 40, sha: 'abc'}]});
    if (url.pathname === '/repos/acme/docs/git/blobs/abc') return Response.json({encoding: 'base64', content: ${JSON.stringify(Buffer.from('[Guide](https://docs.test/guide)').toString('base64'))}});
    throw new Error('unexpected request ' + url.href);
  };`;
  const result = await spawnCli(['--import', 'data:text/javascript;base64,' + Buffer.from(script).toString('base64'),
    'src/cli.ts', '--production', 'https://docs.test', '--source-repo', 'acme/docs', '--output', inventoryFile, '--json'],
    {...process.env, GH_SOURCE_TOKEN: 'g'});
  assert.equal(result.status, 0, result.stderr);
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL('https://docs.test'));
  assert.deepEqual(inventory.targets.map(target => target.url), ['/guide']);
  assert.deepEqual(inventory.targets[0].references.map(ref => ref.permalink),
    [`https://github.com/acme/docs/blob/${published}/README.md#L1`]);
  assert.deepEqual(inventory.discovery.production, {method: 'source', coverage: 'complete'});
});

test('external baselines fail closed when robots.txt is unreadable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-robots-'));
  const production = await startProduction({robots: 503});
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const result = await run(dir, transport(production.origin), production.origin, ['--json']);
  assert.equal(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.rows.every(row => row.verdict === 'inconclusive'));
  assert.ok(!production.requests.includes('/extra'));
  assert.ok(report.rows.every(row => !row.path.startsWith('/extra') || /blocked/.test(row.production)));
});

test('an empty robots.txt permits external baseline inspection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-empty-robots-'));
  const production = await startProduction({robotsBody: ''});
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const result = await run(dir, transport(production.origin), production.origin, ['--json']);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  const extra = report.rows.find(row => row.path === '/extra');
  assert.equal(extra.verdict, 'pass');
  assert.ok(production.requests.includes('/extra'));
});

test('external baselines inspect each document once for all fragments', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-baseline-groups-'));
  const production = await startProduction({extraBody: '<p>Extra</p><span id="a"></span><span id="b"></span>'});
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const result = await run(dir, transport(production.origin, {extraFragments: true}), production.origin, ['--json']);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  for (const path of ['/extra#a', '/extra#b']) assert.equal(report.rows.find(row => row.path === path).verdict, 'pass');
  assert.equal(production.requests.filter(path => path === '/extra').length, 1);
});

test('reloaded automatic inventories keep explicit #top anchor semantics', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-top-anchor-'));
  const production = await startProduction({topAnchor: true});
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventory = method => ({
    schemaVersion: 1, productionOrigin: production.origin + '/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method, coverage: 'complete'}},
    targets: [{url: '/guide#top', discoverySources: ['sitemap'], references: []}]
  });
  const automatic = join(dir, 'automatic.json');
  await writeFile(automatic, JSON.stringify(inventory('sitemap')));
  const runFile = file => spawnCli(['--import', 'data:text/javascript;base64,' + Buffer.from(transport(production.origin)).toString('base64'),
    'src/cli.ts', '--production', production.origin, '--preview', 'https://preview.test', '--file', file, '--json'], {...process.env});
  const strict = await runFile(automatic);
  assert.equal(strict.status, 1, strict.stderr);
  const row = JSON.parse(strict.stdout).rows.find(item => item.path === '/guide#top');
  assert.equal(row.verdict, 'regression');
  assert.equal(row.preview, 'missing HTML anchor');
  const manual = join(dir, 'manual.json');
  await writeFile(manual, JSON.stringify(inventory('file')));
  const lenient = await runFile(manual);
  assert.equal(lenient.status, 0, lenient.stderr);
  assert.equal(JSON.parse(lenient.stdout).rows[0].verdict, 'pass');
});

test('saved partial discovery coverage keeps discovery incomplete', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-partial-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const file = join(dir, 'inventory.json');
  await writeFile(file, JSON.stringify({
    schemaVersion: 1, productionOrigin: production.origin + '/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'sitemap', coverage: 'partial'}},
    targets: [{url: '/extra', discoverySources: ['sitemap'], references: []}]
  }));
  const result = await spawnCli(['--import', 'data:text/javascript;base64,' + Buffer.from(transport(production.origin)).toString('base64'),
    'src/cli.ts', '--production', production.origin, '--preview', 'https://preview.test', '--file', file, '--json'],
    {...process.env, GITHUB_OUTPUT: join(dir, 'output')});
  assert.equal(result.status, 2, result.stderr);
  assert.match(JSON.parse(result.stdout).summary, /saved inventory coverage partial/);
  assert.match(await readFile(join(dir, 'output'), 'utf8'), /discovery-complete=false/);
});

test('a file input merges into an existing output inventory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-merge-output-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const citations = join(dir, 'citations.txt');
  await writeFile(citations, 'https://docs.test/guide\n');
  const output = join(dir, 'existing.json');
  await writeFile(output, JSON.stringify({
    schemaVersion: 1, productionOrigin: 'https://docs.test/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'file', coverage: 'complete'}},
    targets: [{url: '/legacy-only', discoverySources: ['file'], references: []}]
  }));
  const result = await spawnCli(['src/cli.ts', '--production', 'https://docs.test', '--file', citations,
    '--output', output, '--json'], {...process.env});
  assert.equal(result.status, 0, result.stderr);
  const inventory = parseInventoryJson(await readFile(output, 'utf8'), new URL('https://docs.test'));
  assert.deepEqual(inventory.targets.map(target => target.url), ['/guide', '/legacy-only']);
});

test('refreshing drops legacy sensitive targets from the output inventory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-sensitive-output-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const citations = join(dir, 'citations.txt');
  await writeFile(citations, 'https://docs.test/guide\n');
  const output = join(dir, 'existing.json');
  await writeFile(output, JSON.stringify({
    schemaVersion: 1, productionOrigin: 'https://docs.test/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'file', coverage: 'complete'}},
    targets: [{url: '/legacy?token=hidden', discoverySources: ['file'], references: []},
      {url: '/guide', discoverySources: ['file'], references: []}]
  }));
  const result = await spawnCli(['src/cli.ts', '--production', 'https://docs.test', '--file', citations,
    '--output', output, '--json'], {...process.env});
  assert.equal(result.status, 0, result.stderr);
  const inventory = parseInventoryJson(await readFile(output, 'utf8'), new URL('https://docs.test'));
  assert.deepEqual(inventory.targets.map(target => target.url), ['/guide']);
  assert.doesNotMatch(await readFile(output, 'utf8'), /hidden/);
});

test('comparison-only runs without GitHub references do not throw', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-empty-comparison-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const result = await run(dir, transport(production.origin, {items: []}), production.origin, ['--json']);
  assert.doesNotMatch(result.stderr, /refusing to generate an empty inventory/);
  const report = JSON.parse(result.stdout);
  assert.equal(report.external.stats.references, 0);
  assert.match(await readFile(join(dir, 'output'), 'utf8'), /comparison-complete=true/);
});

test('a preview refresh compares retained inventory targets that are no longer discovered', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-retained-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  assert.equal((await run(dir, transport(production.origin), production.origin, ['--output', inventoryFile])).status, 1);
  const refreshed = await run(dir, transport(production.origin, {links: [`[Keys](${production.origin}/guide#keys)`]}),
    production.origin, ['--output', inventoryFile, '--json']);
  assert.equal(refreshed.status, 1, refreshed.stderr);
  const report = JSON.parse(refreshed.stdout);
  assert.equal(report.rows.find(row => row.path === '/extra').verdict, 'pass');
  assert.ok(report.external.warnings.some(warning => /retained inventory target/.test(warning)));
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.ok(inventory.targets.some(target => target.url === '/extra'));
});

test('robots-disallowed external targets are never saved', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-robots-target-'));
  const production = await startProduction({robotsBody: 'User-agent: *\nDisallow: /extra\n'});
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  const result = await run(dir, transport(production.origin), production.origin, ['--output', inventoryFile, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.rows.every(row => !row.path.startsWith('/extra')));
  assert.ok(report.external.warnings.some(warning => /disallowed by robots.txt/.test(warning)));
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.ok(inventory.targets.every(target => !target.url.startsWith('/extra')));
});

test('refresh drops retained external targets newly disallowed by robots.txt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-robots-retained-'));
  const production = await startProduction({robotsBody: 'User-agent: *\nDisallow: /extra\n'});
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  const reference = path => ({provider: 'github', repository: 'acme/docs', commit, path, line: 1,
    permalink: `https://github.com/acme/docs/blob/${commit}/${path}#L1`, verifiedAt: '2026-12-10T00:00:00.000Z'});
  await writeFile(inventoryFile, JSON.stringify({
    schemaVersion: 1, productionOrigin: production.origin + '/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'sitemap', coverage: 'complete'},
      github: {coverage: 'complete', verifiedAt: '2026-12-10T00:00:00.000Z', scopes: ['org:acme']}},
    targets: [{url: '/extra', discoverySources: ['github'], references: [reference('README.md')]}]
  }));
  const result = await run(dir, transport(production.origin, {links: [`[Keys](${production.origin}/guide#keys)`]}),
    production.origin, ['--output', inventoryFile, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.external.warnings.some(warning => /retained external target\(s\) disallowed/.test(warning)));
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.ok(inventory.targets.every(target => target.url !== '/extra'));
});

test('robots deadline exhaustion preserves retained inventory targets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-robots-deadline-retained-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  const reference = {provider: 'github', repository: 'acme/docs', commit, path: 'README.md', line: 1,
    permalink: `https://github.com/acme/docs/blob/${commit}/README.md#L1`, verifiedAt: '2026-12-10T00:00:00.000Z'};
  await writeFile(inventoryFile, JSON.stringify({
    schemaVersion: 1, productionOrigin: production.origin + '/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'sitemap', coverage: 'complete'},
      github: {coverage: 'complete', verifiedAt: '2026-12-10T00:00:00.000Z', scopes: ['org:acme']}},
    targets: [{url: '/extra', discoverySources: ['github'], references: [reference]}]
  }));
  const result = await run(dir, transport(production.origin, {items: [], searchDelay: 1500}), production.origin,
    ['--discovery-timeout', '1000', '--output', inventoryFile, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.ok(inventory.targets.some(target => target.url === '/extra'));
  assert.equal(inventory.discovery.github.coverage, 'partial');
  assert.equal(inventory.discovery.production.coverage, 'partial');
});

test('robots deadline exhaustion during generation writes partial coverage', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-robots-deadline-generation-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  const result = await run(dir, transport(production.origin, {contentDelay: 1500}), production.origin,
    ['--discovery-timeout', '1000', '--output', inventoryFile, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.equal(inventory.discovery.github.coverage, 'partial');
  assert.equal(inventory.discovery.production.coverage, 'partial');
  assert.match(await readFile(join(dir, 'output'), 'utf8'), /discovery-complete=false/);
});

test('GitHub discovery shares the production discovery deadline', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-shared-deadline-'));
  const production = await startProduction({sitemapDelay: 800});
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  const result = await run(dir, transport(production.origin, {searchDelay: 400}), production.origin,
    ['--discovery-timeout', '1000', '--output', inventoryFile, '--json']);
  // The GitHub phase must not receive a fresh budget after production discovery consumed the shared deadline.
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /refusing to generate an empty inventory/);
  await assert.rejects(readFile(inventoryFile));
});

test('unreadable robots.txt preserves retained inventory targets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-robots-unreadable-retained-'));
  const production = await startProduction({robots: 503});
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  const reference = {provider: 'github', repository: 'acme/docs', commit, path: 'README.md', line: 1,
    permalink: `https://github.com/acme/docs/blob/${commit}/README.md#L1`, verifiedAt: '2026-12-10T00:00:00.000Z'};
  await writeFile(inventoryFile, JSON.stringify({
    schemaVersion: 1, productionOrigin: production.origin + '/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'sitemap', coverage: 'complete'},
      github: {coverage: 'complete', verifiedAt: '2026-12-10T00:00:00.000Z', scopes: ['org:acme']}},
    targets: [{url: '/extra', discoverySources: ['github'], references: [reference]}]
  }));
  const result = await run(dir, transport(production.origin, {links: [`[Keys](${production.origin}/guide#keys)`]}),
    production.origin, ['--output', inventoryFile, '--json']);
  assert.equal(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.external.warnings.some(warning => /robots.txt could not be read/.test(warning)));
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  assert.ok(inventory.targets.some(target => target.url === '/extra'));
  assert.equal(inventory.discovery.github.coverage, 'partial');
  assert.equal(inventory.discovery.production.coverage, 'partial');
});

test('retained automatic inventories keep explicit #top anchor verification', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-retained-top-'));
  const production = await startProduction({topAnchor: true});
  const preview = await startProduction({topAnchor: false});
  t.after(async () => { await production.close(); await preview.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  await writeFile(inventoryFile, JSON.stringify({
    schemaVersion: 1, productionOrigin: production.origin + '/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'sitemap', coverage: 'complete'}},
    targets: [{url: '/guide#top', discoverySources: ['sitemap'], references: []}]
  }));
  const citations = join(dir, 'citations.txt');
  await writeFile(citations, `${production.origin}/extra\n`);
  const result = await spawnCli(['src/cli.ts', '--production', production.origin, '--preview', preview.origin,
    '--file', citations, '--output', inventoryFile, '--json'], {...process.env, GITHUB_OUTPUT: join(dir, 'output')});
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.rows.find(row => row.path === '/guide#top').verdict, 'regression');
});

test('external baselines follow redirects through in-scope ancestor corridors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-corridor-'));
  const production = await startProduction({sitemapPath: '/docs/real', corridor: true});
  const preview = await startProduction({sitemapPath: '/docs/real', corridor: true});
  t.after(async () => { await production.close(); await preview.close(); await rm(dir, {recursive: true, force: true}); });
  const result = await spawnCli(['--import', 'data:text/javascript;base64,' +
    Buffer.from(transport(production.origin, {links: [`[Keys](${production.origin}/docs/guide#keys)`],
      previewOrigin: preview.origin})).toString('base64'),
    'src/cli.ts', '--production', production.origin, '--preview', preview.origin, '--auto-discover',
    '--discovery-mode', 'sitemap', '--external-discovery', 'github', '--github-org', 'acme',
    '--include-path', '/docs/*', '--json'],
    {...process.env, GH_SOURCE_TOKEN: 'g', GITHUB_OUTPUT: join(dir, 'output')});
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const guide = report.rows.find(row => row.path === '/docs/guide#keys');
  assert.equal(guide.verdict, 'pass');
  assert.ok(production.requests.includes('/docs'));
  assert.ok(production.requests.includes('/docs/real'));
});

test('merges references when distinct URLs share a relative target', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-relative-target-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const inventoryFile = join(dir, 'inventory.json');
  const links = [`[A](${production.origin}/guide)`, `[B](${production.origin}/guide#)`];
  const result = await run(dir, transport(production.origin, {links}), production.origin, ['--output', inventoryFile, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const inventory = parseInventoryJson(await readFile(inventoryFile, 'utf8'), new URL(production.origin));
  const guide = inventory.targets.find(target => target.url === '/guide');
  assert.equal(guide.references.length, 2);
});

test('structured JSON output keeps every source for a target', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-sources-'));
  const production = await startProduction();
  t.after(async () => { await production.close(); await rm(dir, {recursive: true, force: true}); });
  const links = Array.from({length: 6}, () => `[Keys](${production.origin}/guide#keys)`);
  const result = await run(dir, transport(production.origin, {links}), production.origin, ['--json']);
  assert.equal(result.status, 1, result.stderr);
  const row = JSON.parse(result.stdout).rows.find(item => item.path === '/guide#keys');
  assert.equal(row.sources.length, 6);
});

test('merging a text inventory preserves the existing discovery metadata', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-text-merge-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const citations = join(dir, 'citations.txt');
  await writeFile(citations, 'https://docs.test/guide\n');
  const output = join(dir, 'existing.json');
  await writeFile(output, JSON.stringify({
    schemaVersion: 1, productionOrigin: 'https://docs.test/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'sitemap', coverage: 'partial'},
      github: {coverage: 'partial', verifiedAt: '2026-12-10T00:00:00.000Z', scopes: ['org:acme']}},
    targets: [{url: '/legacy', discoverySources: ['sitemap'], references: []}]
  }));
  const result = await spawnCli(['src/cli.ts', '--production', 'https://docs.test', '--file', citations,
    '--output', output, '--json'], {...process.env, GITHUB_OUTPUT: join(dir, 'output')});
  assert.equal(result.status, 0, result.stderr);
  const inventory = parseInventoryJson(await readFile(output, 'utf8'), new URL('https://docs.test'));
  assert.deepEqual(inventory.discovery.production, {method: 'sitemap', coverage: 'partial'});
  assert.deepEqual(inventory.discovery.github, {coverage: 'partial', verifiedAt: '2026-12-10T00:00:00.000Z',
    scopes: ['org:acme']});
  assert.match(await readFile(join(dir, 'output'), 'utf8'), /discovery-complete=false/);
});

test('re-exporting a JSON inventory keeps per-target discovery sources', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-sources-json-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const input = join(dir, 'input.json');
  await writeFile(input, JSON.stringify({
    schemaVersion: 1, productionOrigin: 'https://docs.test/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'sitemap', coverage: 'complete'}},
    targets: [{url: '/guide', discoverySources: ['github'], references: []}]
  }));
  const output = join(dir, 'output.json');
  const result = await spawnCli(['src/cli.ts', '--production', 'https://docs.test', '--file', input,
    '--output', output, '--json'], {...process.env});
  assert.equal(result.status, 0, result.stderr);
  const inventory = parseInventoryJson(await readFile(output, 'utf8'), new URL('https://docs.test'));
  assert.deepEqual(inventory.targets[0].discoverySources, ['github']);
});

test('re-exporting a JSON inventory preserves its saved discovery metadata', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-reexport-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const input = join(dir, 'input.json');
  await writeFile(input, JSON.stringify({
    schemaVersion: 1, productionOrigin: 'https://docs.test/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'sitemap', coverage: 'partial'},
      github: {coverage: 'partial', verifiedAt: '2026-12-10T00:00:00.000Z', scopes: ['org:acme']}},
    targets: [{url: '/guide', discoverySources: ['sitemap'], references: []}]
  }));
  const output = join(dir, 'output.json');
  const result = await spawnCli(['src/cli.ts', '--production', 'https://docs.test', '--file', input,
    '--output', output, '--json'], {...process.env});
  assert.equal(result.status, 0, result.stderr);
  const inventory = parseInventoryJson(await readFile(output, 'utf8'), new URL('https://docs.test'));
  assert.deepEqual(inventory.discovery.production, {method: 'sitemap', coverage: 'partial'});
  assert.deepEqual(inventory.discovery.github, {coverage: 'partial', verifiedAt: '2026-12-10T00:00:00.000Z',
    scopes: ['org:acme']});
});

test('merged truncation downgrades saved coverage and discovery completeness', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-merge-truncation-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const inventory = prefix => ({
    schemaVersion: 1, productionOrigin: 'https://docs.test/', generatedAt: '2026-12-10T00:00:00.000Z',
    discovery: {production: {method: 'file', coverage: 'complete'},
      github: {coverage: 'complete', verifiedAt: '2026-12-10T00:00:00.000Z', scopes: ['org:acme']}},
    targets: [{url: '/guide', discoverySources: ['github'], references: Array.from({length: 60}, (_, index) => ({
      provider: 'github', repository: 'acme/docs', commit, path: `${prefix}${index}.md`,
      permalink: `https://github.com/acme/docs/blob/${commit}/${prefix}${index}.md`,
      verifiedAt: '2026-12-10T00:00:00.000Z'
    }))}]
  });
  const input = join(dir, 'input.json'), output = join(dir, 'output.json');
  await writeFile(input, JSON.stringify(inventory('a')));
  await writeFile(output, JSON.stringify(inventory('b')));
  const result = await spawnCli(['src/cli.ts', '--production', 'https://docs.test', '--file', input,
    '--output', output, '--json'], {...process.env, GITHUB_OUTPUT: join(dir, 'gh-output')});
  assert.equal(result.status, 0, result.stderr);
  const merged = parseInventoryJson(await readFile(output, 'utf8'), new URL('https://docs.test'));
  assert.equal(merged.discovery.github.coverage, 'partial');
  assert.equal(merged.discovery.production.coverage, 'partial');
  assert.match(await readFile(join(dir, 'gh-output'), 'utf8'), /discovery-complete=false/);
  assert.match(JSON.parse(result.stdout).summary, /saved inventory coverage partial/);
});

test('refresh workflow example never pushes to a protected branch directly', async () => {
  const yaml = await readFile('examples/workflows/refresh-inventory.yml', 'utf8');
  assert.match(yaml, /^on:\n  schedule:/m);
  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /permissions:\n  contents: write\n  pull-requests: write/);
  assert.ok(yaml.includes('inventory-output: citation-inventory.json'));
  assert.ok(yaml.includes('git fetch --depth=1 origin "$BRANCH"'));
  assert.ok(yaml.includes('FETCH_HEAD:citation-inventory.json'));
  assert.ok(yaml.includes('gh pr create'));
  assert.doesNotMatch(yaml, /git push origin (main|master)/);
  const action = await readFile('action.yml', 'utf8');
  assert.ok(action.indexOf('--github-org') < action.indexOf('--external-discovery'),
    'github-org must be forwarded so the CLI rejects it without external-discovery');
});
