import { parseArgs } from 'node:util';
import { appendFile, writeFile } from 'node:fs/promises';
import { BLOCKED_DETAIL, inspectDocument, site, verdict } from './check.ts';
import { inventory } from './inventory.ts';
import { discover } from './discover.ts';
import { previewForCommit } from './vercel.ts';
import { discoverSitemap } from './sitemap.ts';
import { discoverCrawl } from './crawl.ts';
import { compilePathMatchers, pathInCrawlScope } from './path-filter.ts';
import type { SitemapResult } from './sitemap.ts';
import type { Finding, Source } from './check.ts';

const usage = 'node src/cli.ts --production ORIGIN (--preview ORIGIN | --vercel-project ID --commit SHA) (--file citations.csv | --source-repo OWNER/REPO [--source-path PATH] | --auto-discover [--discovery-mode auto|sitemap|crawl]) [--anchors none|headings|all] [--max-pages NUMBER] [--concurrency NUMBER] [--include-path GLOB] [--exclude-path GLOB] [--json]';

function boundedInteger(value: string | undefined, fallback: number, name: string, min: number, max: number) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  return number;
}

function parentMoves(raw: string | undefined): Map<string, string> {
  if (raw === undefined) return new Map();
  const moves: unknown = JSON.parse(raw);
  if (!moves || typeof moves !== 'object' || Array.isArray(moves))
    throw new Error('--parent-moves expects a JSON object of source to destination paths');
  const result = new Map<string, string>();
  for (const [from, to] of Object.entries(moves)) {
    for (const path of [from, to]) {
      if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('#'))
        throw new Error('--parent-moves requires exact origin-relative paths without fragments');
      const url = new URL(path, 'https://docs.invalid');
      if (url.origin !== 'https://docs.invalid' || url.pathname + url.search !== path)
        throw new Error('--parent-moves requires canonical paths and queries');
    }
    result.set(from, to);
  }
  return result;
}

