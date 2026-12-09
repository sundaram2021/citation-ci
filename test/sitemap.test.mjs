import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {discoverSitemap} from '../src/sitemap.ts';

const origin = new URL('https://docs.example');
const defaults = {maxPages:1000,maxDocuments:1000,maxTotalAnchors:100000,maxDepth:10,concurrency:4,requestTimeout:1000,discoveryTimeout:5000,includePaths:[],excludePaths:[]};
const response = (body, status=200, headers={}) => new Response(body,{status,headers});
const robots = 'User-agent: *\nSitemap: /index.xml\n';

test('discovers sitemap pages, nested indexes, headings and all same-origin robots declarations', async () => {
  const calls=[];
  const index=`<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://docs.example/nested.xml</loc></sitemap></sitemapindex>`;
  const nested=`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://docs.example/a?lang=en&amp;v=2</loc></url><url><loc>https://docs.example/b</loc></url></urlset>`;
  const fetcher=async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response(robots+'Sitemap: /alternate.xml\n');
    if(url.pathname==='/index.xml') return response(index);
    if(url.pathname==='/nested.xml'||url.pathname==='/alternate.xml') return response(nested);
    throw new Error('unexpected request '+url.href);
  };
  const found=await discoverSitemap(origin,defaults,async(url,sink)=>{
    if(url.pathname==='/a') sink.add('authentication');
    sink.add('sidebar-generated-id');
    return {state:'ok',detail:'HTTP 200'};
  },fetcher);
  assert.equal(found.sitemapDocuments,3);
  assert.equal(found.pages,2);
  assert.equal(found.anchors,3);
  assert.equal(found.coverage,'complete');
  assert.deepEqual(found.citations.map(c=>c.url.href),[
    'https://docs.example/a?lang=en&v=2','https://docs.example/a?lang=en&v=2#authentication',
    'https://docs.example/a?lang=en&v=2#sidebar-generated-id','https://docs.example/b',
    'https://docs.example/b#sidebar-generated-id'
  ]);
  assert.equal(new Set(calls).size,calls.length);
});

test('supports gzip sitemap payloads and path include/exclude filters', async () => {
  const xml='<urlset><url><loc>https://docs.example/docs/a</loc></url><url><loc>https://docs.example/docs/internal</loc></url><url><loc>https://docs.example/blog/post</loc></url></urlset>';
  const gz=gzipSync(xml);
  const found=await discoverSitemap(origin,{...defaults,includePaths:['/docs/*'],excludePaths:['*/internal']},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('',404);
    if(url.pathname==='/sitemap.xml') return new Response(gz);
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/docs/a']);
});

test('rejects cross-origin sitemap targets and reports partial coverage', async () => {
  const xml='<urlset><url><loc>https://docs.example/ok</loc></url><url><loc>https://elsewhere.example/private</loc></url></urlset>';
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.equal(found.coverage,'partial');
  assert.equal(found.citations.length,1);
  assert.match(found.warnings[0],/cross-origin/);
});

test('rejects cross-origin sitemap redirects before following them', async () => {
  await assert.rejects(discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('',404);
    return response('',302,{location:'https://private.example/sitemap.xml'});
  }),/cross-origin sitemap URL or redirect rejected/);
});

test('continues usable sitemap discovery after a declared sitemap fails', async () => {
  const xml='<urlset><url><loc>https://docs.example/ok</loc></url></urlset>';
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /broken.xml\nSitemap: /good.xml');
    if(url.pathname==='/broken.xml') return response('',503);
    if(url.pathname==='/good.xml') return response(xml);
    throw new Error('unexpected request '+url.href);
  });
  assert.equal(found.pages,1);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/broken\.xml could not be read: HTTP 503/);
});

