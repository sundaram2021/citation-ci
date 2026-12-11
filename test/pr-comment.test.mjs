import test from 'node:test';
import assert from 'node:assert/strict';
import {publish} from '../scripts/pr-comment.mjs';

const env = {GITHUB_API_URL:'https://api.github.com', GITHUB_SERVER_URL:'https://github.com',
  GITHUB_REPOSITORY:'org/docs', GITHUB_WORKFLOW:'Links', GITHUB_JOB:'docs', GITHUB_RUN_ID:'123'};
const pr = {number:7, head:{sha:'a'.repeat(40), repo:{full_name:'org/docs'}}};
const clean = {summary:'1 checked, 0 new regressions, 0 inconclusive', findings:[]};
const broken = {summary:'1 checked <regression> & review', findings:[
  {verdict:'regression', path:'/docs#keys', production:'HTTP 200', preview:'missing HTML anchor'}
]};

test('PR comment lifecycle, ownership, pagination and stale runs', async () => {
  const comments = Array.from({length:100}, (_, id) => ({id, user:{login:'reader'}, body:'discussion'}));
  const writes = [];
  let current = pr.head.sha;
  async function api(url, options) {
    const headers = new Headers(options.headers);
    assert.equal(headers.get('user-agent'),'citation-ci');
    assert.equal(headers.get('accept'),'application/vnd.github+json');
    assert.equal(headers.get('x-github-api-version'),'2022-11-28');
    const path = new URL(url);
    if (options.method === 'GET') {
      if (path.pathname.endsWith('/pulls/7')) return Response.json({head:{sha:current}});
      const offset = (Number(path.searchParams.get('page')) - 1) * 100;
      return Response.json(comments.slice(offset, offset + 100));
    }
    const body = JSON.parse(options.body).body;
    writes.push(options.method);
    if (options.method === 'POST') comments.push({id:101, user:{login:'github-actions[bot]'}, body});
    else {
      assert.ok(path.pathname.endsWith('/issues/comments/101'));
      comments.at(-1).body = body;
    }
    return Response.json({});
  }
  const run = report => publish(env, {pull_request:pr}, report, api);
  await run(clean);
  await run(broken);
  assert.match(comments.at(-1).body, /missing HTML anchor/);
  assert.match(comments.at(-1).body, /&lt;regression&gt; &amp; review/);
  comments[0].body = comments.at(-1).body;
  await run(broken);
  await run(clean);
  assert.match(comments.at(-1).body, /0 new regressions/);
  assert.doesNotMatch(comments.at(-1).body, /missing HTML anchor/);
  await run(undefined);
  assert.match(comments.at(-1).body, /Comparison incomplete/);
  current = 'b'.repeat(40);
  await run(broken);
  assert.deepEqual(writes, ['POST','PATCH','PATCH']);
});

test('fork events skip GitHub API calls', async () => {
  await publish(env, {pull_request:{...pr,head:{...pr.head,repo:{full_name:'fork/docs'}}}}, broken,
    () => assert.fail('unexpected request'));
});

test('renders bounded, escaped external references', async () => {
  const sources = Array.from({length: 5}, (_, index) => ({
    repo: 'acme/docs', commit: 'd'.repeat(40), path: 'guide.md', line: index + 1,
    permalink: `https://github.com/acme/docs/blob/${'d'.repeat(40)}/guide.md#L${index + 1}`}));
  sources.push({...sources[0], permalink: 'https://github.com/acme/docs/blob/' + 'd'.repeat(40) + '/' + 'x'.repeat(600)});
  const comments = [];
  async function api(url, options) {
    const path = new URL(url);
    if (options.method === 'GET') {
      if (path.pathname.endsWith('/pulls/7')) return Response.json({head: {sha: pr.head.sha}});
      return Response.json(comments);
    }
    comments.push({id: 1, user: {login: 'github-actions[bot]'}, body: JSON.parse(options.body).body});
    return Response.json({});
  }
  await publish(env, {pull_request: pr}, {summary: '1 checked', findings: [{verdict: 'regression', path: '/guide',
    production: 'HTTP 200', preview: 'missing HTML anchor', sources}]}, api);
  const body = comments.at(-1).body;
  assert.match(body, /References: <a href="https:\/\/github.com\/acme\/docs\/blob\/d{40}\/guide.md#L1">acme\/docs\/guide.md:1<\/a>/);
  assert.match(body, /and 3 more/);
  assert.doesNotMatch(body, /x{600}/);
  assert.equal((body.match(/<a href=/g) ?? []).length, 3);
});
