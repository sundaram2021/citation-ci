import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspect, inspectDocument, site, verdict } from '../src/check.ts';
import { inventory } from '../src/inventory.ts';

let server, origin, dir;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ci-test-'));
  server = createServer((req, res) => {
    switch (req.url) {
      case '/canonical/': return res.writeHead(308, {location:'/canonical'}).end();
      case '/via-retired': return res.writeHead(302, {location:'/home#okay'}).end();
      case '/home-section': return res.writeHead(308, {location:'/#okay'}).end();
      case '/lost-fragment': return res.writeHead(308, {location:'/docs#'}).end();
      case '/dead': return res.writeHead(410).end();
      case '/blocked': return res.writeHead(403).end();
      case '/docs/explicit': return res.writeHead(302, {location:'/docs#okay'}).end();
      case '/docs/indirect': return res.writeHead(302, {location:'/docs/intro#okay'}).end();
      case '/redirect-non-heading': return res.writeHead(302, {location:'/non-heading#target'}).end();
      case '/docs/intro': return res.writeHead(308, {location:'/docs'}).end();
      case '/home': return res.writeHead(301, {location:'/'}).end();
      case '/move': return res.writeHead(308, {location:'/docs'}).end();
      case '/new-id': return res.writeHead(308, {location:'/docs#okay'}).end();
      case '/loop': return res.writeHead(302, {location:'/loop'}).end();
      case '/external': return res.writeHead(307, {location:'https://other.invalid'}).end();
      default: res.writeHead(200, {'content-type':'text/html'}).end(
        '<!-- <a id="fake"> --><h1 id="okay">Docs</h1><a name="a&amp;b"></a>');
    }
  });

  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  origin = site('http://127.0.0.1:' + server.address().port);
});
after(async () => { server.close(); await rm(dir, {recursive:true, force:true}); });
for (const [path, state] of [
  ['/canonical/','ok'], ['/docs/','ok'], ['/home-section#okay','ok'], ['/lost-fragment#okay','broken'],
  ['/docs','ok'], ['/docs/intro','broken'], ['/docs/intro#okay','unknown'], ['/docs/intro#gone','broken'],
  ['/docs/explicit#old','ok'], ['/docs/indirect#old','unknown'], ['/dead','broken'], ['/blocked','unknown'], ['/home','broken'], ['/home#okay','broken'], ['/home#top','broken'], ['/via-retired#okay','broken'],
  ['/move#okay','ok'], ['/move#gone','broken'], ['/new-id#gone','ok'], ['/docs#fake','broken'],
  ['/docs#a%26b','ok'], ['/loop','broken'], ['/external','unknown'], ['/docs#:~:text=Docs','unknown']
]) {
  test('inspect ' + path, async () => assert.equal((await inspect(new URL(path, origin), origin)).state, state));
}
test('production discovery validates redirect fragments against non-heading IDs', async t => {
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname === '/redirect-non-heading')
      return new Response(null, {status:302, headers:{location:'/non-heading#target'}});
    return new Response('<div id="target">Target</div>', {headers:{'content-type':'text/html'}});
  });
  const [finding] = await inspectDocument([new URL('/redirect-non-heading', origin)], origin, {
    anchorSink:new Set(), anchorMode:'headings', onDocumentLinks:()=>true
  });
  assert.equal(finding.state, 'ok');
  assert.equal(verdict(finding, {state:'broken', detail:'missing HTML anchor'}), 'regression');
});

