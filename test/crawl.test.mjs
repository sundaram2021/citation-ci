import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {discoverCrawl} from '../src/crawl.ts';
import {discoverSitemap} from '../src/sitemap.ts';
import {inspectDocument} from '../src/check.ts';

const options = (origin, extra={}) => ({
  maxPages:100,maxTotalAnchors:1000,maxDepth:10,concurrency:1,requestTimeout:1000,discoveryTimeout:5000,
  deadline:Date.now()+5000,requestBudget:{remaining:500},includePaths:[],excludePaths:[],
  anchors:'headings',maxAnchorsPerPage:100,errorPageMarker:undefined,...extra
});

async function fixture(t, routes) {
  const requests=[];
  const server=createServer(async(req,res)=>{
    requests.push(req.url);
    const result=routes(req.url,req);
    if(result?.redirect) { res.writeHead(result.status ?? 302,{location:result.redirect}).end(); return; }
    if(!result) { res.writeHead(404).end(); return; }
    res.writeHead(result.status ?? 200,{'content-type':result.contentType ?? 'text/html'}).end(result.body ?? '');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  return {origin:new URL(`http://127.0.0.1:${server.address().port}`),requests};
}

function inspector(origin) {
  return async(url,anchorSink,signal,onAnchorLimit,anchorFindings,onAnchorFailure,onInvalidAnchor,onLinkLimit,discoveredLinks,beforeRequest,onDocumentResponse)=>{
    const [finding]=await inspectDocument([url],origin,{
      signal,anchorSink,anchorFindingSink:anchorFindings,anchorMode:'all',maxAnchors:100,
      onAnchorLimit,onAnchorFailure,onInvalidAnchor,onDocumentLinkLimit:onLinkLimit,beforeRequest,
      onDocumentResponse,
      headers:{'user-agent':'Citation-CI/1.0'},
      onDocumentLinks:(_documentUrl,link)=>{ discoveredLinks.add(link.href); return true; }
    });
    return finding;
  };
}

test('crawls breadth-first, resolves base and redirected links, reuses fetches, and rejects non-navigation targets',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {contentType:'text/plain',body:'User-agent: *\nDisallow: /blocked\nAllow: /blocked/safe\n'};
    if(url==='/') return {body:'<!-- <a href="/comment"> --><head><base href="/docs/"></head><body>'+
      '<a href="a">A</a><a href="a#section">duplicate</a><a href="/blocked">blocked</a>'+
      '<a href="mailto:a@example.com">mail</a><a href="https://elsewhere.invalid/x">external</a>'+
      '<script>location.href="/script"</script><template><a href="/inert">inert</a></template>'+
      '<img src="/image"><form action="/form"></form></body>'};
    if(url==='/docs/a') return {redirect:'/docs/final'};
    if(url==='/docs/final') return {body:'<h1 id="café">Heading</h1><a href="shared?lang=en&amp;v=2">shared</a>'};
    if(url==='/docs/shared?lang=en&v=2') return {body:'<h2 id="共享">Unicode</h2><a href="/docs/a">cycle</a>'};
    return undefined;
  });
  const result=await discoverCrawl(origin,options(origin),inspector(origin));
  assert.equal(result.method,'crawl');
  assert.equal(result.coverage,'partial');
  assert.equal(result.robotsBlocked,1);
  assert.equal(result.pages,3,JSON.stringify({result,requests}));
  assert.equal(result.anchors,2);
  assert.equal(requests.filter(path=>path==='/docs/a').length,1);
  assert.equal(requests.filter(path=>path==='/docs/final').length,1);
  assert.equal(requests.filter(path=>path==='/docs/shared?lang=en&v=2').length,1);
  for(const path of ['/blocked','/comment','/script','/inert','/image','/form']) assert.ok(!requests.includes(path),path);
  assert.ok(result.citations.some(citation=>citation.url.pathname==='/docs/a'&&citation.url.hash==='#caf%C3%A9'));
  assert.ok(result.citations.some(citation=>citation.url.search==='?lang=en&v=2'));
});

