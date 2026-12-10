import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const run = (args, oversizedHtml = false, parentRedirect = false, deadlineScenario = false, fragmentRedirect = false, previewMissing = false, topAnchor = false, topRedirect = false, outputFile, deadlineBeforeFirstPage = false, summaryFile, summaryStorm = false, discoveryFails = false, crawlScenario = false, fragmentStorm = false, overlongCrawlLink = false) => {
  const productionBody = topAnchor ? "'<h1 id=\"top\">Top</h1>'" : oversizedHtml ? "'<h2 id=\"api-keys\">'+'x'.repeat(2*1024*1024)" : "'<h2 id=\"api-keys\">API</h2><div id=\"generated-widget\"></div>'";
  const sitemapPaths = summaryStorm ? "Array.from({length:35},(_,i)=>'/missing-'+i+'.xml?noise='+'w'.repeat(7000))" : JSON.stringify(deadlineScenario ? ['/slow','/docs/guide'] : ['/docs/guide']);
  const crawlHomeBody = fragmentStorm ?
    `'<h1 id="home">Home</h1>'+Array.from({length:25000},(_,i)=>'<a href="/docs/crawled#fragment-'+i+'">fragment</a>').join('')+'<a href="/docs/crawled">final link</a>'` :
    overlongCrawlLink ?
    `'<h1 id="home">Home</h1><a href="/docs/crawled?'+ 'x'.repeat(8200) +'">Long link</a>'` :
    `'<h1 id="home">Home</h1><a href="/docs/crawled">Docs</a>'`;
  const slowRoute = deadlineScenario ? `
      if(url.origin===productionOrigin&&url.pathname==='/slow') return new Promise((_resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error('slow fixture did not time out')),2000);
        if(options.signal?.aborted) { clearTimeout(timer); return reject(options.signal.reason); }
        options.signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(options.signal.reason);},{once:true});
      });` : '';
  const transport = `import {createServer} from 'node:http';
    let deadlineExpired=false;
    let deadlineChecksAfterSitemap=0;
    const hits=[];
    const originalDateNow=Date.now;
    Date.now=()=>originalDateNow()+(deadlineExpired&&++deadlineChecksAfterSitemap>=8?2000:0);
    const productionServer=createServer((req,res)=>{
      if(req.url==='/robots.txt'||req.url==='/sitemap.xml'||req.url==='/real-sitemap.xml') hits.push('sitemap '+req.url);
      if(req.url==='/robots.txt') return res.writeHead(404).end();
      if(req.url==='/sitemap.xml') { if(${discoveryFails}) return res.writeHead(404).end(); res.writeHead(200,{'content-type':'application/xml'}); if(${deadlineBeforeFirstPage}) deadlineExpired=true; res.end(sitemapBody); return; }
      if(${summaryStorm}&&req.url==='/real-sitemap.xml') { res.writeHead(200,{'content-type':'application/xml'}); res.end(realSitemapBody); return; }
      res.writeHead(404).end();
    });
    await new Promise(resolve=>productionServer.listen(0,'127.0.0.1',resolve));
    productionServer.unref();
    const productionOrigin='http://127.0.0.1:'+productionServer.address().port;
    const previewOrigin='https://preview.test';
    const sitemapPaths=${sitemapPaths};
    const crawlHomeBody=${crawlHomeBody};
    const realSitemapBody='<urlset><url><loc>'+productionOrigin+'/docs/guide</loc></url></urlset>';
    const sitemapBody=${summaryStorm ? "'<sitemapindex><sitemap><loc>'+productionOrigin+'/real-sitemap.xml</loc></sitemap>'+sitemapPaths.map(path=>'<sitemap><loc>'+productionOrigin+path+'</loc></sitemap>').join('')+'</sitemapindex>'" : "'<urlset>'+sitemapPaths.map(path=>'<url><loc>'+productionOrigin+path+'</loc></url>').join('')+'</urlset>'"};
    process.argv[process.argv.indexOf('--production')+1]=productionOrigin;
    process.argv[process.argv.indexOf('--preview')+1]=previewOrigin;
    globalThis.fetch=async (input,options={})=>{
      const url=new URL(input);
      hits.push((url.origin===productionOrigin?'https://docs.test':url.origin===previewOrigin?'https://preview.test':url.origin)+url.pathname);
      ${slowRoute}
      if(${crawlScenario}&&url.origin===productionOrigin&&url.pathname==='/robots.txt') return new Response('',{status:404});
      if(${crawlScenario}&&url.origin===productionOrigin&&url.pathname==='/') return new Response(${crawlHomeBody},{headers:{'content-type':'text/html'}});
      if(${crawlScenario}&&url.origin===productionOrigin&&url.pathname==='/docs/crawled') return new Response('<h1 id="guide">Guide</h1>',{headers:{'content-type':'text/html'}});
      if(${crawlScenario}&&url.origin===previewOrigin&&url.pathname==='/') return new Response('<h1 id="home">Home</h1>',{headers:{'content-type':'text/html'}});
      if(${crawlScenario}&&url.origin===previewOrigin&&url.pathname==='/docs/crawled') return new Response('',{status:404});
      if(url.origin===productionOrigin&&url.pathname==='/docs/guide') return ${parentRedirect ? "new Response(null,{status:302,headers:{location:'/docs'}})" : fragmentRedirect ? "new Response(null,{status:302,headers:{location:'/docs#api-keys'}})" : `new Response(${productionBody},{headers:{'content-type':'text/html'}})`};
      if(url.origin===productionOrigin&&url.pathname==='/docs'&&(${parentRedirect}||${fragmentRedirect})) return new Response(${fragmentRedirect ? "'<h2 id=\"api-keys\">API</h2><h2 id=\"other-section\">Other</h2>'" : "'<h2 id=\"api-keys\">API</h2>'"},{headers:{'content-type':'text/html'}});
      if(url.origin===previewOrigin&&url.pathname==='/docs/guide') return ${previewMissing||parentRedirect ? "new Response('',{status:404})" : fragmentRedirect ? "new Response('<h2 id=\"api-keys\">API</h2>',{headers:{'content-type':'text/html'}})" : topRedirect ? "new Response(null,{status:302,headers:{location:'/#%74op'}})" : topAnchor ? "new Response('<p>Preview page</p>',{headers:{'content-type':'text/html'}})" : "new Response('<h2 id=\"missing\">API</h2><div id=\"generated-widget\"></div>',{headers:{'content-type':'text/html'}})"};
      if(url.origin===previewOrigin&&url.pathname==='/'&&${topRedirect}) return new Response('<h1>Home</h1>',{headers:{'content-type':'text/html'}});
      throw new Error('unexpected request '+url.href);
    };
    process.on('exit',()=>process.stdout.write('\\nHITS:'+JSON.stringify(hits)+'\\n'));`;
  const init='data:text/javascript;base64,'+Buffer.from(transport).toString('base64');
  const env={...process.env};
  if(outputFile) env.GITHUB_OUTPUT=outputFile;
  if(summaryFile) env.GITHUB_STEP_SUMMARY=summaryFile;
  return spawnSync(process.execPath,['--import',init,'src/cli.ts','--production','http://127.0.0.1:1','--preview','http://127.0.0.1:2',...args],{encoding:'utf8',env});
};