async function main() {
  const { values } = parseArgs({ options: {
    production: { type: 'string' }, preview: { type: 'string' }, file: { type: 'string' },
    'source-repo': {type:'string'}, 'source-path': {type:'string'}, 'vercel-project': {type:'string'}, commit: {type:'string'},
    'parent-moves': { type: 'string' }, 'error-page-marker': { type: 'string' },
    'auto-discover': { type: 'boolean' }, 'discovery-mode': { type: 'string' }, anchors: { type: 'string' },
    'include-path': { type: 'string', multiple: true }, 'exclude-path': { type: 'string', multiple: true },
    'max-pages': { type: 'string' }, 'max-anchors-per-page': { type: 'string' }, 'max-depth': { type: 'string' }, 'concurrency': {type:'string'},
    'request-timeout': { type: 'string' }, 'discovery-timeout': { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
  } });
  if (values.help) { console.log(usage); return 0; }
  const sourceCount = Number(Boolean(values.file)) + Number(Boolean(values['source-repo'])) + Number(Boolean(values['auto-discover']));
  if (!values.production || sourceCount !== 1 || (!!values['source-path'] && !values['source-repo']) ||
      !!values.preview === !!values['vercel-project'] || !!values['vercel-project'] !== !!values.commit) throw new Error(usage);
  const anchors = values.anchors ?? 'headings';
  if (!['none', 'headings', 'all'].includes(anchors)) throw new Error('--anchors must be none, headings, or all');
  const discoveryMode = values['discovery-mode'] ?? 'auto';
  if (!['auto', 'sitemap', 'crawl'].includes(discoveryMode)) throw new Error('--discovery-mode must be auto, sitemap, or crawl');
  if (!values['auto-discover'] && (values['discovery-mode'] !== undefined || values.anchors !== undefined || values['include-path'] || values['exclude-path'] ||
      values['max-pages'] || values['max-anchors-per-page'] || values['max-depth'] || values.concurrency || values['request-timeout'] || values['discovery-timeout']))
    throw new Error('Automatic discovery options require --auto-discover');
  const maxPages = boundedInteger(values['max-pages'], 1000, 'max-pages', 1, 10000);
  const maxAnchors = boundedInteger(values['max-anchors-per-page'], 200, 'max-anchors-per-page', 0, 2000);
  const maxDepth = boundedInteger(values['max-depth'], 10, 'max-depth', 0, 20);
  const concurrency = boundedInteger(values.concurrency, 4, 'concurrency', 1, 16);
  const requestTimeout = boundedInteger(values['request-timeout'], 10000, 'request-timeout', 100, 120000);
  const discoveryTimeout = boundedInteger(values['discovery-timeout'], 300000, 'discovery-timeout', 1000, 3600000);
  const policy = { parentMoves: parentMoves(values['parent-moves']), errorPageMarker: values['error-page-marker'] };
  const production = site(values.production);
  const preview = values.preview ? site(values.preview) : await previewForCommit(values['vercel-project']!, values.commit!, process.env.VERCEL_TOKEN, process.env.VERCEL_TEAM_ID);
  if (production.origin === preview.origin) throw new Error('Choose distinct production and preview origins');
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (bypass && (preview.protocol !== 'https:' || !/^[!-~]+$/.test(bypass)))
    throw new Error('Vercel protection bypass requires an HTTPS preview and a valid header value');
  const previewPolicy = {
    ...policy,
    ...(values['auto-discover'] ? { verifyTopAnchor: true } : {}),
    ...(bypass ? { headers: {'x-vercel-protection-bypass': bypass} } : {})
  };
  let citations = values.file ? await inventory(production, values.file) : values['source-repo'] ?
    await discover(production, values['source-repo'], values['source-path']) : [];
  let autoDiscovery: (SitemapResult & { method: 'sitemap' | 'crawl' | 'combined'; fallbackReason?: string; robotsBlocked: number }) | undefined;
  if (values['auto-discover']) {
    const deadline = Date.now() + discoveryTimeout;
    const requestBudget = { remaining: maxPages + 2000 };
    const discoveryOptions = {
      maxPages, maxDocuments: 1000, maxTotalAnchors: 100000, maxDepth, concurrency, requestTimeout, discoveryTimeout,
      deadline, requestBudget, includePaths: values['include-path'] ?? [], excludePaths: values['exclude-path'] ?? [],
      anchors: anchors as 'none' | 'headings' | 'all', maxAnchorsPerPage: maxAnchors, errorPageMarker: policy.errorPageMarker
    };
    const includeMatchers = compilePathMatchers(discoveryOptions.includePaths, 'include');
    const excludeMatchers = compilePathMatchers(discoveryOptions.excludePaths, 'exclude');
    const crawlSeedPaths = new Set(['/']);
    const inspectProduction = async (url: URL, anchorSink: Set<string>, signal: AbortSignal, onAnchorLimit: () => void,
      anchorFindings: Map<string, Finding>, onAnchorFailure: () => void, onInvalidAnchor: () => void,
      onLinkLimit: () => void,
      discoveredLinks?: Set<string>, beforeRequest?: (url: URL) => Promise<boolean>,
      onDocumentResponse?: (url: URL, contentType: string, status: number) => void) => {
      let documentLinkCount = 0;
      let documentLinkLength = 0;
      const maxDocumentLinks = Math.ceil(100000 / concurrency);
      const maxDocumentLinkLength = Math.ceil(8 * 1024 * 1024 / concurrency);
      const requestAllowed = async (target: URL) => {
        if (beforeRequest && !await beforeRequest(target)) return false;
        return true;
      };
      const [finding] = await inspectDocument([url], production, {
        ...policy,
        headers: { 'user-agent': 'Citation-CI/1.0' },
        anchorSink: anchors === 'none' ? undefined : anchorSink,
        anchorFindingSink: anchors === 'none' ? undefined : anchorFindings,
        onAnchorLimit, onAnchorFailure, onInvalidAnchor,
        anchorMode: anchors === 'all' ? 'all' : 'headings', maxAnchors, signal,
        beforeRequest: requestAllowed,
        onDocumentResponse,
        onDocumentLinkLimit: onLinkLimit,
        deadline,
        ...(discoveredLinks ? { onDocumentLinks: (_documentUrl, link) => {
          const target = new URL(link);
          target.hash = '';
          if (!['http:', 'https:'].includes(target.protocol) || target.origin !== production.origin ||
              target.username || target.password) return true;
          // Out-of-scope links are never crawled, so they must not exhaust the per-document budget.
          if (!pathInCrawlScope(target.pathname, discoveryOptions.includePaths, includeMatchers,
            excludeMatchers, crawlSeedPaths).traversable) return true;
          if (target.href.length > 8192) {
            onLinkLimit();
            return true;
          }
          if (discoveredLinks.has(target.href)) return true;
          if (documentLinkCount >= maxDocumentLinks || documentLinkLength + target.href.length > maxDocumentLinkLength)
            return false;
          discoveredLinks.add(target.href);
          documentLinkCount++;
          documentLinkLength += target.href.length;
          return true;
        } } : {})
      });
      return finding;
    };
    try {
      if (discoveryMode === 'crawl') {
        autoDiscovery = await discoverCrawl(production, discoveryOptions, inspectProduction);
      } else {
        const sitemap = await discoverSitemap(production, {
          ...discoveryOptions, allowEmpty: discoveryMode === 'auto', collectLinks: discoveryMode === 'auto'
        }, inspectProduction);
        if (discoveryMode === 'sitemap' || sitemap.sitemapStatus === 'usable') {
          autoDiscovery = { ...sitemap, method: 'sitemap' };
        } else {
          autoDiscovery = await discoverCrawl(production, discoveryOptions, inspectProduction, sitemap);
        }
      }
    } catch (error) {
      if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'discovery-complete=false\n');
      throw error;
    }
    if (requestBudget.remaining < 0 && !autoDiscovery.warnings.some(warning => /request limit/.test(warning))) {
      autoDiscovery.coverage = 'partial';
      if (autoDiscovery.warnings.length < 50) autoDiscovery.warnings.push('aggregate discovery request limit reached');
    }
    citations = autoDiscovery.citations;
  }
  const rows: { path: string; count: number; engines: string[]; sources?: Source[]; verdict: ReturnType<typeof verdict>;
    production: string; preview: string }[] = [];
  const documents = new Map<string, number[]>();
  let inspectedComparisonGroups = 0;
  for (const [index, citation] of citations.entries()) {
    const key = citation.url.href.split('#', 1)[0];
    const indexes = documents.get(key);
    if (indexes) indexes.push(index);
    else documents.set(key, [index]);
  }
  const pending = documents.values();
  async function worker() {
    for (const indexes of pending) {
      const urls = indexes.map(i => citations[i].url);
      // A policy-blocked baseline was never compared, so it must not report comparison-complete.
      const missingProductionBaselines = Boolean(autoDiscovery && indexes.every(i => {
        const baselineFinding = autoDiscovery!.baseline.get(citations[i].url.href);
        return !baselineFinding || baselineFinding.detail === BLOCKED_DETAIL;
      }));
      let previewFindings: Promise<Finding[]>;
      if (missingProductionBaselines) {
        previewFindings = Promise.resolve(indexes.map(() => ({
          state: 'unknown' as const,
          detail: 'preview inspection skipped because production discovery baseline is missing'
        })));
      } else {
        inspectedComparisonGroups++;
        previewFindings = inspectDocument(urls, preview, previewPolicy);
      }
      const [live, next] = await Promise.all([
        autoDiscovery ? Promise.resolve(indexes.map(i => autoDiscovery!.baseline.get(citations[i].url.href) ??
          { state: 'unknown' as const, detail: 'missing production discovery baseline' })) : inspectDocument(urls, production, policy),
        previewFindings
      ]);
      for (const [position, index] of indexes.entries()) {
        const {url, count, engines} = citations[index];
        const path = url.pathname + (url.search ? '?[redacted]' : '') + url.hash;
        rows[index] = {path, count, engines: [...engines].sort(), sources: citations[index].sources, verdict: verdict(live[position], next[position]),
          production: live[position].detail, preview: bypass ? next[position].detail.replaceAll(bypass, '[redacted]') : next[position].detail};
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(concurrency, documents.size)}, worker));
  const rank = {regression:0, inconclusive:1, 'pre-existing':2, fixed:3, pass:4};
  rows.sort((a,b)=>rank[a.verdict]-rank[b.verdict] || b.count-a.count);
  const regressions = rows.filter(row => row.verdict === 'regression').length;
  const unknown = rows.filter(row => row.verdict === 'inconclusive').length;
  const summary = rows.length + ' checked, ' + regressions + ' new regression' + (regressions === 1 ? '' : 's') + ', ' + unknown + ' inconclusive' +
    (autoDiscovery ? `; ${autoDiscovery.method} discovery: ${autoDiscovery.pages} pages, ${autoDiscovery.anchors} anchors (${autoDiscovery.coverage})` : '');
  const lines = rows.map(row => ('[' + row.verdict + ']' + '  ' + row.path + '  | live: ' + row.production +
    '  | preview: ' + row.preview + '  | citations: ' + row.count + ' ' + row.engines.join(', ') +
    (row.sources?.length ? ' | published in: '+row.sources[0].permalink : '')).trimEnd().replace(/[\u0000-\u001f\u007f]/g, ' '));
  const discoveryLines = autoDiscovery ? `\nDiscovery: ${autoDiscovery.method}, sitemap ${autoDiscovery.sitemapStatus}, ${autoDiscovery.sitemapDocuments} sitemap documents, ${autoDiscovery.pages} pages discovered, ${autoDiscovery.inspected} pages inspected, ${autoDiscovery.anchors} anchors, ${autoDiscovery.coverage} coverage within configured scope (not exhaustive)` +
    (autoDiscovery.robotsBlocked ? `, ${autoDiscovery.robotsBlocked} robots-blocked destinations` : '') +
    (autoDiscovery.fallbackReason ? `, fallback: ${autoDiscovery.fallbackReason}` : '') +
    (autoDiscovery.warnings.length ? '\nWarnings: ' + autoDiscovery.warnings.join('; ') : '') : '';
  const report = 'Citation CI: ' + summary + discoveryLines + '\n' + lines.join('\n');
  const discoveryReport = autoDiscovery ? { method: autoDiscovery.method, sitemapDocuments: autoDiscovery.sitemapDocuments,
    pages: autoDiscovery.pages, inspected: autoDiscovery.inspected, anchors: autoDiscovery.anchors,
    coverage: autoDiscovery.coverage, coverageScope: 'configured', sitemapStatus: autoDiscovery.sitemapStatus,
    robotsBlocked: autoDiscovery.robotsBlocked,
    ...(autoDiscovery.fallbackReason ? { fallbackReason: autoDiscovery.fallbackReason } : {}), warnings: autoDiscovery.warnings } : undefined;
  if (autoDiscovery?.warnings.length) console.error('Discovery warnings: ' + autoDiscovery.warnings.join('; '));
  console.log(values.json ? JSON.stringify({ summary, discovery: discoveryReport, rows }, null, 2) : report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const short = (s: string, limit: number) => escape(s.length > limit ? s.slice(0, limit - 1) + '…' : s);
    const findings = rows.filter(r => !['pass','fixed'].includes(r.verdict));
    const notice = 'Additional findings omitted. See the workflow log for the full list.\n';
    const summaryLimit = 100000;
    const warningText = autoDiscovery?.warnings.join('; ') ?? '';
    const warningSummary = warningText.length > 500 ? warningText.slice(0, 500) + '… [truncated; full diagnostics in workflow log]' : warningText;
    const summaryDiscoveryLines = autoDiscovery ? `\nDiscovery: ${autoDiscovery.method}, sitemap ${autoDiscovery.sitemapStatus}, ${autoDiscovery.sitemapDocuments} sitemap documents, ${autoDiscovery.pages} pages discovered, ${autoDiscovery.inspected} pages inspected, ${autoDiscovery.anchors} anchors, ${autoDiscovery.coverage} coverage within configured scope (not exhaustive)` +
      (autoDiscovery.robotsBlocked ? `, ${autoDiscovery.robotsBlocked} robots-blocked destinations` : '') +
      (autoDiscovery.fallbackReason ? `, fallback: ${autoDiscovery.fallbackReason}` : '') +
      (warningText ? `\nWarnings (${autoDiscovery.warnings.length}):\n<pre><code>${escape(warningSummary)}</code></pre>` : '') : '';
    let report = '## Citation CI\n\n' + summary + summaryDiscoveryLines.replaceAll('\n', '\n\n') + '\n\n';
    if (report.length > summaryLimit - (findings.length ? 16384 : notice.length))
      report = '## Citation CI\n\n' + short(summary, 512) + '\n\n';
    let shown = 0;
    for (const r of findings.slice(0, 100)) {
      const source = r.sources?.[0];
      const sourceLabel = source ? short(`${source.repo}/${source.path}:${source.line}`, 256) : '';
      const sourceLink = source ? (source.permalink.length <= 512 ?
        `<br>Published in: <a href="${escape(source.permalink).replaceAll('"','&quot;')}">${sourceLabel}</a>` : `<br>Published in: ${sourceLabel}`) : '';
      const entry = `<p><b>${r.verdict}</b> <code>${short(r.path, 512)}</code> — live: ${short(r.production, 512)}; preview: ${short(r.preview, 512)}` +
        sourceLink +
        (r.verdict === 'regression' && r.preview === 'missing HTML anchor' ? '<br>Restore the anchor or redirect to its replacement.' : '') + '</p>';
      const reserve = shown + 1 < findings.length ? notice.length : 0;
      if (report.length + entry.length + 1 + reserve > summaryLimit) break;
      report += entry + '\n';
      shown++;
    }
    if (shown < findings.length && report.length + notice.length <= summaryLimit) report += notice;
    await appendFile(process.env.GITHUB_STEP_SUMMARY, report);
  }
  if (process.env.CITATION_COMMENT_FILE) {
    const findings = rows.filter(row => row.verdict === 'regression' || row.verdict === 'inconclusive');
    await writeFile(process.env.CITATION_COMMENT_FILE, JSON.stringify({summary, findings: findings.slice(0, 5)}));
  }
  const discoveryComplete = !autoDiscovery || autoDiscovery.coverage === 'complete';
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,
    `comparison-complete=${inspectedComparisonGroups > 0}\ndiscovery-complete=${discoveryComplete}\n`);
  if (process.env.GITHUB_ACTIONS && (regressions || unknown)) {
    const escapeCommand = (s: string) => s.replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A');
    console.error('::warning title=Published link check::'+summary+' — see the job summary for details.');
    for (const row of rows.filter(r=>r.verdict==='regression').slice(0,3)) {
      console.error('::warning title=Published link regression::'+escapeCommand(`${row.path}: ${row.preview}` +
        (row.sources?.length ? ` — published in ${row.sources[0].permalink}` : '')));
    }
  }
  return regressions ? 1 : unknown || !discoveryComplete ? 2 : 0;
}
try { process.exitCode = await main(); }
catch (error) {
  console.error('Citation CI: ' + (error instanceof Error ? error.message : 'check failed'));
  process.exitCode = 2;
}
