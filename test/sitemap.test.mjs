import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {brotliCompressSync,deflateSync,gzipSync} from 'node:zlib';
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

test('accepts CDATA locations and ignores locations outside direct same-namespace sitemap entries', async () => {
  const xml=`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:ext="urn:example">
    <ext:metadata><url><loc>https://docs.example/metadata-only</loc></url></ext:metadata>
    <url><ext:loc>https://docs.example/wrong-namespace</ext:loc></url>
    <url><loc><![CDATA[https://docs.example/cdata]]></loc></url>
    <url><loc>https://docs.example/plain</loc></url>
  </urlset>`;
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/cdata','/plain']);
  assert.equal(found.coverage,'partial');
});

test('marks stray root and entry text or CDATA as partial without dropping valid locations', async () => {
  const xml='<urlset>root text<![CDATA[root cdata]]><url>entry text<![CDATA[entry cdata]]>'+
    '<loc>https://docs.example/visible</loc></url></urlset>';
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/visible']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/malformed same-namespace entry structure/);
});

test('omits sitemap locations that contain child markup and marks coverage partial', async () => {
  const xml='<urlset><url><loc>https://docs.example/good</loc></url>'+
    '<url><loc>https://docs.example/prefix<b>hidden</b>tail</loc></url></urlset>';
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/good']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/locations contain child elements/);
});

test('marks duplicate locations in one sitemap entry malformed while retaining valid URLs', async () => {
  const xml='<urlset><url><loc>https://docs.example/first</loc><loc>https://docs.example/second</loc></url></urlset>';
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/first','/second']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/malformed same-namespace entry structure/);
});

test('marks same-namespace sitemap root wrappers malformed but ignores foreign extensions', async () => {
  const xml='<urlset xmlns:ext="urn:example"><ext:metadata><url><loc>https://docs.example/extension</loc></url></ext:metadata>'+
    '<wrapper><url><loc>https://docs.example/hidden</loc></url></wrapper>'+
    '<url><loc>https://docs.example/visible</loc></url></urlset>';
  const malformed=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.deepEqual(malformed.citations.map(c=>c.url.pathname),['/visible']);
  assert.equal(malformed.coverage,'partial');
  assert.match(malformed.warnings.join(' '),/malformed same-namespace entry structure/);

  const extensionXml='<urlset xmlns:ext="urn:example"><ext:metadata><url><loc>https://docs.example/extension</loc></url></ext:metadata>'+
    '<url><loc>https://docs.example/visible</loc></url></urlset>';
  const extensionOnly=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(extensionXml);
  });
  assert.deepEqual(extensionOnly.citations.map(c=>c.url.pathname),['/visible']);
  assert.equal(extensionOnly.coverage,'complete');
});

test('strips robots.txt inline comments before parsing sitemap declarations', async () => {
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /declared.xml # primary sitemap');
    if(url.pathname==='/declared.xml') return response('<urlset><url><loc>https://docs.example/declared</loc></url></urlset>');
    throw new Error('unexpected fallback request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/declared']);
});

test('ignores blank robots sitemap directives and falls back to /sitemap.xml', async () => {
  const calls=[];
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap:\nSitemap: # comment only\n');
    if(url.pathname==='/sitemap.xml') return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/fallback']);
  assert.equal(found.coverage,'complete');
  assert.deepEqual(calls,['/robots.txt','/sitemap.xml']);
});

test('a missing optional sitemap probe does not make filtered-empty inventory partial', async () => {
  const found=await discoverSitemap(origin,{...defaults,allowEmpty:true,includePaths:['/docs/*']},
    async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
      const url=new URL(input);
      if(url.pathname==='/robots.txt') return response('Sitemap: /declared.xml');
      if(url.pathname==='/declared.xml') return response(
        '<urlset><url><loc>https://docs.example/outside-scope</loc></url></urlset>');
      return response('',404);
    });
  assert.equal(found.sitemapStatus,'empty');
  assert.equal(found.coverage,'complete');
  assert.equal(found.pages,0);
  assert.ok(!found.warnings.join(' ').includes('/sitemap.xml could not be read'));
});

