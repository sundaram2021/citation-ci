import test from 'node:test';
import assert from 'node:assert/strict';
import {discoverExternal, validateGitHubScope} from '../src/github-search.ts';

const site = new URL('https://docs.test');
const commit = 'd'.repeat(40);
const blob = 'a'.repeat(40);

function file(content, sha = blob) {
  return Response.json({type: 'file', encoding: 'base64', size: Buffer.byteLength(content),
    sha, content: Buffer.from(content).toString('base64')});
}

function search(items, extra = {}) {
  return Response.json({total_count: items.length, incomplete_results: false, items, ...extra});
}

function item(repository, path, sha = blob) {
  return {path, sha, repository: {full_name: repository, private: false}};
}

const options = org => ({org, deadline: Date.now() + 10000, token: 't', now: () => Date.now()});

test('searches by hostname phrase and verifies parsed links', async () => {
  const requests = [];
  const get = async (input, init) => {
    const url = new URL(input);
    requests.push(url.href);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer t');
    assert.equal(new Headers(init.headers).get('x-github-api-version'), '2022-11-28');
    if (url.pathname === '/search/code') {
      assert.equal(url.searchParams.get('q'), '"docs.test" in:file org:acme');
      assert.equal(url.searchParams.get('per_page'), '100');
      assert.equal(url.searchParams.get('page'), '1');
      return search([item('acme/docs', 'README.md'), item('acme/docs', 'image.png', 'b'.repeat(40)),
        item('other/repo', 'README.md')]);
    }
    if (url.pathname === '/repos/acme/docs/commits/HEAD') return Response.json({sha: commit});
    if (url.pathname === '/repos/acme/docs/contents/README.md') {
      assert.equal(url.searchParams.get('ref'), commit);
      return file('[Guide](https://docs.test/guide#keys)\n[Bad](https://other.test/x)\n[Rel](/rel)\n[Deep](https://docs.test/deep)\n');
    }
    throw new Error('unexpected request ' + url.href);
  };
  const result = await discoverExternal(site, options('acme'), get);
  assert.equal(result.coverage, 'complete');
  assert.deepEqual([...result.references.keys()].sort(), ['https://docs.test/deep', 'https://docs.test/guide#keys']);
  const guide = result.references.get('https://docs.test/guide#keys')[0];
  assert.equal(guide.line, 1);
  assert.equal(guide.repo, 'acme/docs');
  assert.equal(guide.commit, commit);
  assert.equal(guide.permalink, `https://github.com/acme/docs/blob/${commit}/README.md#L1`);
  assert.equal(guide.provider, 'github');
  assert.match(guide.verifiedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(result.stats, {searchRequests: 1, fileRequests: 1, requests: 3, repositories: 1, files: 1,
    skippedFiles: 1, changedFiles: 0, references: 2});
  assert.equal(result.warnings.length, 0);
  assert.equal(requests.length, 3);
});

test('reports partial coverage for incomplete results', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') return search([item('acme/docs', 'README.md')], {incomplete_results: true, total_count: 400});
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return file('[Guide](https://docs.test/guide)');
  };
  const result = await discoverExternal(site, {...options('acme'), maxResults: 100}, get);
  assert.equal(result.coverage, 'partial');
  assert.ok(result.warnings.some(warning => /incomplete/.test(warning)));
});

test('stays complete when non-Markdown matches are paginated past the file cap', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      const page = Number(url.searchParams.get('page'));
      const items = Array.from({length: 100}, (_, index) => item('acme/docs', `doc${page}-${index}.txt`));
      if (page === 1) items[0] = item('acme/docs', 'README.md');
      return search(items, {total_count: 400});
    }
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return file('[Guide](https://docs.test/guide)');
  };
  const result = await discoverExternal(site, {...options('acme'), maxResults: 100, maxRequests: 300}, get);
  assert.equal(result.coverage, 'complete');
  assert.equal(result.stats.searchRequests, 4);
  assert.equal(result.stats.files, 1);
  assert.equal(result.warnings.length, 0);
});

test('reports partial coverage when the search index exceeds 1000 matches', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      const page = Number(url.searchParams.get('page'));
      return search(Array.from({length: 100}, (_, index) => item('acme/docs', `doc${page}-${index}.txt`)), {total_count: 1500});
    }
    throw new Error('unexpected request');
  };
  const result = await discoverExternal(site, {...options('acme'), maxRequests: 300}, get);
  assert.equal(result.coverage, 'partial');
  assert.equal(result.stats.searchRequests, 10);
  assert.ok(result.warnings.some(warning => /1500 files/.test(warning)));
});