test('auto discovery catches a removed heading and reuses the production page response',()=>{
  const result=run(['--auto-discover','--json']);
  assert.equal(result.status,1,result.stderr);
  const [jsonText,hitsLine]=result.stdout.split('\nHITS:');
  const data=JSON.parse(jsonText);
  const hits=JSON.parse(hitsLine.trim());
  assert.equal(data.discovery.method,'sitemap');
  assert.equal(data.discovery.pages,1);
  assert.equal(data.discovery.anchors,1);
  assert.equal(data.rows.length,2);
  assert.equal(data.rows.find(row=>row.path==='/docs/guide#api-keys').verdict,'regression');
  assert.equal(data.rows.find(row=>row.path==='/docs/guide').verdict,'pass');
  assert.equal(hits.filter(path=>path==='https://docs.test/docs/guide').length,1);
  assert.equal(hits.filter(path=>path==='https://preview.test/docs/guide').length,1);
  assert.ok(!hits.includes('https://docs.test/'));
});

test('auto mode falls back to bounded crawling when no sitemap inventory is usable',()=>{
  const result=run(['--auto-discover','--json'],false,false,false,false,false,false,false,undefined,false,undefined,false,true,true);
  assert.equal(result.status,1,result.stderr+'\n'+result.stdout);
  const [jsonText,hitsLine]=result.stdout.split('\nHITS:');
  const data=JSON.parse(jsonText);
  const hits=JSON.parse(hitsLine.trim());
  assert.equal(data.discovery.method,'crawl');
  assert.equal(data.discovery.fallbackReason,'no usable sitemap inventory');
  assert.equal(data.discovery.pages,2);
  assert.equal(data.rows.find(row=>row.path==='/docs/crawled').verdict,'regression');
  assert.equal(hits.filter(path=>path==='https://docs.test/docs/crawled').length,1);
});