test('sitemap queue-limit omissions remain incomplete after all queued sitemaps are missing', async () => {
  const requests=[];
  const found=await discoverSitemap(origin,{...defaults,maxDocuments:1,allowEmpty:true},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); requests.push(url.pathname);
    if(url.pathname==='/robots.txt')
      return response('Sitemap: /missing-one.xml\nSitemap: /missing-two.xml\nSitemap: /skipped.xml');
    return response('',404);
  });
  assert.equal(found.sitemapDocuments,0);
  assert.equal(found.sitemapStatus,'incomplete');
  assert.equal(found.coverage,'partial');
  assert.ok(!requests.includes('/skipped.xml'));
});

test('falls back when every declared robots sitemap URL is rejected', async () => {
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: https://other.example/private.xml');
    if(url.pathname==='/sitemap.xml') return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/fallback']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/cross-origin/);
});

test('rejected sitemap directives remain incomplete when the fallback sitemap is missing', async () => {
  const found=await discoverSitemap(origin,{...defaults,allowEmpty:true},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: https://other.example/private.xml');
    return response('',404);
  });
  assert.equal(found.sitemapStatus,'incomplete');
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/cross-origin/);
});

test('treats robots.txt 204 as empty and checks the fallback sitemap completely', async () => {
  const calls=[];
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response(null,204);
    if(url.pathname==='/sitemap.xml') return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/fallback']);
  assert.equal(found.coverage,'complete');
  assert.deepEqual(found.warnings,[]);
  assert.deepEqual(calls,['/robots.txt','/sitemap.xml']);
});

test('treats robots.txt 410 as empty and checks the fallback sitemap completely', async () => {
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response(null,410);
    return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/fallback']);
  assert.equal(found.coverage,'complete');
  assert.deepEqual(found.warnings,[]);
});

test('handles a very long malformed robots line without regex backtracking', async () => {
  const robotsText='Sitemap'+' '.repeat(250000)+'x';
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response(robotsText);
    return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/fallback']);
  assert.equal(found.coverage,'complete');
});

test('parses robots.txt sitemap declarations separated by bare carriage returns', async () => {
  const calls=[];
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('User-agent: *\rSitemap: /declared.xml\r');
    if(url.pathname==='/declared.xml') return response('<urlset><url><loc>https://docs.example/declared</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/declared']);
  assert.equal(found.coverage,'complete');
  assert.deepEqual(calls,['/robots.txt','/declared.xml']);
});

test('resolves relative sitemap directives and page locations from final redirected URLs', async () => {
  const calls=[];
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('',302,{location:'/meta/robots.txt'});
    if(url.pathname==='/meta/robots.txt') return response('Sitemap: ../maps/sitemap.xml');
    if(url.pathname==='/maps/sitemap.xml') return response('',301,{location:'/generated/weekly/sitemap.xml'});
    if(url.pathname==='/generated/weekly/sitemap.xml')
      return response('<urlset><url><loc>pages/a</loc></url><url><loc>../b</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/generated/weekly/pages/a','/generated/b']);
  assert.equal(found.coverage,'complete');
  assert.deepEqual(calls,['/robots.txt','/meta/robots.txt','/maps/sitemap.xml','/generated/weekly/sitemap.xml']);
});

test('marks an empty sitemap index partial when another source supplies pages', async () => {
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /empty.xml\nSitemap: /pages.xml');
    if(url.pathname==='/empty.xml') return response('<sitemapindex/>');
    if(url.pathname==='/pages.xml') return response('<urlset><url><loc>https://docs.example/known</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/known']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/empty sitemap index/);
});

test('an empty sitemap index alone retains the no-eligible-pages error', async () => {
  await assert.rejects(discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /empty.xml');
    return response('<sitemapindex/>');
  }),/Sitemap discovery found no eligible pages.*empty sitemap index/);
});