test('include paths permit homepage and their ancestor corridor but exclusions stop traversal',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:'<a href="/docs">docs</a><a href="/blog">blog</a>'};
    if(url==='/docs') return {body:'<a href="/docs/guide">guide</a><a href="/docs/private">private</a>'};
    if(url==='/docs/guide') return {body:'<h1 id="guide">Guide</h1>'};
    return {body:'<h1 id="excluded">Excluded</h1>'};
  });
  const result=await discoverCrawl(origin,options(origin,{includePaths:['/docs/*'],excludePaths:['/docs/private']}),inspector(origin));
  assert.deepEqual(result.citations.filter(citation=>!citation.url.hash).map(citation=>citation.url.pathname),['/docs/guide']);
  assert.ok(requests.includes('/'));
  assert.ok(requests.includes('/docs'));
  assert.ok(requests.includes('/docs/guide'));
  assert.ok(!requests.includes('/blog'));
  assert.ok(!requests.includes('/docs/private'));
  assert.equal(result.coverage,'complete');
});

test('traverses wildcard-prefix paths to reach included nested routes',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:'<a href="/docs/topic">topic</a>'};
    if(url==='/docs/topic') return {body:'<a href="/docs/topic/api">API</a>'};
    if(url==='/docs/topic/api') return {body:'<h1 id="api">API</h1>'};
    return undefined;
  });
  const result=await discoverCrawl(origin,options(origin,{includePaths:['/docs/*/api']}),inspector(origin));
  assert.deepEqual(result.citations.filter(citation=>!citation.url.hash).map(citation=>citation.url.pathname),['/docs/topic/api']);
  assert.ok(requests.includes('/docs/topic'));
  assert.ok(requests.includes('/docs/topic/api'));
});

test('traverses intermediate paths for mid-segment wildcard includes',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:'<a href="/docs/v2">v2</a>'};
    if(url==='/docs/v2') return {body:'<a href="/docs/v2/api">api</a>'};
    if(url==='/docs/v2/api') return {body:'<h1 id="api">API</h1>'};
    return undefined;
  });
  const result=await discoverCrawl(origin,options(origin,{includePaths:['/docs/v*/api']}),inspector(origin));
  assert.deepEqual(result.citations.filter(citation=>!citation.url.hash).map(citation=>citation.url.pathname),['/docs/v2/api']);
  assert.ok(requests.includes('/docs/v2'));
  assert.ok(requests.includes('/docs/v2/api'));
});

test('cycles at the maximum crawl depth do not make coverage partial',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:'<a href="/docs">docs</a>'};
    if(url==='/docs') return {body:'<a href="/">home</a><a href="/docs">self</a>'};
    return undefined;
  });
  const result=await discoverCrawl(origin,options(origin,{maxDepth:1}),inspector(origin));
  assert.equal(result.coverage,'complete');
  assert.ok(requests.includes('/docs'));
  assert.equal(requests.filter(path=>path==='/').length,1);
});

test('a broken crawl seed never reports complete discovery',async t=>{
  const {origin}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {status:404};
    return undefined;
  });
  const result=await discoverCrawl(origin,options(origin),inspector(origin));
  assert.equal(result.coverage,'partial');
  assert.equal(result.pages,1);
  assert.ok(result.warnings.some(warning=>/crawl seed \/ could not be inspected: HTTP 404/.test(warning)),JSON.stringify(result.warnings));
});

test('does not fetch a redirect destination again when it links back to itself',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:'<a href="/landing">landing</a>'};
    if(url==='/landing') return {redirect:'/docs/'};
    if(url==='/docs/') return {body:'<h1 id="docs">Docs</h1><a href="/docs/">self</a><a href="/docs/next">next</a>'};
    if(url==='/docs/next') return {body:'<h1 id="next">Next</h1>'};
    return undefined;
  });
  const result=await discoverCrawl(origin,options(origin),inspector(origin));
  assert.equal(requests.filter(path=>path==='/docs/').length,1,JSON.stringify(requests));
  assert.equal(requests.filter(path=>path==='/docs/next').length,1);
  // The linked redirect destination is a comparison target, backed by the cached inspection.
  assert.ok(result.citations.some(citation=>citation.url.pathname==='/docs/'));
  assert.equal(result.baseline.get(new URL('/docs/',origin).href).state,'ok');
  assert.ok(result.citations.some(citation=>citation.url.pathname==='/docs/next'));
  assert.equal(result.coverage,'complete',JSON.stringify(result.warnings));
});