test('sitemap mode never invokes the HTML crawler',()=>{
  const result=run(['--auto-discover','--discovery-mode','sitemap','--json'],false,false,false,false,false,false,false,undefined,false,undefined,false,true,true);
  assert.equal(result.status,2);
  const hits=JSON.parse(result.stdout.split('\nHITS:')[1].trim());
  assert.ok(!hits.includes('https://docs.test/'));
  assert.ok(!hits.includes('https://docs.test/docs/crawled'));
});

test('crawl mode skips sitemap discovery and finds pages with no sitemap',()=>{
  const result=run(['--auto-discover','--discovery-mode','crawl','--json'],false,false,false,false,false,false,false,undefined,false,undefined,false,false,true);
  assert.equal(result.status,1,result.stderr+'\n'+result.stdout);
  const [jsonText,hitsLine]=result.stdout.split('\nHITS:');
  const data=JSON.parse(jsonText);
  const hits=JSON.parse(hitsLine.trim());
  assert.equal(data.discovery.method,'crawl');
  assert.equal(data.discovery.sitemapDocuments,0);
  assert.ok(!hits.includes('sitemap /sitemap.xml'));
  assert.equal(hits.filter(path=>path==='https://docs.test/docs/crawled').length,1);
});

test('fragment-only link variants do not consume the bounded crawl-link inventory',()=>{
  const result=run(['--auto-discover','--discovery-mode','crawl','--json'],false,false,false,false,false,false,false,
    undefined,false,undefined,false,false,true,true);
  assert.equal(result.status,1,result.stderr+'\n'+result.stdout.slice(0,1000));
  const [jsonText,hitsLine]=result.stdout.split('\nHITS:');
  const data=JSON.parse(jsonText);
  const hits=JSON.parse(hitsLine.trim());
  assert.equal(data.discovery.coverage,'complete');
  assert.ok(data.rows.some(row=>row.path==='/docs/crawled'));
  assert.equal(hits.filter(path=>path==='https://docs.test/docs/crawled').length,1);
});

test('overlong in-scope crawl links make discovery coverage partial',()=>{
  const result=run(['--auto-discover','--discovery-mode','crawl','--json'],false,false,false,false,false,false,false,
    undefined,false,undefined,false,false,true,false,true);
  assert.equal(result.status,2,result.stderr+'\n'+result.stdout);
  const data=JSON.parse(result.stdout.split('\nHITS:')[0]);
  assert.equal(data.discovery.coverage,'partial');
  assert.match(data.discovery.warnings.join(' '),/per-document discovered HTML link inventory limit reached/);
  assert.ok(!data.rows.some(row=>row.path==='/docs/crawled'));
});

test('automatic #top anchors require the discovered element to remain in preview',()=>{
  const result=run(['--auto-discover','--anchors','all','--json'],false,false,false,false,false,true);
  assert.equal(result.status,1,result.stderr);
  const data=JSON.parse(result.stdout.split('\nHITS:')[0]);
  assert.equal(data.discovery.anchors,1);
  assert.equal(data.rows.find(row=>row.path==='/docs/guide#top').verdict,'regression');
});