test('foreign extension children do not count as sitemap-index entries', async () => {
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /extension-only.xml\nSitemap: /pages.xml');
    if(url.pathname==='/extension-only.xml') return response('<sitemapindex xmlns:ext="urn:example"><ext:metadata/></sitemapindex>');
    if(url.pathname==='/pages.xml') return response('<urlset><url><loc>https://docs.example/known</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.equal(found.pages,1);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/empty sitemap index/);
});

test('deduplicates robots and index sitemap references before applying the document cap', async () => {
  const pages='<urlset><url><loc>https://docs.example/one</loc></url></urlset>';
  const robotsRun=await discoverSitemap(origin,{...defaults,maxDocuments:2},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /one.xml\n'.repeat(20)+'Sitemap: /two.xml');
    if(url.pathname==='/one.xml'||url.pathname==='/two.xml') return response(pages.replace('/one</loc>','/'+url.pathname.slice(1,-4)+'</loc>'));
    throw new Error('unexpected request '+url.href);
  });
  assert.equal(robotsRun.sitemapDocuments,2);
  assert.equal(robotsRun.pages,2);
  assert.equal(robotsRun.coverage,'complete');

  const repeated=`<sitemap><loc>https://docs.example/one.xml</loc></sitemap>`.repeat(20);
  const indexRun=await discoverSitemap(origin,{...defaults,maxDocuments:3},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /index.xml');
    if(url.pathname==='/index.xml') return response('<sitemapindex>'+repeated+'<sitemap><loc>https://docs.example/two.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/one.xml') return response(pages);
    if(url.pathname==='/two.xml') return response(pages.replace('/one</loc>','/two</loc>'));
    throw new Error('unexpected request '+url.href);
  });
  assert.equal(indexRun.sitemapDocuments,3);
  assert.equal(indexRun.pages,2);
  assert.equal(indexRun.coverage,'complete');
});

test('escapes control characters in untrusted discovery diagnostics', async () => {
  await assert.rejects(discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('',404);
    throw new Error('network failure\n::error::file=workflow-command');
  }),error=>{
    assert.doesNotMatch(error.message,/\r|\n/);
    assert.match(error.message,/\\u000a::error::file=workflow-command/);
    return true;
  });
});

test('matches adversarial wildcard patterns with bounded glob logic and rejects oversized filters before requests', async () => {
  const longPath='/docs/'+('a'.repeat(2000))+'z';
  const xml=`<urlset><url><loc>https://docs.example/ok</loc></url><url><loc>https://docs.example${longPath}</loc></url></urlset>`;
  const found=await discoverSitemap(origin,{...defaults,includePaths:['/ok','*a'.repeat(100)+'b']},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(xml);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/ok']);

  let requests=0;
  await assert.rejects(discoverSitemap(origin,{...defaults,includePaths:['x'.repeat(257)]},async()=>({state:'ok',detail:'HTTP 200'}),async()=>{
    requests++; return response('',404);
  }),/path filter must contain/);
  assert.equal(requests,0);
});

test('charges complete anchor target URLs to the aggregate budget', async () => {
  const entries=Array.from({length:6},(_,i)=>`<url><loc>https://docs.example/p${i}/${'x'.repeat(8000)}</loc></url>`).join('');
  const found=await discoverSitemap(origin,defaults,async(_url,sink)=>{
    for(let i=0;i<200;i++) sink.add('h'+String(i).padStart(3,'0'));
    return {state:'ok',detail:'HTTP 200'};
  },async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response('<urlset>'+entries+'</urlset>');
  });
  const totalAnchorUrlLength=found.citations.filter(c=>c.url.hash).reduce((total,c)=>total+c.url.href.length,0);
  assert.ok(totalAnchorUrlLength<=8*1024*1024);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/total automatic anchor URL size limit/);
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

test('rejects an oversized sitemap redirect before requesting its destination', async () => {
  const calls=[];
  await assert.rejects(discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('',404);
    return response('',302,{location:'/'+ 'x'.repeat(8200)});
  }),/sitemap URL exceeds 8192 characters/);
  assert.deepEqual(calls,['/robots.txt','/sitemap.xml']);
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

test('stops queued sitemap traversal as soon as the page cap is confirmed', async () => {
  const requests=[];
  const found=await discoverSitemap(origin,{...defaults,maxPages:1},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); requests.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap: /index.xml');
    if(url.pathname==='/index.xml') return response('<sitemapindex><sitemap><loc>/pages.xml</loc></sitemap><sitemap><loc>/slow.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/pages.xml') return response('<urlset><url><loc>https://docs.example/one</loc></url><url><loc>https://docs.example/two</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.equal(found.pages,1);
  assert.equal(found.coverage,'partial');
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/one']);
  assert.ok(!requests.includes('/slow.xml'));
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

test('caps normalized sitemap URLs from page entries and robots directives', async () => {
  const expanded='https://docs.example/'+('é'.repeat(3000));
  const pageXml='<urlset><url><loc>https://docs.example/good</loc></url><url><loc>'+expanded+'</loc></url></urlset>';
  const pageRun=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(pageXml);
  });
  assert.deepEqual(pageRun.citations.map(c=>c.url.pathname),['/good']);
  assert.equal(pageRun.coverage,'partial');
  assert.match(pageRun.warnings.join(' '),/sitemap URL exceeds 8192 characters/);

  const robotsCalls=[];
  const robotsRun=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); robotsCalls.push(url.href);
    if(url.pathname==='/robots.txt') return response('Sitemap: /'+('é'.repeat(3000)));
    return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
  });
  assert.deepEqual(robotsRun.citations.map(c=>c.url.pathname),['/fallback']);
  assert.equal(robotsRun.coverage,'partial');
  assert.match(robotsRun.warnings.join(' '),/sitemap URL exceeds 8192 characters/);
  assert.deepEqual(robotsCalls,['https://docs.example/robots.txt','https://docs.example/sitemap.xml']);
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

test('does not classify a sitemap as unavailable when robots.txt could not be read', async () => {
  const found=await discoverSitemap(origin,{...defaults,allowEmpty:true},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',503):response('',404);
  });
  assert.equal(found.sitemapStatus,'incomplete');
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/robots\.txt returned HTTP 503/);
});