test('bounds link resolution and reports when the caller stops consuming links', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(
    '<a href="/one">one</a><a href="/two">two</a><a href="/three">three</a>',
    {headers:{'content-type':'text/html'}}));
  const links = [];
  let linkLimit = 0;
  await inspectDocument([new URL('/links', origin)], origin, {
    onDocumentLinks:(_documentUrl, link)=>{
      if (links.length === 2) return false;
      links.push(link.pathname);
      return true;
    },
    onDocumentLinkLimit:()=>{ linkLimit++; }
  });
  assert.deepEqual(links, ['/one', '/two']);
  assert.equal(linkLimit, 1);
});
for (const status of [204, 205]) {
  test(`HTTP ${status} on preview regresses a working document`, async t => {
    const url = new URL('/docs', origin);
    const live = await inspect(url, origin);
    t.mock.method(globalThis, 'fetch', async () => new Response(null, {status}));
    assert.equal(verdict(live, await inspect(url, origin)), 'regression');
  });
}
test('baseline determines whether a failure is new', () => {
  for (const [a,b,result] of [['ok','broken','regression'],['broken','broken','pre-existing'],
    ['broken','ok','fixed'],['unknown','ok','inconclusive'],['ok','unknown','inconclusive']]) {
    assert.equal(verdict({state:a}, {state:b}), result);
  }
});
test('CSV preserves fragments and merges duplicate observations', async () => {
  const file = join(dir, 'observed.csv');
  const url = new URL('/guide?version=1#one', origin).href;
  await writeFile(file, 'url,engine,count\r\n"' + url + '","A, B",2\r\n' + url + ',C,1\r\n');
  const [row] = await inventory(origin,file);
  assert.equal(row.count,3); assert.deepEqual([...row.engines],['A, B','C']); assert.equal(row.url.href,url);
});
test('file import rejects accidental off-site targets and empty lists', async () => {
  const file = join(dir,'bad.txt');
  for (const data of ['https://example.org/oops','']) {
    await writeFile(file,data); await assert.rejects(inventory(origin,file));
  }
});

test('CLI requires a source repository or a citation file before checking destinations', async () => {
  const {spawnSync} = await import('node:child_process');
  const result = spawnSync(process.execPath, ['src/cli.ts', '--production', origin.origin,
    '--preview', 'http://localhost:1'], {encoding: 'utf8'});
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--file citations\.csv/);
});

test('multiple anchors reuse one document request and get independent verdicts', async t => {
  const {inspectDocument} = await import('../src/check.ts');
  const get = t.mock.method(globalThis, 'fetch', async () => new Response(
    '<h1 id="found">Docs</h1>', {headers:{'content-type':'text/html'}}));
  const urls = ['', '#found', '#missing', '#%ZZ', '#:~:text=Docs'].map(hash => new URL('/guide' + hash, origin));
  const rows = await inspectDocument(urls, origin);
  assert.equal(get.mock.callCount(), 1);
  assert.deepEqual(rows.map(row => row.state), ['ok','ok','broken','unknown','unknown']);
});

test('heading discovery excludes legacy named anchors reserved for all mode', async t => {
  const body='<h2><a name="legacy"></a>Heading</h2>';
  t.mock.method(globalThis, 'fetch', async () => new Response(body, {headers:{'content-type':'text/html'}}));
  const citation=new URL('/guide',origin);
  const headings=new Set();
  await inspectDocument([citation],origin,{anchorSink:headings,anchorMode:'headings'});
  assert.deepEqual([...headings],[]);

  const all=new Set();
  await inspectDocument([citation],origin,{anchorSink:all,anchorMode:'all'});
  assert.deepEqual([...all],['legacy']);

  const explicit=await inspectDocument([new URL('/guide#legacy',origin)],origin);
  assert.equal(explicit[0].state,'ok');
});

test('commented-out or unsupported charset labels fall back to UTF-8', async t => {
  for (const head of ['<!-- <meta charset="windows-1252"> -->','<meta charset="not-a-charset">']) {
    const body=head+'<h2 id="café">Guide</h2>';
    t.mock.method(globalThis,'fetch',async()=>new Response(Buffer.from(body),
      {headers:{'content-type':'text/html'}}));
    const sink=new Set();
    await inspectDocument([new URL('/guide',origin)],origin,{anchorSink:sink,anchorMode:'headings'});
    assert.deepEqual([...sink],['café']);
    t.mock.restoreAll();
  }
});

test('anchor discovery honors a meta charset when the header omits one', async t => {
  const body='<meta charset="windows-1252"><h2 id="café">Guide</h2>';
  t.mock.method(globalThis,'fetch',async()=>new Response(Buffer.from(body,'latin1'),
    {headers:{'content-type':'text/html'}}));
  const sink=new Set();
  await inspectDocument([new URL('/guide',origin)],origin,{anchorSink:sink,anchorMode:'headings'});
  assert.deepEqual([...sink],['café']);
});