test('page-only automatic checks preserve the browser fallback for preview redirects to #top',()=>{
  const result=run(['--auto-discover','--anchors','none','--json'],false,false,false,false,false,false,true);
  assert.equal(result.status,0,result.stderr+'\n'+result.stdout);
  const data=JSON.parse(result.stdout.split('\nHITS:')[0]);
  assert.equal(data.rows.length,1);
  assert.equal(data.rows[0].path,'/docs/guide');
  assert.equal(data.rows[0].verdict,'pass');
});

test('a #top redirect preserves page fallback but still checks discovered #top anchors',()=>{
  const result=run(['--auto-discover','--anchors','all','--json'],false,false,false,false,false,true,true);
  assert.equal(result.status,1,result.stderr+'\n'+result.stdout);
  const data=JSON.parse(result.stdout.split('\nHITS:')[0]);
  assert.equal(data.rows.find(row=>row.path==='/docs/guide').verdict,'pass');
  assert.equal(data.rows.find(row=>row.path==='/docs/guide#top').verdict,'regression');
});

test('a discovered section redirected to encoded #top still requires a destination element',()=>{
  const result=run(['--auto-discover','--json'],false,false,false,false,false,false,true);
  assert.equal(result.status,1,result.stderr+'\n'+result.stdout);
  const data=JSON.parse(result.stdout.split('\nHITS:')[0]);
  assert.equal(data.rows.find(row=>row.path==='/docs/guide').verdict,'pass');
  assert.equal(data.rows.find(row=>row.path==='/docs/guide#api-keys').verdict,'regression');
});

test('marks a discovered fragment inconclusive when production only inherits it from an undeclared parent redirect',()=>{
  const result=run(['--auto-discover','--json'],false,true);
  assert.equal(result.status,2,result.stderr);
  const [jsonText,hitsLine]=result.stdout.split('\nHITS:');
  const data=JSON.parse(jsonText);
  const hits=JSON.parse(hitsLine.trim());
  const anchor=data.rows.find(row=>row.path==='/docs/guide#api-keys');
  assert.equal(anchor.verdict,'inconclusive');
  assert.match(anchor.production,/parent page inherits cited anchor/);
  assert.equal(hits.filter(path=>path==='https://docs.test/docs/guide').length,1);
});

test('skips preview for a late page but retains completion when another group was inspected',async()=>{
  const outputDir=await mkdtemp(join(tmpdir(),'citation-ci-output-'));
  try {
    const outputFile=join(outputDir,'github-output');
    const result=run(['--auto-discover','--discovery-timeout','1000','--concurrency','1','--json'],false,false,true,false,false,false,false,outputFile);
    assert.equal(result.status,2,result.stderr);
    const [jsonText,hitsLine]=result.stdout.split('\nHITS:');
    const data=JSON.parse(jsonText);
    const hits=JSON.parse(hitsLine.trim());
    const uninspected=data.rows.find(row=>row.path==='/docs/guide');
    assert.equal(uninspected.verdict,'inconclusive');
    assert.match(uninspected.preview,/preview inspection skipped/);
    assert.equal(hits.filter(path=>path==='https://preview.test/docs/guide').length,0);
    const output=await readFile(outputFile,'utf8');
    assert.match(output,/^comparison-complete=true$/m);
    assert.match(output,/^discovery-complete=false$/m);
  } finally {
    await rm(outputDir,{recursive:true,force:true});
  }
});

test('leaves comparison incomplete when discovery misses every production baseline',async()=>{
  const outputDir=await mkdtemp(join(tmpdir(),'citation-ci-output-'));
  try {
    const outputFile=join(outputDir,'github-output');
    const result=run(['--auto-discover','--discovery-timeout','1000','--json'],false,false,false,false,false,false,false,outputFile,true);
    assert.equal(result.status,2,result.stderr);
    const [jsonText,hitsLine]=result.stdout.split('\nHITS:');
    const data=JSON.parse(jsonText);
    const hits=JSON.parse(hitsLine.trim());
    assert.equal(data.rows[0].verdict,'inconclusive');
    assert.match(data.rows[0].preview,/preview inspection skipped/);
    assert.equal(hits.filter(path=>path.startsWith('https://preview.test/')).length,0);
    const output=await readFile(outputFile,'utf8');
    assert.match(output,/^comparison-complete=false$/m);
    assert.match(output,/^discovery-complete=false$/m);
  } finally {
    await rm(outputDir,{recursive:true,force:true});
  }
});