test('sitemap redirect hops may traverse allowed ancestor corridor paths',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {contentType:'text/plain',body:'Sitemap: /sitemap.xml'};
    if(url==='/sitemap.xml') return {contentType:'application/xml',body:
      `<urlset><url><loc>${origin.href}docs/guide</loc></url></urlset>`};
    if(url==='/docs/guide') return {redirect:'/docs'};
    if(url==='/docs') return {body:'<h1 id="docs">Docs</h1><a href="/docs/next">next</a>'};
    if(url==='/docs/next') return {body:'<h1 id="next">Next</h1>'};
    return undefined;
  });
  const result=await discoverSitemap(origin,{maxPages:100,maxDocuments:10,maxTotalAnchors:1000,maxDepth:10,concurrency:1,
    requestTimeout:1000,discoveryTimeout:5000,deadline:Date.now()+5000,requestBudget:{remaining:100},
    includePaths:['/docs/*'],excludePaths:[]},inspector(origin));
  assert.ok(requests.includes('/docs'),JSON.stringify(requests));
  // The ancestor hop is traversed (the parent-redirect verdict is separate); it must not be policy-blocked.
  assert.notEqual(result.baseline.get(new URL('/docs/guide',origin).href).detail,'request blocked by crawl policy');
});

test('sitemap discovery rejects invalid UTF-8 robots.txt policies',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {contentType:'text/plain',body:Buffer.from([0xff,0xfe,0x2f])};
    if(url==='/sitemap.xml') return {contentType:'application/xml',body:
      `<urlset><url><loc>${origin.href}docs/page</loc></url></urlset>`};
    if(url==='/docs/page') return {body:'<h1 id="page">Page</h1>'};
    return undefined;
  });
  const result=await discoverSitemap(origin,{maxPages:100,maxDocuments:10,maxTotalAnchors:1000,maxDepth:10,concurrency:1,
    requestTimeout:1000,discoveryTimeout:5000,deadline:Date.now()+5000,requestBudget:{remaining:100},
    includePaths:[],excludePaths:[]},inspector(origin));
  assert.equal(result.robots.state,'inaccessible');
  assert.ok(!requests.includes('/docs/page'),JSON.stringify(requests));
  assert.ok(result.warnings.some(warning=>/robots\.txt could not be read/.test(warning)));
});

test('sitemap pages redirected into excluded paths do not seed the fallback crawl',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {contentType:'text/plain',body:'Sitemap: /sitemap.xml'};
    if(url==='/sitemap.xml') return {contentType:'application/xml',body:
      `<urlset><url><loc>${origin.href}docs/ok</loc></url></urlset>`};
    if(url==='/docs/ok') return {redirect:'/private/page'};
    if(url==='/private/page') return {body:'<a href="/docs/from-private">leak</a>'};
    if(url==='/docs/from-private') return {body:'<h1 id="leak">Leak</h1>'};
    return undefined;
  });
  const deadline=Date.now()+5000;
  const requestBudget={remaining:100};
  const sitemap=await discoverSitemap(origin,{maxPages:100,maxDocuments:10,maxTotalAnchors:1000,maxDepth:10,concurrency:1,
    requestTimeout:1000,discoveryTimeout:5000,deadline,requestBudget,includePaths:[],excludePaths:['/private/*'],
    allowEmpty:true,collectLinks:true},inspector(origin));
  assert.ok(!requests.includes('/private/page'));
  assert.ok(!sitemap.links.has(new URL('/docs/ok',origin).href));
  assert.equal(sitemap.baseline.get(new URL('/docs/ok',origin).href).detail,'request blocked by crawl policy');
  await discoverCrawl(origin,options(origin,{deadline,requestBudget,excludePaths:['/private/*']}),inspector(origin),sitemap);
  assert.ok(!requests.includes('/private/page'));
  assert.ok(!requests.includes('/docs/from-private'),JSON.stringify(requests));
});