test('paginates until a short page and deduplicates candidate files', async () => {
  const pages = new Map();
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      const page = Number(url.searchParams.get('page'));
      pages.set(page, (pages.get(page) ?? 0) + 1);
      const items = page === 1 ? Array.from({length: 100}, (_, index) => item('acme/docs', `doc${index}.md`)) :
        [item('acme/docs', 'last.md')];
      return search(items, {total_count: 101});
    }
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return file('[Guide](https://docs.test/guide)');
  };
  const result = await discoverExternal(site, {...options('acme'), maxRequests: 300}, get);
  assert.deepEqual([...pages.keys()], [1, 2]);
  assert.equal(result.stats.searchRequests, 2);
  assert.equal(result.stats.files, 101);
});

test('stops at the request budget and keeps verified references', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') return search([item('acme/docs', 'README.md')]);
    throw new Error('unexpected request');
  };
  const result = await discoverExternal(site, {...options('acme'), maxRequests: 1}, get);
  assert.equal(result.coverage, 'partial');
  assert.ok(result.warnings.some(warning => /request limit/.test(warning)));
  assert.equal(result.stats.requests, 1);
  assert.equal(result.references.size, 0);
});

test('retries one rate-limited response within the Retry-After window', async () => {
  let attempts = 0;
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      if (attempts++ === 0) return new Response('{}', {status: 403, headers: {'x-ratelimit-remaining': '0', 'retry-after': '0.05'}});
      return search([]);
    }
    throw new Error('unexpected request');
  };
  const result = await discoverExternal(site, options('acme'), get);
  assert.equal(attempts, 2);
  assert.equal(result.stats.requests, 2);
  assert.equal(result.coverage, 'complete');
});

test('rejects invalid scopes, missing tokens and authentication failures', async () => {
  assert.throws(() => validateGitHubScope(undefined, undefined), /requires --github-org or --github-repo/);
  assert.throws(() => validateGitHubScope('bad org', undefined), /organization/);
  assert.throws(() => validateGitHubScope(undefined, 'owner'), /owner\/name/);
  assert.throws(() => validateGitHubScope(undefined, 'owner/..'), /owner\/name/);
  assert.throws(() => validateGitHubScope(undefined, 'owner/repo/'), /owner\/name/);
  const saved = process.env.GH_SOURCE_TOKEN;
  delete process.env.GH_SOURCE_TOKEN;
  try {
    await assert.rejects(discoverExternal(site, {org: 'acme', deadline: Date.now() + 1000, token: ''}), /GH_SOURCE_TOKEN/);
  } finally {
    if (saved !== undefined) process.env.GH_SOURCE_TOKEN = saved;
  }
  await assert.rejects(discoverExternal(site, options('acme'), async () => new Response('{}', {status: 401})), /401/);
});

test('rethrows authentication and permission failures from file workers', async () => {
  const commitsForbidden = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') return search([item('acme/docs', 'README.md')]);
    return new Response('{}', {status: 401});
  };
  await assert.rejects(discoverExternal(site, options('acme'), commitsForbidden), /401/);
  const contentsForbidden = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') return search([item('acme/docs', 'README.md')]);
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return new Response('{}', {status: 403});
  };
  await assert.rejects(discoverExternal(site, options('acme'), contentsForbidden), /403/);
});

test('ignores blob links that cannot become origin-relative targets', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') return search([item('acme/docs', 'README.md')]);
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return file(`[Blob](blob:https://docs.test/123)\n[Guide](https://docs.test/guide)\n`);
  };
  const result = await discoverExternal(site, options('acme'), get);
  assert.deepEqual([...result.references.keys()], ['https://docs.test/guide']);
});

test('skips unsupported entries, foreign repositories and changed files', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      return search([item('acme/docs', 'README.md', 'e'.repeat(40)), item('acme/docs', '../escape.md'),
        item('acme/docs', 'x'.repeat(2000) + '.md')]);
    }
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return file('[Guide](https://docs.test/guide)');
  };
  const result = await discoverExternal(site, options('acme'), get);
  assert.equal(result.coverage, 'partial');
  assert.equal(result.stats.files, 1);
  assert.equal(result.stats.changedFiles, 1);
  assert.ok(result.warnings.length >= 1);
  assert.ok(result.warnings.every(warning => warning.length <= 512));
});

test('handles MDX content and rejects oversized or unsupported file responses', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      return search([item('acme/docs', 'guide.mdx'), item('acme/docs', 'big.md'), item('acme/docs', 'binary.md')]);
    }
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    if (url.pathname.endsWith('guide.mdx')) return file("export const meta = {title: 'Guide'}\n\n[Guide](https://docs.test/guide)\n");
    if (url.pathname.endsWith('big.md')) return Response.json({type: 'file', encoding: 'base64', size: 2 * 1024 * 1024,
      sha: blob, content: Buffer.from('[x](https://docs.test/x)').toString('base64')});
    return Response.json({type: 'file', encoding: 'none', size: 4, sha: blob, content: ''});
  };
  const result = await discoverExternal(site, options('acme'), get);
  assert.equal(result.stats.files, 1);
  assert.equal(result.stats.skippedFiles, 2);
  assert.equal(result.references.get('https://docs.test/guide')[0].line, 3);
  assert.equal(result.coverage, 'partial');
});