test('meta charset prescan ignores lookalike attributes and honors http-equiv', async t => {
  const heads = [
    '<meta data-charset="utf-8"><meta charset="windows-1252">',
    '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">',
    "<meta http-equiv='content-type' content='text/html;charset=windows-1252'>",
  ];
  for (const head of heads) {
    const body = head + '<h2 id="café">Guide</h2>';
    t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(body, 'latin1'),
      {headers: {'content-type': 'text/html'}}));
    const sink = new Set();
    await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
    assert.deepEqual([...sink], ['café'], head);
    t.mock.restoreAll();
  }
});

test('meta-declared UTF-16 labels are treated as UTF-8', async t => {
  const body = '<meta charset="utf-16"><h2 id="café">Guide</h2>';
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(body, 'utf8'),
    {headers: {'content-type': 'text/html'}}));
  const sink = new Set();
  await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
  assert.deepEqual([...sink], ['café']);
});

test('self-closing scripts and namespaced headings keep XHTML anchors', async t => {
  const body = '<html xmlns="http://www.w3.org/1999/xhtml"><head><script src="a.js"/></head>' +
    '<body><xhtml:h2 id="ns">Title</xhtml:h2><h3 id="after">Next</h3></body></html>';
  t.mock.method(globalThis, 'fetch', async () => new Response(body,
    {headers: {'content-type': 'application/xhtml+xml'}}));
  const sink = new Set();
  await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
  assert.deepEqual([...sink], ['ns', 'after']);
});

test('XHTML self-closing scripts do not hide later navigation links', async t => {
  const body='<html xmlns="http://www.w3.org/1999/xhtml"><head><script src="a.js"/></head>' +
    '<body><a href="/docs/visible">Visible</a></body></html>';
  t.mock.method(globalThis,'fetch',async()=>new Response(body,{headers:{'content-type':'application/xhtml+xml'}}));
  const links=[];
  await inspectDocument([new URL('/guide',origin)],origin,{
    onDocumentLinks:(_documentUrl,link)=>{links.push(link.href);return true;}
  });
  assert.deepEqual(links,[new URL('/docs/visible',origin).href]);
});

test('namespace-prefixed XHTML navigation links are discovered', async t => {
  const body='<xhtml:html xmlns:xhtml="http://www.w3.org/1999/xhtml"><xhtml:head>'+
    '<xhtml:base href="/docs/"/></xhtml:head><xhtml:body><xhtml:a href="guide">Guide</xhtml:a>'+
    '<xhtml:area href="map"/></xhtml:body></xhtml:html>';
  t.mock.method(globalThis,'fetch',async()=>new Response(body,{headers:{'content-type':'application/xhtml+xml'}}));
  const links=[];
  await inspectDocument([new URL('/index',origin)],origin,{
    onDocumentLinks:(_documentUrl,link)=>{links.push(link.href);return true;}
  });
  assert.deepEqual(links,[new URL('/docs/guide',origin).href,new URL('/docs/map',origin).href]);
});

test('non-fetchable base URLs fall back to the document URL', async t => {
  for (const base of ['data:text/html,<p>base</p>','javascript:void(0)']) {
    const body=`<head><base href="${base}"></head><body><a href="guide">Guide</a></body>`;
    t.mock.method(globalThis,'fetch',async()=>new Response(body,{headers:{'content-type':'text/html'}}));
    const links=[];
    await inspectDocument([new URL('/docs/page',origin)],origin,{
      onDocumentLinks:(_documentUrl,link)=>{links.push(link.href);return true;}
    });
    assert.deepEqual(links,[new URL('/docs/guide',origin).href],base);
    t.mock.restoreAll();
  }
});

test('XHTML base URLs with non-fetchable schemes keep relative links on the document URL', async t => {
  const body='<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="data:text/html,x"/></head>'+
    '<body><a href="guide">Guide</a></body></html>';
  t.mock.method(globalThis,'fetch',async()=>new Response(body,{headers:{'content-type':'application/xhtml+xml'}}));
  const links=[];
  await inspectDocument([new URL('/docs/page',origin)],origin,{
    onDocumentLinks:(_documentUrl,link)=>{links.push(link.href);return true;}
  });
  assert.deepEqual(links,[new URL('/docs/guide',origin).href]);
});