test('enforces crawl depth, page inspection and query-variant budgets',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:Array.from({length:6},(_,i)=>`<a href="/docs/item?mode=${i}">item</a>`).join('')};
    return {body:'<a href="/docs/deeper">deeper</a>'};
  });
  const limited=await discoverCrawl(origin,options(origin,{maxPages:2,maxDepth:1}),inspector(origin));
  assert.equal(limited.coverage,'partial');
  assert.ok(limited.warnings.some(warning=>/page|depth limit/.test(warning)));
  assert.ok(requests.filter(path=>path.startsWith('/docs/item')).length<=1);

  const queryRun=await discoverCrawl(origin,options(origin,{maxPages:20}),inspector(origin));
  assert.equal(queryRun.coverage,'partial');
  assert.ok(queryRun.warnings.some(warning=>/query variant limit/.test(warning)));
  assert.equal(requests.filter(path=>path.startsWith('/docs/item')).length,5);
});

test('applies one aggregate request budget to robots, pages, and redirects',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:'<a href="/docs/page">page</a>'};
    if(url==='/docs/page') return {body:'<h1 id="page">Page</h1>'};
    return undefined;
  });
  const requestBudget={remaining:2};
  const result=await discoverCrawl(origin,options(origin,{requestBudget}),inspector(origin));
  assert.deepEqual(requests,['/robots.txt','/']);
  assert.equal(requestBudget.remaining,-1);
  assert.equal(result.coverage,'partial');
  assert.ok(result.warnings.some(warning=>/aggregate discovery request limit/.test(warning)));
});

test('does not request a robots-blocked redirect destination',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {contentType:'text/plain',body:'User-agent: *\nDisallow: /private'};
    if(url==='/') return {body:'<a href="/docs/old">old</a>'};
    if(url==='/docs/old') return {redirect:'/private/target'};
    return undefined;
  });
  const result=await discoverCrawl(origin,options(origin),inspector(origin));
  assert.equal(result.robotsBlocked,1);
  assert.ok(!requests.includes('/private/target'));
  assert.equal(result.baseline.get(new URL('/docs/old',origin).href).state,'unknown');
});

test('validates discovered responses by content type rather than file extension',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:'<a href="/download">download</a><a href="/guide">guide</a>'};
    if(url==='/download') return {contentType:'application/pdf',body:'<a href="/must-not-follow">not HTML</a>'};
    if(url==='/guide') return {body:'<h1 id="guide">Guide</h1>'};
    return undefined;
  });
  const result=await discoverCrawl(origin,options(origin),inspector(origin));
  assert.ok(requests.includes('/download'));
  assert.ok(requests.includes('/guide'));
  assert.ok(!requests.includes('/must-not-follow'));
  assert.ok(!result.citations.some(citation=>citation.url.pathname==='/download'));
  assert.ok(result.citations.some(citation=>citation.url.pathname==='/guide'));
});

test('fails closed when robots.txt cannot be retrieved and allows missing robots.txt',async t=>{
  const unavailable=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:503,contentType:'text/plain'};
    if(url==='/') return {body:'<h1 id="home">Home</h1>'};
    return undefined;
  });
  await assert.rejects(discoverCrawl(unavailable.origin,options(unavailable.origin),inspector(unavailable.origin)),
    /could not be read; crawling is disallowed/);
  assert.ok(!unavailable.requests.includes('/'));

  const missing=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:'<h1 id="home">Home</h1>'};
    return undefined;
  });
  const allowed=await discoverCrawl(missing.origin,options(missing.origin),inspector(missing.origin));
  assert.equal(allowed.pages,1);
  assert.equal(allowed.coverage,'complete');
  assert.ok(missing.requests.includes('/'));
});