test('honors the deadline and reports bounded warnings', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      return search(Array.from({length: 20}, (_, index) => item('acme/docs', `../${index}.md`)));
    }
    throw new Error('unexpected request');
  };
  const result = await discoverExternal(site, {org: 'acme', deadline: Date.now() + 10000, token: 't', maxResults: 1000}, get);
  assert.ok(result.warnings.length <= 51);
  assert.equal(result.references.size, 0);
  const expired = await discoverExternal(site, {org: 'acme', deadline: Date.now() - 1, token: 't'},
    async () => { throw new Error('must not request'); });
  assert.equal(expired.coverage, 'partial');
  assert.ok(expired.warnings.some(warning => /deadline/.test(warning)));
});

test('marks a search that reaches its result limit partial', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') return search([item('acme/docs', 'a.md'), item('acme/docs', 'b.md')]);
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return file('[Guide](https://docs.test/guide)');
  };
  const result = await discoverExternal(site, {...options('acme'), maxResults: 1}, get);
  assert.equal(result.coverage, 'partial');
  assert.ok(result.warnings.some(warning => /1-file limit/.test(warning)));
  assert.equal(result.stats.files, 1);
});

test('marks skipped scopes partial when the first scope fills the result limit', async () => {
  const queries = [];
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      queries.push(url.searchParams.get('q'));
      return search([item('acme/docs', 'a.md'), item('acme/docs', 'b.md')]);
    }
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return file('[Guide](https://docs.test/guide)');
  };
  const result = await discoverExternal(site, {...options('acme'), repo: 'acme/docs', maxResults: 1}, get);
  assert.equal(result.coverage, 'partial');
  assert.equal(queries.length, 1);
  assert.ok(result.warnings.some(warning => /before searching every scope/.test(warning)));
});

test('keeps complete coverage when matches exactly fill the result cap', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') return search([item('acme/docs', 'a.md'), item('acme/docs', 'b.md')]);
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return file('[Guide](https://docs.test/guide)');
  };
  const result = await discoverExternal(site, {...options('acme'), maxResults: 2}, get);
  assert.equal(result.coverage, 'complete');
  assert.equal(result.stats.files, 2);
});

test('retries a secondary rate limit returned as 403 with Retry-After', async () => {
  let attempts = 0;
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      if (attempts++ === 0) return new Response('{}', {status: 403, headers: {'retry-after': '0.05'}});
      return search([]);
    }
    throw new Error('unexpected request');
  };
  const result = await discoverExternal(site, options('acme'), get);
  assert.equal(attempts, 2);
  assert.equal(result.coverage, 'complete');
});

test('skips private repositories and keeps earlier candidates after a transient search failure', async () => {
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      if (url.searchParams.get('page') === '2') return new Response('bad gateway', {status: 502});
      return search([item('acme/docs', 'README.md'),
        {path: 'secret.md', sha: blob, repository: {full_name: 'acme/private', private: true}},
        ...Array.from({length: 99}, (_, index) => item('acme/docs', `doc${index}.md`))], {total_count: 101});
    }
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    return file('[Guide](https://docs.test/guide)');
  };
  const result = await discoverExternal(site, options('acme'), get);
  assert.equal(result.coverage, 'partial');
  assert.deepEqual([...result.references.keys()], ['https://docs.test/guide']);
  assert.ok(result.stats.files >= 1);
  assert.ok(result.warnings.some(warning => /private or unclassified/.test(warning)));
  assert.ok(result.warnings.some(warning => /stopped early: GitHub code search returned HTTP 502/.test(warning)));
});

test('finishes in-flight file reads when the request budget is exhausted', async () => {
  let active = 0, peak = 0;
  const get = async input => {
    const url = new URL(input);
    if (url.pathname === '/search/code') {
      return search(Array.from({length: 4}, (_, index) => item('acme/docs', `guide${index}.md`)));
    }
    if (url.pathname.endsWith('/commits/HEAD')) return Response.json({sha: commit});
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    return file('[Guide](https://docs.test/guide)');
  };
  const result = await discoverExternal(site, {...options('acme'), maxRequests: 3}, get);
  assert.equal(result.coverage, 'partial');
  assert.equal(active, 0);
  assert.ok(result.stats.references >= 1);
  assert.equal(result.stats.requests, 3);
  assert.ok(result.stats.files >= 1);
  assert.ok(peak >= 1);
});