test('deeply nested XHTML namespace declarations stay within a linear scan', async t => {
  const depth=20000;
  let body='<html xmlns="http://www.w3.org/1999/xhtml"><body>';
  for (let i=0;i<depth;i++) body+=`<d xmlns:p${i}="urn:example:${i}">`;
  body+='<a href="/docs/deep">Deep</a>';
  for (let i=0;i<depth;i++) body+='</d>';
  body+='</body></html>';
  t.mock.method(globalThis,'fetch',async()=>new Response(body,{headers:{'content-type':'application/xhtml+xml'}}));
  const links=[];
  const started=performance.now();
  await inspectDocument([new URL('/docs/page',origin)],origin,{
    onDocumentLinks:(_documentUrl,link)=>{links.push(link.href);return true;}
  });
  assert.deepEqual(links,[new URL('/docs/deep',origin).href]);
  assert.ok(performance.now()-started<10000,`took ${performance.now()-started}ms`);
});

test('XHTML script CDATA sections cannot end raw-text scanning early', async t => {
  const body='<html xmlns="http://www.w3.org/1999/xhtml"><body><script><![CDATA[ var s = "</script><a href=\'/fake\'>"; ]]></script>'+
    '<a href="/docs/real">Real</a></body></html>';
  t.mock.method(globalThis,'fetch',async()=>new Response(body,{headers:{'content-type':'application/xhtml+xml'}}));
  const links=[];
  await inspectDocument([new URL('/docs/page',origin)],origin,{
    onDocumentLinks:(_documentUrl,link)=>{links.push(link.href);return true;}
  });
  assert.deepEqual(links,[new URL('/docs/real',origin).href]);
});

test('prefixed XHTML scripts and script strings keep later headings', async t => {
  const bodies = [
    '<html xmlns="http://www.w3.org/1999/xhtml"><body><xhtml:script>var x = 1;</xhtml:script><h2 id="after">A</h2></body></html>',
    `<script>var s = "</scriptx><meta charset='utf-8'>";</script><meta charset="windows-1252"><h2 id="café">A</h2>`,
  ];
  for (const body of bodies) {
    t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(body, 'latin1'),
      {headers: {'content-type': 'application/xhtml+xml'}}));
    const sink = new Set();
    await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
    assert.deepEqual([...sink], body.includes('caf') ? ['café'] : ['after'], body);
    t.mock.restoreAll();
  }
});

test('XML declarations are ignored for text/html responses', async t => {
  const body = '<?xml version="1.0" encoding="windows-1252"?><h2 id="café">A</h2>';
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(body, 'utf8'),
    {headers: {'content-type': 'text/html'}}));
  const sink = new Set();
  await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
  assert.deepEqual([...sink], ['café']);
});

test('CDATA sections do not contribute XHTML anchors', async t => {
  const body = '<html xmlns="http://www.w3.org/1999/xhtml"><body><div><![CDATA[ a > b <h2 id="fake"> ]]></div>' +
    '<h2 id="real">A</h2></body></html>';
  t.mock.method(globalThis, 'fetch', async () => new Response(body,
    {headers: {'content-type': 'application/xhtml+xml'}}));
  const sink = new Set();
  await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
  assert.deepEqual([...sink], ['real']);
});

test('XHTML pages honor an XML encoding declaration', async t => {
  const body = '<?xml version="1.0" encoding="iso-8859-1"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h2 id="café">A</h2></body></html>';
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(body, 'latin1'),
    {headers: {'content-type': 'application/xhtml+xml'}}));
  const sink = new Set();
  await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
  assert.deepEqual([...sink], ['café']);
  assert.equal((await inspect(new URL('/guide#caf%C3%A9', origin), origin)).state, 'ok');
});

test('XHTML character references decode to anchor IDs', async t => {
  const body = '<html xmlns="http://www.w3.org/1999/xhtml"><body><h2 id="caf&#233;">Café</h2>' +
    '<h3 id="a&amp;b">A</h3></body></html>';
  t.mock.method(globalThis, 'fetch', async () => new Response(body,
    {headers: {'content-type': 'application/xhtml+xml'}}));
  const sink = new Set();
  await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
  assert.deepEqual([...sink], ['café', 'a&b']);
  assert.equal((await inspect(new URL('/guide#caf%C3%A9', origin), origin)).state, 'ok');
});