test('fails discovery when no eligible page is reachable',async t=>{
  const {origin}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:'<h1 id="home">Home</h1>'};
    return undefined;
  });
  await assert.rejects(discoverCrawl(origin,options(origin,{includePaths:['/unreachable/*']}),inspector(origin)),
    /found no eligible pages within the configured scope/);
});

test('reuses sitemap inspection links and baselines without fetching production HTML again',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:404,contentType:'text/plain'};
    if(url==='/') return {body:'<a href="/docs/page">page</a>'};
    if(url==='/docs/page') return {body:'<h1 id="title">Title</h1><a href="/docs/next">next</a>'};
    if(url==='/docs/next') return {body:'<h1 id="next">Next</h1>'};
    return undefined;
  });
  const priorPage=new URL('/docs/page',origin);
  const priorFinding={state:'ok',detail:'HTTP 200'};
  const prior={
    citations:[{url:priorPage,count:1,engines:new Set()},{
      url:new URL('/docs/page#title',origin),count:1,engines:new Set()
    }],
    baseline:new Map([[priorPage.href,priorFinding],[new URL('/docs/page#title',origin).href,priorFinding]]),
    links:new Map([[priorPage.href,[new URL('/docs/next',origin).href]]]),
    robots:{state:'missing'},sitemapDocuments:1,pages:1,inspected:1,anchors:1,coverage:'complete',
    sitemapStatus:'incomplete',warnings:['sitemap was partial']
  };
  const result=await discoverCrawl(origin,options(origin),inspector(origin),prior);
  assert.equal(requests.filter(path=>path==='/docs/page').length,0);
  assert.equal(requests.filter(path=>path==='/docs/next').length,1);
  assert.ok(result.citations.some(citation=>citation.url.pathname==='/docs/next'));
  assert.equal(result.baseline.get(priorPage.href),priorFinding);
  assert.ok(result.warnings.includes('sitemap was partial'));
  assert.equal(result.method,'combined');
});

test('auto fallback reuses the sitemap-fetched production page and retains sitemap warnings',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {contentType:'text/plain',body:'Sitemap: /index.xml'};
    if(url==='/index.xml') return {contentType:'application/xml',body:
      '<sitemapindex><sitemap><loc>/broken.xml</loc></sitemap><sitemap><loc>/pages.xml</loc></sitemap></sitemapindex>'};
    if(url==='/broken.xml') return {status:503,contentType:'application/xml'};
    if(url==='/pages.xml') return {contentType:'application/xml',body:
      `<urlset><url><loc>${origin.href}docs/page</loc></url></urlset>`};
    if(url==='/') return {body:'<a href="/docs/page">page</a>'};
    if(url==='/docs/page') return {body:'<h1 id="page">Page</h1><a href="/docs/next">next</a>'};
    if(url==='/docs/next') return {body:'<h1 id="next">Next</h1>'};
    return undefined;
  });
  const deadline=Date.now()+5000;
  const requestBudget={remaining:100};
  const sitemapOptions={maxPages:100,maxDocuments:10,maxTotalAnchors:1000,maxDepth:10,concurrency:1,
    requestTimeout:1000,discoveryTimeout:5000,deadline,requestBudget,includePaths:[],excludePaths:[],
    allowEmpty:true,collectLinks:true};
  const prior=await discoverSitemap(origin,sitemapOptions,inspector(origin));
  assert.equal(prior.sitemapStatus,'incomplete');
  assert.deepEqual(prior.links.get(new URL('/docs/page',origin).href),[new URL('/docs/next',origin).href]);
  const result=await discoverCrawl(origin,options(origin,{deadline,requestBudget}),inspector(origin),prior);
  assert.equal(result.method,'combined');
  assert.equal(result.pages,3);
  assert.equal(requests.filter(path=>path==='/docs/page').length,1);
  assert.equal(requests.filter(path=>path==='/docs/next').length,1);
  assert.ok(result.warnings.some(warning=>/broken\.xml could not be read: HTTP 503/.test(warning)));
  assert.equal(result.coverage,'partial');
});