test('marks an invalid automatic anchor ID reported by inspection as partial coverage', async () => {
  const found=await discoverSitemap(origin,defaults,async(_url,_sink,_signal,_onLimit,_findings,_onFailure,onInvalidAnchor)=>{
    onInvalidAnchor();
    return {state:'ok',detail:'HTTP 200'};
  },async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response('<urlset><url><loc>https://docs.example/ok</loc></url></urlset>');
  });
  assert.equal(found.pages,1);
  assert.equal(found.anchors,0);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/too long or could not be encoded/);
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

test('decodes real HTTP compression while enforcing the decoded XML limit', async () => {
  const xml='<urlset><url><loc>https://docs.example/decoded</loc></url><!--'+
    'x'.repeat(9*1024*1024)+'--></urlset>';
  for (const [encoding,compress] of [['gzip',gzipSync],['deflate',deflateSync],['br',brotliCompressSync]]) {
    const compressed=compress(Buffer.from(xml));
    assert.ok(compressed.byteLength<8*1024*1024);
    const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
      const url=new URL(input);
      return url.pathname==='/robots.txt'?response('',404):response(compressed,200,{'content-encoding':encoding});
    });
    assert.deepEqual(found.citations.map(c=>c.url.pathname),['/decoded']);
    assert.equal(found.coverage,'complete');
  }
});

test('decompresses an HTTP-compressed gzip sitemap file before parsing XML', async () => {
  const xml=Buffer.from('<urlset><url><loc>https://docs.example/nested-gzip</loc></url></urlset>');
  const compressed=brotliCompressSync(gzipSync(xml));
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(compressed,200,{'content-encoding':'br'});
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/nested-gzip']);
  assert.equal(found.coverage,'complete');
});

test('rejects excessive HTTP content-encoding layers', async () => {
  await assert.rejects(discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response('<urlset/>',200,{'content-encoding':'gzip, br, deflate, gzip'});
  }),/too many sitemap content-encoding layers/);
});