test('an unsupported charset declaration does not hide a later valid one', async t => {
  const body = '<meta charset="not-a-charset"><meta charset="windows-1252"><h2 id="café">Guide</h2>';
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(body, 'latin1'),
    {headers: {'content-type': 'text/html'}}));
  const sink = new Set();
  await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
  assert.deepEqual([...sink], ['café']);
});

test('self-closing XHTML headings do not absorb sibling IDs', async t => {
  const body = '<html xmlns="http://www.w3.org/1999/xhtml"><body><h2 id="title"/><p id="body">Text</p></body></html>';
  t.mock.method(globalThis, 'fetch', async () => new Response(body,
    {headers: {'content-type': 'application/xhtml+xml'}}));
  const sink = new Set();
  await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
  assert.deepEqual([...sink], ['title']);
});

test('anchors are discovered on XHTML pages', async t => {
  const body = '<html xmlns="http://www.w3.org/1999/xhtml"><body><h2 id="keys">Keys</h2></body></html>';
  t.mock.method(globalThis, 'fetch', async () => new Response(body,
    {headers: {'content-type': 'application/xhtml+xml'}}));
  const sink = new Set();
  await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
  assert.deepEqual([...sink], ['keys']);
  assert.equal((await inspect(new URL('/guide#keys', origin), origin)).state, 'ok');
});

test('commented-out labels are ignored before a real declaration', async t => {
  const heads = [
    '<!-- <meta charset="not-a-charset"> --><meta charset="windows-1252">',
    '<!-- <meta charset="utf-8"> --><meta http-equiv="Content-Type" content="text/html; charset=windows-1252">',
  ];
  for (const head of heads) {
    const body = head + '<h2 id="café">Guide</h2>';
    t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(body, 'latin1'),
      {headers: {'content-type': 'text/html'}}));
    const sink = new Set();
    await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
    assert.deepEqual([...sink], ['café'], head);
    t.mock.restoreAll();
  }
});

test('meta examples inside quoted attribute values do not set the encoding', async t => {
  const body = `<div title='<meta charset="windows-1252">'></div><h2 id="café">Guide</h2>`;
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(body, 'utf8'),
    {headers: {'content-type': 'text/html'}}));
  const sink = new Set();
  await inspectDocument([new URL('/guide', origin)], origin, {anchorSink: sink, anchorMode: 'headings'});
  assert.deepEqual([...sink], ['café']);
});

test('oversized anchor IDs are skipped before consuming the per-page cap', async t => {
  const oversized='x'.repeat(3000);
  t.mock.method(globalThis,'fetch',async()=>new Response(
    `<h2 id="${oversized}">A</h2><h2 id="valid">B</h2>`,{headers:{'content-type':'text/html'}}));
  const sink=new Set(); let invalid=0; let limit=0;
  await inspectDocument([new URL('/guide',origin)],origin,{anchorSink:sink,anchorMode:'headings',maxAnchors:1,
    onInvalidAnchor:()=>invalid++,onAnchorLimit:()=>limit++});
  assert.deepEqual([...sink],['valid']);
  assert.equal(invalid,1);
  assert.equal(limit,0);
});

test('anchors use the HTTP charset; an unsupported charset is inconclusive', async t => {
  let charset = 'windows-1252';
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from('<h1 id="café">Guide</h1>', 'latin1'),
    {headers: {'content-type': `text/html; charset="${charset}"`}}));
  const url = new URL('/guide#caf%C3%A9', origin);
  assert.equal((await inspect(url, origin)).state, 'ok');
  charset = 'unsupported-encoding';
  assert.equal((await inspect(url, origin)).state, 'unknown');
});

test('an oversized anchored response preserves the unanchored verdict', async t => {
  const {inspectDocument} = await import('../src/check.ts');
  t.mock.method(globalThis,'fetch', async () => new Response('x'.repeat(2*1024*1024 + 1),
    {headers:{'content-type':'text/html'}}));
  const urls = ['/guide', '/guide#x'].map(path => new URL(path, origin));
  const rows = await inspectDocument(urls, origin);
  assert.deepEqual(rows.map(row => row.state), ['ok','unknown']);
});