test('does not generate sibling anchors for a fragment-replacing source redirect',()=>{
  const result=run(['--auto-discover','--json'],false,false,false,true);
  assert.equal(result.status,0,result.stderr);
  const data=JSON.parse(result.stdout.split('\nHITS:')[0]);
  assert.deepEqual(data.rows.map(row=>row.path).sort(),['/docs/guide','/docs/guide#api-keys']);
  assert.ok(data.rows.every(row=>row.verdict==='pass'));
});

test('automatic discovery validates limits and rejects combining inventory providers',()=>{
  const invalidLimit=run(['--auto-discover','--max-pages','0','--json']);
  assert.equal(invalidLimit.status,2);
  assert.match(invalidLimit.stderr,/max-pages must be an integer/);
  const mixed=run(['--auto-discover','--file','citations.txt']);
  assert.equal(mixed.status,2);
  assert.match(mixed.stderr,/^Citation CI: node src\/cli/);
});

test('bounds large discovery warnings while preserving confirmed regressions in the step summary',async()=>{
  const outputDir=await mkdtemp(join(tmpdir(),'citation-ci-summary-'));
  try {
    const summaryFile=join(outputDir,'github-summary');
    const result=run(['--auto-discover','--json'],false,false,false,false,false,false,false,undefined,false,summaryFile,true);
    assert.equal(result.status,1,result.stderr);
    const data=JSON.parse(result.stdout.split('\nHITS:')[0]);
    assert.equal(data.rows.find(row=>row.path==='/docs/guide#api-keys').verdict,'regression');
    const summary=await readFile(summaryFile,'utf8');
    assert.ok(summary.length<100000,`summary was ${summary.length} characters`);
    assert.match(summary,/Warnings \(35\)/);
    assert.match(summary,/truncated; full diagnostics in workflow log/);
    assert.match(summary,/<pre><code>[\s\S]*<\/code><\/pre>/);
    assert.match(summary,/<b>regression<\/b>/);
  } finally {
    await rm(outputDir,{recursive:true,force:true});
  }
});

test('none and all anchor policies change targets predictably',()=>{
  const all=run(['--auto-discover','--anchors','all','--json']);
  assert.equal(all.status,1,all.stderr);
  const allData=JSON.parse(all.stdout.split('\nHITS:')[0]);
  assert.equal(allData.discovery.anchors,2);
  assert.ok(allData.rows.some(row=>row.path==='/docs/guide#generated-widget'));

  const none=run(['--auto-discover','--anchors','none','--json']);
  assert.equal(none.status,0,none.stderr);
  const noneData=JSON.parse(none.stdout.split('\nHITS:')[0]);
  assert.equal(noneData.discovery.anchors,0);
  assert.deepEqual(noneData.rows.map(row=>row.path),['/docs/guide']);
});