test('stops decompression when the discovery deadline expires', async () => {
  const originalNow=Date.now; let calls=0;
  Date.now=()=>++calls<=9?1000:2000;
  try {
    const compressed=brotliCompressSync(Buffer.from('<urlset><!--bounded decode deadline--></urlset>'));
    await assert.rejects(discoverSitemap(origin,{...defaults,discoveryTimeout:1000},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
      const url=new URL(input);
      return url.pathname==='/robots.txt'?response('',404):response(compressed,200,{'content-encoding':'br'});
    }),/discovery deadline exceeded/);
    assert.equal(calls,10);
  } finally { Date.now=originalNow; }
});

test('checks the discovery deadline between XML parsing chunks', async () => {
  const originalNow=Date.now; let calls=0;
  Date.now=()=>++calls<=9?1000:2000;
  try {
    const xml='<urlset><!--'+'x'.repeat(200000)+'--><url><loc>https://docs.example/late</loc></url></urlset>';
    await assert.rejects(discoverSitemap(origin,{...defaults,discoveryTimeout:1000},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
      const url=new URL(input);
      return url.pathname==='/robots.txt'?response('',404):response(xml);
    }),/discovery deadline exceeded/);
    assert.equal(calls,10);
  } finally { Date.now=originalNow; }
});

test('rejects decoded XML above 16 MiB after valid compression', async () => {
  const compressed=gzipSync('<urlset><!--'+'x'.repeat(17*1024*1024)+'--></urlset>');
  assert.ok(compressed.byteLength<8*1024*1024);
  await assert.rejects(discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    return url.pathname==='/robots.txt'?response('',404):response(compressed,200,{'content-encoding':'gzip'});
  }),/sitemap XML exceeds 16 MiB/);
});

test('enforces the raw HTTP-compressed limit without Content-Length', async () => {
  const text='<urlset><url><child>'+randomBytes(9*1024*1024).toString('base64')+'</child></url></urlset>';
  const compressed=gzipSync(text);
  assert.ok(Buffer.byteLength(text)<16*1024*1024);
  assert.ok(compressed.byteLength>8*1024*1024);
  const server=createServer((req,res)=>{
    if(req.url==='/robots.txt') return res.writeHead(404).end();
    if(req.url==='/sitemap.xml') {
      res.writeHead(200,{'content-type':'application/xml','content-encoding':'gzip','transfer-encoding':'chunked'});
      return res.end(compressed);
    }
    res.writeHead(404).end();
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const localOrigin=new URL('http://127.0.0.1:'+server.address().port);
  try {
    await assert.rejects(discoverSitemap(localOrigin,defaults,async()=>({state:'ok',detail:'HTTP 200'})),
      /sitemap \/sitemap\.xml could not be read: sitemap response exceeds 8 MiB/);
  } finally {
    server.close(); await once(server,'close');
  }
});

test('cancels robots and sitemap requests at the request timeout', async () => {
  const slow=(_input,init={})=>new Promise((_resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('fixture did not time out')),1000);
    init.signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(init.signal.reason);},{once:true});
  });
  await assert.rejects(discoverSitemap(origin,{...defaults,requestTimeout:20,discoveryTimeout:1000},
    async()=>({state:'ok',detail:'HTTP 200'}),slow),/No usable same-origin sitemap/);
});

test('falls back to /sitemap.xml when every declared sitemap is stale', async () => {
  const calls=[];
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap: /stale.xml');
    if(url.pathname==='/stale.xml') return response('',404);
    if(url.pathname==='/sitemap.xml') return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/fallback']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/declared sitemaps yielded no eligible pages; checked \/sitemap\.xml instead/);
  assert.deepEqual(calls,['/robots.txt','/stale.xml','/sitemap.xml']);
});

test('does not refetch a declared /sitemap.xml that already failed', async () => {
  const calls=[];
  await assert.rejects(discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap: /sitemap.xml');
    return response('',404);
  }),/No usable same-origin sitemap/);
  assert.deepEqual(calls,['/robots.txt','/sitemap.xml']);
});