test('retries sitemap pages whose production inspection failed before caching links',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {contentType:'text/plain',body:'Sitemap: /broken.xml'};
    if(url==='/broken.xml') return {status:503,contentType:'application/xml'};
    if(url==='/sitemap.xml') return {contentType:'application/xml',body:
      `<urlset><url><loc>${origin.href}</loc></url></urlset>`};
    if(url==='/') return {body:'<a href="/docs/reachable">reachable</a>'};
    if(url==='/docs/reachable') return {body:'<h1 id="page">Page</h1>'};
    return undefined;
  });
  let pageInspectionCalls=0;
  const inspectWithTransientFailure=async(...args)=>{
    pageInspectionCalls++;
    if(pageInspectionCalls===1) return {state:'unknown',detail:'temporary fixture failure'};
    return inspector(origin)(...args);
  };
  const deadline=Date.now()+5000;
  const requestBudget={remaining:100};
  const sitemap=await discoverSitemap(origin,{maxPages:100,maxDocuments:10,maxTotalAnchors:1000,maxDepth:10,concurrency:1,
    requestTimeout:1000,discoveryTimeout:5000,deadline,requestBudget,includePaths:[],excludePaths:[],allowEmpty:true,collectLinks:true},
    inspectWithTransientFailure);
  assert.equal(sitemap.sitemapStatus,'incomplete');
  assert.ok(!sitemap.links.has(origin.href));
  const result=await discoverCrawl(origin,options(origin,{deadline,requestBudget}),inspectWithTransientFailure,sitemap);
  assert.equal(result.pages,2,JSON.stringify({result,requests,pageInspectionCalls,sitemap}));
  assert.equal(pageInspectionCalls,3);
  assert.equal(requests.filter(path=>path==='/').length,1);
  assert.ok(requests.includes('/docs/reachable'));
});

test('robots rules block sitemap-discovered HTML before inspection and are reported inconclusively',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {contentType:'text/plain',body:'User-agent: *\nDisallow: /docs/private'};
    if(url==='/sitemap.xml') return {contentType:'application/xml',body:
      `<urlset><url><loc>${origin.href}docs/private</loc></url></urlset>`};
    if(url==='/docs/private') return {body:'<h1 id="private">Private</h1>'};
    return undefined;
  });
  const result=await discoverSitemap(origin,{maxPages:10,maxDocuments:10,maxTotalAnchors:100,maxDepth:10,concurrency:1,
    requestTimeout:1000,discoveryTimeout:5000,deadline:Date.now()+5000,requestBudget:{remaining:100},
    includePaths:[],excludePaths:[]},inspector(origin));
  assert.equal(result.robotsBlocked,1);
  assert.ok(!requests.includes('/docs/private'));
  assert.equal(result.baseline.get(new URL('/docs/private',origin).href).state,'unknown');
  assert.ok(result.warnings.some(warning=>/disallowed by robots\.txt/.test(warning)));
});

test('robots retrieval failures deny inspection without labeling destinations as robots-blocked',async t=>{
  const {origin,requests}=await fixture(t,url=>{
    if(url==='/robots.txt') return {status:503,contentType:'text/plain'};
    if(url==='/sitemap.xml') return {contentType:'application/xml',body:
      `<urlset><url><loc>${origin.href}docs/page</loc></url></urlset>`};
    if(url==='/docs/page') return {body:'<h1 id="page">Page</h1>'};
    return undefined;
  });
  const result=await discoverSitemap(origin,{maxPages:10,maxDocuments:10,maxTotalAnchors:100,maxDepth:10,concurrency:1,
    requestTimeout:1000,discoveryTimeout:5000,deadline:Date.now()+5000,requestBudget:{remaining:100},
    includePaths:[],excludePaths:[]},inspector(origin));
  assert.equal(result.robotsBlocked,0);
  assert.ok(!requests.includes('/docs/page'));
  assert.equal(result.baseline.get(new URL('/docs/page',origin).href).state,'unknown');
});