test('distinct query variants stay separate and JSON output redacts query values', async () => {
  const file = join(dir, 'versions.txt');
  const urls = ['?v=first#okay','?v=second#okay'].map(query => new URL('/docs' + query, origin).href);
  await writeFile(file, urls.join('\n'));
  const [a,b] = await inventory(origin, file);
  assert.notEqual(a.url.search,b.url.search);
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const hits = [];
  const preview = createServer((req,res) => {
    hits.push(req.url);
    res.writeHead(200,{'content-type':'text/html'}).end('<h1 id="okay">Guide</h1>');
  });
  preview.listen(0,'127.0.0.1');
  await once(preview,'listening');
  try {
    const {stdout} = await promisify(execFile)(process.execPath,['src/cli.ts','--file',file,
      '--production',origin.origin,'--preview','http://127.0.0.1:' + preview.address().port,'--json']);
    assert.deepEqual(hits.sort(),['/docs?v=first','/docs?v=second']);
    assert.deepEqual(JSON.parse(stdout).rows.map(row => row.verdict),['pass','pass']);
    assert.doesNotMatch(stdout,/first|second/);
  } finally { preview.close(); }
});

test('only the declared parent move is accepted', async () => {
  const url = new URL('/docs/intro', origin);
  const compare = async moves => (await inspectDocument([url], origin, {parentMoves: new Map(moves)}))[0].state;
  assert.equal(await compare([['/docs/intro','/docs']]), 'ok');
  assert.equal(await compare([['/docs/other','/docs']]), 'broken');
  assert.equal(await compare([['/docs/intro','/docs?v=1']]), 'broken');
  url.hash = 'okay';
  assert.equal(await compare([['/docs/intro','/docs']]), 'ok');
  url.hash = 'gone';
  assert.equal(await compare([['/docs/intro','/docs']]), 'broken');
});

test('the CLI recognizes a configured soft 404 and accepts an exact parent move', async () => {
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const file = join(dir, 'policy.txt');
  await writeFile(file, ['/docs/intro', '/missing', '/missing#okay', '/article'].map(p => new URL(p, origin).href).join('\n'));
  const preview = createServer((req, res) => {
    if (req.url === '/docs/intro') return res.writeHead(301, {location:'/docs'}).end();
    const body = req.url === '/missing'
      ? '<main data-template="docs-not-found" id="okay">Missing</main>'
      : '<article>How to diagnose a 404</article>';
    res.writeHead(200, {'content-type':'text/html'}).end(body);
  });
  preview.listen(0, '127.0.0.1');
  await once(preview, 'listening');
  try {
    const args = ['src/cli.ts', '--file', file, '--production', origin.origin,
      '--preview', 'http://127.0.0.1:' + preview.address().port, '--parent-moves', '{"/docs/intro":"/docs"}',
      '--error-page-marker', 'data-template="docs-not-found"', '--json'];
    await assert.rejects(promisify(execFile)(process.execPath, args), error => {
      assert.equal(error.code, 1);
      const {rows} = JSON.parse(error.stdout);
      assert.deepEqual(Object.fromEntries(rows.map(r => [r.path, r.verdict])), {
        '/docs/intro':'pass', '/missing':'regression', '/missing#okay':'regression', '/article':'pass'
      });
      return true;
    });
  } finally { preview.close(); }
});

test('exact homepage move allows only that destination and still checks fragments', async () => {
  const paths = ['/home', '/home#okay', '/home#missing'].map(path => new URL(path, origin));
  const policy = {parentMoves: new Map([['/home', '/']])};
  const results = await inspectDocument(paths, origin, policy);
  assert.deepEqual(results.map(r => r.state), ['ok', 'ok', 'broken']);
  const [other] = await inspectDocument(paths, origin, {parentMoves: new Map([['/home', '/?v=1']])});
  assert.equal(other.state, 'broken');
});

test('a malformed UTF-8 byte outside a heading preserves usable anchors', async t => {
  const body = Buffer.concat([Buffer.from([0xff]), Buffer.from('<h2 id="keys">Keys</h2>')]);
  t.mock.method(globalThis, 'fetch', async () => new Response(body, {headers:{'content-type':'text/html; charset=utf-8'}}));
  const urls = ['keys','absent'].map(id => new URL('/docs#' + id, origin));
  assert.deepEqual((await inspectDocument(urls, origin)).map(r => r.state), ['ok','broken']);
});