test('Action exposes auto discovery and only forwards discovery defaults when enabled',async()=>{
  const action=await readFile('action.yml','utf8');
  const cli=await readFile('src/cli.ts','utf8');
  assert.match(action,/^  auto-discover:/m);
  assert.match(action,/^  anchors:/m);
  assert.match(action,/^  discovery-timeout:/m);
  assert.match(action,/^  discovery-complete:/m);
  assert.match(cli,/discovery-complete=\$\{discoveryComplete\}/);
  assert.match(action,/if \[\[ "\$AUTO_DISCOVER" == true \]\]; then/m);
  assert.match(action,/args\+\=\(--auto-discover --discovery-mode/);
});

test('oversized production HTML marks anchor discovery partial while preserving page status',()=>{
  const result=run(['--auto-discover','--json'],true);
  assert.equal(result.status,2,result.stderr);
  const data=JSON.parse(result.stdout.split('\nHITS:')[0]);
  assert.equal(data.discovery.coverage,'partial');
  assert.match(data.discovery.warnings.join(' '),/could not be inspected for automatic anchor discovery/);
  assert.deepEqual(data.rows.map(row=>row.path),['/docs/guide']);
  assert.equal(data.rows[0].verdict,'pass');
});

test('anchor discovery failure does not mask a confirmed page regression',()=>{
  const result=run(['--auto-discover','--json'],true,false,false,false,true);
  assert.equal(result.status,1,result.stderr);
  const data=JSON.parse(result.stdout.split('\nHITS:')[0]);
  assert.equal(data.discovery.coverage,'partial');
  assert.equal(data.rows.find(row=>row.path==='/docs/guide').verdict,'regression');
});

test('per-page anchor truncation is surfaced as incomplete automatic discovery',()=>{
  const result=run(['--auto-discover','--anchors','all','--max-anchors-per-page','1','--json']);
  assert.equal(result.status,1,result.stderr);
  const data=JSON.parse(result.stdout.split('\nHITS:')[0]);
  assert.equal(data.discovery.coverage,'partial');
  assert.match(data.discovery.warnings.join(' '),/per-page automatic anchor limit reached/);
  assert.equal(data.discovery.anchors,1);
});

test('automatic discovery reports missing sitemap before falling back to crawling',async()=>{
  const outputDir=await mkdtemp(join(tmpdir(),'citation-ci-failure-'));
  try {
    const outputFile=join(outputDir,'github-output');
    const result=run(['--auto-discover','--json'],false,false,false,false,false,false,false,outputFile,false,undefined,false,true);
    assert.equal(result.status,2,result.stderr);
    const [jsonText]=result.stdout.split('\nHITS:');
    const data=JSON.parse(jsonText);
    assert.equal(data.discovery.method,'crawl');
    assert.equal(data.discovery.coverage,'partial');
    assert.match(data.discovery.fallbackReason,/no usable sitemap inventory/);
    const output=await readFile(outputFile,'utf8');
    assert.match(output,/^discovery-complete=false$/m);
  } finally {
    await rm(outputDir,{recursive:true,force:true});
  }
});

test('robots-blocked sitemap baselines never report comparison-complete',async()=>{
  const outputDir=await mkdtemp(join(tmpdir(),'citation-ci-blocked-'));
  try {
    const outputFile=join(outputDir,'github-output');
    const transport=`import {createServer} from 'node:http';
      const hits=[];
      let origin='';
      const server=createServer((req,res)=>{
        hits.push(req.url);
        if(req.url==='/robots.txt'){res.writeHead(200,{'content-type':'text/plain'});res.end('User-agent: *\\nDisallow: /');return;}
        if(req.url==='/sitemap.xml'){res.writeHead(200,{'content-type':'application/xml'});res.end('<urlset><url><loc>'+origin+'/</loc></url></urlset>');return;}
        res.writeHead(404).end();
      });
      await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
      server.unref();
      origin='http://127.0.0.1:'+server.address().port;
      process.argv[process.argv.indexOf('--production')+1]=origin;
      process.argv[process.argv.indexOf('--preview')+1]='https://preview.test';
      globalThis.fetch=async input=>{hits.push('fetch '+new URL(input).href);throw new Error('unexpected fetch');};
      process.on('exit',()=>process.stdout.write('\\nHITS:'+JSON.stringify(hits)+'\\n'));`;
    const init='data:text/javascript;base64,'+Buffer.from(transport).toString('base64');
    const result=spawnSync(process.execPath,['--import',init,'src/cli.ts','--production','http://127.0.0.1:1',
      '--preview','http://127.0.0.1:2','--auto-discover','--json'],
    {encoding:'utf8',env:{...process.env,GITHUB_OUTPUT:outputFile}});
    assert.equal(result.status,2,result.stderr+'\n'+result.stdout);
    const [jsonText,hitsLine]=result.stdout.split('\nHITS:');
    const data=JSON.parse(jsonText);
    const hits=JSON.parse(hitsLine.trim());
    assert.equal(data.discovery.sitemapStatus,'usable');
    assert.equal(data.rows.length,1);
    assert.equal(data.rows[0].verdict,'inconclusive');
    assert.ok(!hits.some(hit=>hit.startsWith('fetch ')),JSON.stringify(hits));
    const output=await readFile(outputFile,'utf8');
    assert.match(output,/^comparison-complete=false$/m);
  } finally {
    await rm(outputDir,{recursive:true,force:true});
  }
});