test('marks a capped page inventory as partial and stops adding targets', async () => {
  const xml='<urlset><url><loc>https://docs.example/one</loc></url><url><loc>https://docs.example/two</loc></url></urlset>';
  const found=await discoverSitemap(origin,{...defaults,maxPages:1},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.equal(found.coverage,'partial');
  assert.equal(found.pages,1);
  assert.match(found.warnings.join(' '),/page limit/);
});

test('caps total discovered anchors and reports partial coverage', async () => {
  const xml='<urlset><url><loc>https://docs.example/one</loc></url><url><loc>https://docs.example/two</loc></url></urlset>';
  const found=await discoverSitemap(origin,{...defaults,maxTotalAnchors:1},async(_url,sink)=>{
    sink.add('first'); sink.add('second'); return {state:'ok',detail:'HTTP 200'};
  },async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.equal(found.coverage,'partial');
  assert.equal(found.anchors,1);
  assert.match(found.warnings.join(' '),/total automatic anchor limit/);
});

test('applies the global anchor cap in sitemap order despite out-of-order responses', async () => {
  const xml='<urlset><url><loc>https://docs.example/first</loc></url><url><loc>https://docs.example/second</loc></url></urlset>';
  const found=await discoverSitemap(origin,{...defaults,maxTotalAnchors:1,concurrency:2},async(url,sink)=>{
    if(url.pathname==='/first') await new Promise(resolve=>setTimeout(resolve,20));
    sink.add(url.pathname.slice(1)+'-heading');
    return {state:'ok',detail:'HTTP 200'};
  },async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.deepEqual(found.citations.map(c=>c.url.href),[
    'https://docs.example/first','https://docs.example/first#first-heading','https://docs.example/second'
  ]);
  assert.equal(found.coverage,'partial');
});

test('encodes Unicode and spaced anchor IDs while deduplicating them', async () => {
  const found=await discoverSitemap(origin,defaults,async(_url,sink)=>{
    sink.add('café'); sink.add('api keys'); sink.add('café');
    return {state:'ok',detail:'HTTP 200'};
  },async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response('<urlset><url><loc>https://docs.example/page</loc></url></urlset>');
  });
  assert.deepEqual(found.citations.map(c=>c.url.href),[
    'https://docs.example/page','https://docs.example/page#caf%C3%A9','https://docs.example/page#api%20keys'
  ]);
});

test('caps XML locations retained from a single sitemap', async () => {
  const entries=Array.from({length:10001},(_,i)=>`<url><loc>https://docs.example/p${i}</loc></url>`).join('');
  const xml='<urlset>'+entries+'</urlset>';
  const found=await discoverSitemap(origin,{...defaults,maxPages:10000},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.equal(found.pages,10000);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/entry.*limit reached/);
});

test('bounds individual sitemap URLs and caps retained warnings', async () => {
  const long='https://docs.example/'+('x'.repeat(8200));
  const entries='<url><loc>https://docs.example/ok</loc></url><url><loc>'+long+'</loc></url>'+
    Array.from({length:60},(_,i)=>`<url><loc>https://elsewhere.example/private-${i}</loc></url>`).join('');
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response('<urlset>'+entries+'</urlset>');
  });
  assert.equal(found.pages,1);
  assert.equal(found.coverage,'partial');
  assert.ok(found.warnings.length<=51);
  assert.match(found.warnings.at(-1),/additional warning\(s\) omitted/);
});

test('caps robots.txt line processing and reports partial coverage', async () => {
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('\n'.repeat(10000)+'Sitemap: /late.xml');
    if(url.pathname==='/sitemap.xml') return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.equal(found.pages,1);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/robots.txt line limit/);
});

test('marks omitted overlong automatic anchor IDs as partial coverage', async () => {
  const found=await discoverSitemap(origin,defaults,async(_url,sink)=>{
    sink.add('x'.repeat(2049));
    return {state:'ok',detail:'HTTP 200'};
  },async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response('<urlset><url><loc>https://docs.example/ok</loc></url></urlset>');
  });
  assert.equal(found.pages,1);
  assert.equal(found.anchors,0);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/automatic anchor length limit/);
});

test('deduplicates cyclic sitemap indexes and rejects DTDs and malformed XML', async () => {
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /cycle.xml');
    if(url.pathname==='/cycle.xml') return response('<sitemapindex><sitemap><loc>/cycle.xml</loc></sitemap><sitemap><loc>/pages.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/pages.xml') return response('<urlset><url><loc>https://docs.example/page</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.equal(found.sitemapDocuments,2);
  assert.equal(found.pages,1);

  const deep='<urlset>'+'<x>'.repeat(300)+'</x>'.repeat(300)+'</urlset>';
  for (const xml of ['<!DOCTYPE urlset [<!ENTITY x SYSTEM "file:///etc/passwd">]><urlset/>','<urlset><url>',deep]) {
    await assert.rejects(discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
      const url=new URL(input);
      return url.pathname==='/robots.txt'?response('',404):response(xml);
    }),/could not be read/);
  }
});

test('fails closed for missing and oversized sitemap responses', async () => {
  await assert.rejects(discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); return response('',404);
  }),/HTTP 404/);
  await assert.rejects(discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response('x'.repeat(8*1024*1024+1));
  }),/exceeds 8 MiB/);
});

test('cancels robots and sitemap requests at the request timeout', async () => {
  const slow=(_input,init={})=>new Promise((_resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('fixture did not time out')),1000);
    init.signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(init.signal.reason);},{once:true});
  });
  await assert.rejects(discoverSitemap(origin,{...defaults,requestTimeout:20,discoveryTimeout:1000},
    async()=>({state:'ok',detail:'HTTP 200'}),slow),/No usable same-origin sitemap/);
});