test('bounds each sitemap diagnostic before retaining it', async () => {
  const longPath='/stale-'+'x'.repeat(6000)+'.xml';
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: '+longPath);
    if(url.pathname==='/sitemap.xml') return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
    return response('',404);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/fallback']);
  assert.equal(found.coverage,'partial');
  assert.ok(found.warnings.every(warning=>warning.length<=512),found.warnings.map(w=>w.length).join(','));
  assert.match(found.warnings.join(' '),/checked \/sitemap\.xml instead/);
});

test('falls back to /sitemap.xml when a declared index lists no pages', async () => {
  const calls=[];
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap: /empty-index.xml');
    if(url.pathname==='/empty-index.xml') return response('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"/>');
    if(url.pathname==='/sitemap.xml') return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/fallback']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/yielded no eligible pages; checked \/sitemap\.xml instead/);
  assert.deepEqual(calls,['/robots.txt','/empty-index.xml','/sitemap.xml']);
});

test('parses a redirected sitemap destination only once', async () => {
  const calls=[];
  const index='<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://docs.example/alias.xml</loc></sitemap>'+
    '<sitemap><loc>https://docs.example/target.xml</loc></sitemap></sitemapindex>';
  const target='<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://docs.example/page</loc></url></urlset>';
  const found=await discoverSitemap(origin,{...defaults,maxDocuments:3},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap: /index.xml');
    if(url.pathname==='/index.xml') return response(index);
    if(url.pathname==='/alias.xml') return response('',301,{location:'/target.xml'});
    if(url.pathname==='/target.xml') return response(target);
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/page']);
  assert.equal(found.sitemapDocuments,2);
  assert.equal(calls.filter(path=>path==='/target.xml').length,1);
  assert.equal(found.coverage,'complete');
});

test('skips a redirect to an already parsed sitemap before requesting it again', async () => {
  const calls=[];
  const index='<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://docs.example/target.xml</loc></sitemap>'+
    '<sitemap><loc>https://docs.example/alias.xml</loc></sitemap></sitemapindex>';
  const target='<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://docs.example/page</loc></url></urlset>';
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap: /index.xml');
    if(url.pathname==='/index.xml') return response(index);
    if(url.pathname==='/alias.xml') return response('',301,{location:'/target.xml'});
    if(url.pathname==='/target.xml') return response(target);
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/page']);
  assert.equal(found.sitemapDocuments,2);
  assert.equal(calls.filter(path=>path==='/target.xml').length,1);
  assert.equal(found.coverage,'complete');
});

test('a depth-limited declared sitemap does not block the root fallback', async () => {
  const found=await discoverSitemap(origin,{...defaults,maxDepth:0},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /index.xml');
    if(url.pathname==='/index.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/sitemap.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/sitemap.xml') return response('<urlset><url><loc>https://docs.example/fallback</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/fallback']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/nesting depth limit/);
});

test('redirect aliases do not exhaust the document cap', async () => {
  const index='<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://docs.example/alias.xml</loc></sitemap>'+
    '<sitemap><loc>https://docs.example/target.xml</loc></sitemap></sitemapindex>';
  const target='<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://docs.example/page</loc></url></urlset>';
  const found=await discoverSitemap(origin,{...defaults,maxDocuments:2},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /index.xml');
    if(url.pathname==='/index.xml') return response(index);
    if(url.pathname==='/alias.xml') return response('',301,{location:'/target.xml'});
    if(url.pathname==='/target.xml') return response(target);
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/page']);
  assert.equal(found.sitemapDocuments,2);
  assert.equal(found.coverage,'complete');
});

test('charges redirect hops and sitemap requests to one shared budget', async () => {
  const calls=[];
  await assert.rejects(discoverSitemap(origin,{...defaults,maxDocuments:1},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap: /first.xml');
    if(url.pathname==='/first.xml') return response('',301,{location:'/second.xml'});
    return response('<urlset><url><loc>https://docs.example/page</loc></url></urlset>');
  }),/sitemap request limit reached/);
  assert.deepEqual(calls,['/robots.txt','/first.xml']);
});

test('clears fragments on sitemap redirect destinations', async () => {
  const calls=[];
  const found=await discoverSitemap(origin,defaults,async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname+url.hash);
    if(url.pathname==='/robots.txt') return response('Sitemap: /alias.xml');
    if(url.pathname==='/alias.xml') return response('',301,{location:'/target.xml#section'});
    if(url.pathname==='/target.xml') return response('<urlset><url><loc>https://docs.example/page</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/page']);
  assert.equal(found.coverage,'complete');
  assert.deepEqual(calls,['/robots.txt','/alias.xml','/target.xml']);
});