test('preview bypass stays on authorized same-origin hops', async t => {
  const headers = {'x-vercel-protection-bypass':'fixture-bypass'};
  const production = new URL('https://docs.test'), preview = new URL('https://preview.test');
  const citation = new URL('/guide#keys', production);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url.origin, url.pathname, new Headers(options.headers).get('x-vercel-protection-bypass')]);
    assert.equal(options.redirect, 'manual');
    if (url.origin === production.origin) return new Response('OK');
    const location = url.pathname === '/guide' ? '/moved' : 'https://external.test/';
    return new Response(null, {status:302, headers:{location}});
  });
  await inspectDocument([citation], production);
  const [row] = await inspectDocument([citation], preview, {headers});
  assert.equal(row.state, 'unknown');
  assert.deepEqual(calls, [[production.origin,'/guide',null], [preview.origin,'/guide','fixture-bypass'],
    [preview.origin,'/moved','fixture-bypass']]);
});

test('analytics CSV aliases, counts, source labels and primary column precedence', async () => {
  const file = join(dir, 'analytics.csv');
  for (const [url, count] of [[' PAGE ', 'CLICKS'], ['Top Pages', 'Visits'], ['LANDING PAGE', 'Views'],
    ['Path', 'PageViews'], ['URL','Impressions']]) {
    await writeFile(file, '"' + url + '",' + count + ',ReFeRrEr\n/docs#keys,"1,234",https://ref.test/?q=private');
    const [row] = await inventory(origin,file);
    assert.equal(row.url.href, new URL('/docs#keys',origin).href);
    assert.equal(row.count,1234);
    assert.deepEqual([...row.engines], ['https://ref.test/?[redacted]']);
  }
  await writeFile(file,'page,url,views,count,source,engine\n/other,/docs,9,3,support,sdk');
  const [row] = await inventory(origin,file);
  assert.equal(row.url.pathname,'/docs'); assert.equal(row.count,3); assert.deepEqual([...row.engines],['sdk']);
  for (const invalid of ['0','-1','1.2','1,23','abc','9007199254740992']) {
    await writeFile(file,'path,views\n/docs,"'+invalid+'"');
    await assert.rejects(inventory(origin,file), /Invalid citation count/);
  }
  await writeFile(file,'views,source\n1,foo');
  await assert.rejects(inventory(origin,file), /No recognized URL column/);
});

test('text inventories ignore comments and constrain relative links to the production origin', async () => {
  const file = join(dir,'list.txt');
  await writeFile(file,'  # shared links\n\n/docs?q=v#keys\n');
  const [row] = await inventory(origin,file);
  assert.equal(row.url.href,new URL('/docs?q=v#keys',origin).href);
  for (const bad of ['//'+origin.host+'/docs', '/\\\\other.test/docs', 'https://other.test/docs',
    'http://user:pass@'+origin.host+'/docs','docs/relative']) {
    await writeFile(file,bad);
    await assert.rejects(inventory(origin,file), /Invalid citation URL|outside the production origin/);
  }
});

test('referrer labels preserve URL form, redact query values and reject credentials', async () => {
  const file = join(dir,'referrers.csv');
  for (const column of ['referrer','source']) {
    for (const [input,expected] of [
      ['//bad host','//bad host'],
      ['//ref.test/path?secret=1#part','//ref.test/path?[redacted]#part'],
      ['/path?secret=1','/path?[redacted]'],
      ['https://ref.test/path?secret=1','https://ref.test/path?[redacted]'],
    ]) {
      await writeFile(file,'url,' + column + '\n/docs,' + input);
      const [row] = await inventory(origin,file);
      assert.deepEqual([...row.engines],[expected]);
    }
    for (const input of ['//user:pass@ref.test/path','https://user@ref.test/path']) {
      await writeFile(file,'url,' + column + '\n/docs,' + input);
      await assert.rejects(inventory(origin,file), /Invalid credentialed source URL/);
    }
  }
});