test('retries children of a parsed root sitemap that were skipped by depth', async () => {
  const calls=[];
  const found=await discoverSitemap(origin,{...defaults,maxDepth:1},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap: /index.xml');
    if(url.pathname==='/index.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/sitemap.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/sitemap.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/child.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/child.xml') return response('<urlset><url><loc>https://docs.example/deep</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/deep']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/nesting depth limit/);
  assert.deepEqual(calls.filter(path=>path==='/sitemap.xml'),['/sitemap.xml']);
});

test('retries grandchildren of a parsed root sitemap at depth relative to it', async () => {
  const calls=[];
  const found=await discoverSitemap(origin,{...defaults,maxDepth:2},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap: /index.xml');
    if(url.pathname==='/index.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/sitemap.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/sitemap.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/child.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/child.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/grandchild.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/grandchild.xml') return response('<urlset><url><loc>https://docs.example/deep</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/deep']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/nesting depth limit/);
  assert.deepEqual(calls.filter(path=>path==='/sitemap.xml'),['/sitemap.xml']);
});

test('redirect aliases cannot crowd distinct sitemaps out of the queue', async () => {
  const found=await discoverSitemap(origin,{...defaults,maxDocuments:3},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /alias1.xml\nSitemap: /alias2.xml\nSitemap: /real1.xml\nSitemap: /real2.xml\n');
    if(url.pathname==='/alias1.xml'||url.pathname==='/alias2.xml') return response('',301,{location:'/target.xml'});
    if(url.pathname==='/target.xml') return response('<urlset><url><loc>https://docs.example/page</loc></url></urlset>');
    if(url.pathname==='/real1.xml') return response('<urlset><url><loc>https://docs.example/a</loc></url></urlset>');
    if(url.pathname==='/real2.xml') return response('<urlset><url><loc>https://docs.example/b</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname).sort(),['/a','/b','/page']);
  assert.equal(found.sitemapDocuments,3);
  assert.equal(found.coverage,'complete');
});

test('a redirected fallback sitemap still retries its depth-skipped children', async () => {
  const found=await discoverSitemap(origin,{...defaults,maxDepth:1},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /index.xml');
    if(url.pathname==='/index.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/sitemap.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/sitemap.xml') return response('',301,{location:'/sitemap-index.xml'});
    if(url.pathname==='/sitemap-index.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/child.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/child.xml') return response('<urlset><url><loc>https://docs.example/deep</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/deep']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/nesting depth limit/);
});

test('retries skipped descendants when the fallback redirects to a parsed index', async () => {
  const found=await discoverSitemap(origin,{...defaults,maxDepth:1},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /a.xml\n');
    if(url.pathname==='/a.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/index.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/index.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/child.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/sitemap.xml') return response('',301,{location:'/index.xml'});
    if(url.pathname==='/child.xml') return response('<urlset><url><loc>https://docs.example/deep</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/deep']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/nesting depth limit/);
});

test('a trailing redirect alias does not make complete coverage partial', async () => {
  const found=await discoverSitemap(origin,{...defaults,maxDocuments:2},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /target.xml\nSitemap: /real.xml\nSitemap: /alias.xml\n');
    if(url.pathname==='/target.xml') return response('<urlset><url><loc>https://docs.example/page</loc></url></urlset>');
    if(url.pathname==='/real.xml') return response('<urlset><url><loc>https://docs.example/a</loc></url></urlset>');
    if(url.pathname==='/alias.xml') return response('',301,{location:'/target.xml'});
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname).sort(),['/a','/page']);
  assert.equal(found.sitemapDocuments,2);
  assert.equal(found.coverage,'complete');
});

test('replays cached index links from the fallback through a shared index', async () => {
  const found=await discoverSitemap(origin,{...defaults,maxDepth:2},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /a.xml\n');
    if(url.pathname==='/a.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/b.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/b.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/shared.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/shared.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/child.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/sitemap.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/shared.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/child.xml') return response('<urlset><url><loc>https://docs.example/deep</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/deep']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/nesting depth limit/);
});

test('re-walks indexes parsed by a later replay pass', async () => {
  const found=await discoverSitemap(origin,{...defaults,maxDepth:3},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /a.xml\n');
    if(url.pathname==='/a.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/b.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/b.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/c.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/c.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/shared.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/shared.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/child.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/sitemap.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/x.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/x.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/shared.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/child.xml') return response('<urlset><url><loc>https://docs.example/deep</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/deep']);
  assert.equal(found.coverage,'partial');
});

test('replays cached fallback links even after the fallback finds pages', async () => {
  const found=await discoverSitemap(origin,{...defaults,maxDepth:2},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /a.xml\n');
    if(url.pathname==='/a.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/b.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/b.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/shared.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/shared.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/child.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/sitemap.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/real.xml</loc></sitemap>'+
      '<sitemap><loc>https://docs.example/shared.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/real.xml') return response('<urlset><url><loc>https://docs.example/a</loc></url></urlset>');
    if(url.pathname==='/child.xml') return response('<urlset><url><loc>https://docs.example/deep</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname).sort(),['/a','/deep']);
  assert.equal(found.coverage,'partial');
});

test('replays through a shared index reached by a fallback alias redirect', async () => {
  const found=await discoverSitemap(origin,{...defaults,maxDepth:2},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /a.xml\n');
    if(url.pathname==='/a.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/b.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/b.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/shared.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/shared.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/child.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/sitemap.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/shared-alias.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/shared-alias.xml') return response('',301,{location:'/shared.xml'});
    if(url.pathname==='/child.xml') return response('<urlset><url><loc>https://docs.example/deep</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname),['/deep']);
  assert.equal(found.coverage,'partial');
});

test('stops before reading a new sitemap body once the document cap is reached', async () => {
  const found=await discoverSitemap(origin,{...defaults,maxDocuments:2},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input);
    if(url.pathname==='/robots.txt') return response('Sitemap: /a.xml\nSitemap: /b.xml\nSitemap: /c.xml\n');
    if(url.pathname==='/a.xml') return response('<urlset><url><loc>https://docs.example/a</loc></url></urlset>');
    if(url.pathname==='/b.xml') return response('<urlset><url><loc>https://docs.example/b</loc></url></urlset>');
    if(url.pathname==='/c.xml') return response('<!DOCTYPE urlset><urlset><url><loc>https://docs.example/c</loc></url></urlset>');
    throw new Error('unexpected request '+url.href);
  });
  assert.deepEqual(found.citations.map(c=>c.url.pathname).sort(),['/a','/b']);
  assert.equal(found.coverage,'partial');
  assert.match(found.warnings.join(' '),/document limit/);
  assert.doesNotMatch(found.warnings.join(' '),/could not be read/);
});

test('does not retry sitemaps that are not descendants of the root sitemap', async () => {
  const calls=[];
  await assert.rejects(discoverSitemap(origin,{...defaults,maxDepth:1},async()=>({state:'ok',detail:'HTTP 200'}),async input=>{
    const url=new URL(input); calls.push(url.pathname);
    if(url.pathname==='/robots.txt') return response('Sitemap: /index.xml');
    if(url.pathname==='/index.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/deep1.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/deep1.xml') return response('<sitemapindex><sitemap><loc>https://docs.example/deep2.xml</loc></sitemap></sitemapindex>');
    if(url.pathname==='/sitemap.xml') return response('<urlset/>');
    return response('<urlset><url><loc>https://docs.example/too-deep</loc></url></urlset>');
  }),/Sitemap discovery found no eligible pages/);
  assert.ok(!calls.includes('/deep2.xml'),calls.join(','));
});
