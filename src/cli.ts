import { parseArgs } from 'node:util';
import { appendFile, writeFile } from 'node:fs/promises';
import { BLOCKED_DETAIL, inspectDocument, site, verdict } from './check.ts';
import { loadInventory } from './inventory.ts';
import { discover } from './discover.ts';
import { discoverExternal, validateGitHubScope } from './github-search.ts';
import { previewForCommit } from './vercel.ts';
import { discoverSitemap } from './sitemap.ts';
import { discoverCrawl } from './crawl.ts';
import { compilePathMatchers, pathInCrawlScope } from './path-filter.ts';
import { parseRobots, robotsAllows } from './robots.ts';
import { isSensitiveTarget, mergeInventory, readInventoryJsonLenient, referenceSource, relativeTarget, writeInventoryJson } from './inventory-json.ts';
import type { SitemapResult } from './sitemap.ts';
import type { Finding, Source } from './check.ts';
import type { JsonInventory, JsonReference } from './inventory-json.ts';

const usage = 'node src/cli.ts --production ORIGIN (--preview ORIGIN | --vercel-project ID --commit SHA | --output FILE) (--file citations.csv|citation-inventory.json | --source-repo OWNER/REPO [--source-path PATH] | --auto-discover [--discovery-mode auto|sitemap|crawl] [--external-discovery github --github-org ORG] [--github-repo OWNER/REPO]) [--output FILE] [--anchors none|headings|all] [--max-pages NUMBER] [--concurrency NUMBER] [--include-path GLOB] [--exclude-path GLOB] [--json]';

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
    'external-discovery': { type: 'string' }, 'github-org': { type: 'string' }, 'github-repo': { type: 'string' },
    'github-max-results': { type: 'string' }, 'github-max-requests': { type: 'string' }, output: { type: 'string' },
    'include-path': { type: 'string', multiple: true }, 'exclude-path': { type: 'string', multiple: true },
    'max-pages': { type: 'string' }, 'max-anchors-per-page': { type: 'string' }, 'max-depth': { type: 'string' }, 'concurrency': {type:'string'},
    'request-timeout': { type: 'string' }, 'discovery-timeout': { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
  } });
  if (values.help) { console.log(usage); return 0; }
  const sourceCount = Number(Boolean(values.file)) + Number(Boolean(values['source-repo'])) + Number(Boolean(values['auto-discover']));
  const previewRequested = Boolean(values.preview) || Boolean(values['vercel-project']);
  if (values['external-discovery'] !== undefined && values['external-discovery'] !== 'github')
    throw new Error('--external-discovery must be github');
  const external = values['external-discovery'] === 'github';
  if (!external && (values['github-org'] || values['github-repo'] || values['github-max-results'] || values['github-max-requests']))
    throw new Error('GitHub discovery options require --external-discovery github');
  if (external && !values['auto-discover']) throw new Error('--external-discovery github requires --auto-discover');
  if (external) validateGitHubScope(values['github-org'], values['github-repo']);
  if (!values.production || sourceCount !== 1 || (!!values['source-path'] && !values['source-repo']) ||
      (!values.output && !previewRequested) || (previewRequested && !!values.preview === !!values['vercel-project']) ||
      !!values['vercel-project'] !== !!values.commit) throw new Error(usage);
  if (values.output !== undefined && (!values.output || values.output.endsWith('/')))
    throw new Error('--output must be a file path');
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
  const githubMaxResults = boundedInteger(values['github-max-results'], 200, 'github-max-results', 1, 1000);
  const githubMaxRequests = boundedInteger(values['github-max-requests'], 50, 'github-max-requests', 1, 2000);
  const policy = { parentMoves: parentMoves(values['parent-moves']), errorPageMarker: values['error-page-marker'] };
  const production = site(values.production);
  const preview = !previewRequested ? undefined : values.preview ? site(values.preview) :
    await previewForCommit(values['vercel-project']!, values.commit!, process.env.VERCEL_TOKEN, process.env.VERCEL_TEAM_ID);
  if (preview && production.origin === preview.origin) throw new Error('Choose distinct production and preview origins');
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (bypass && (!preview || preview.protocol !== 'https:' || !/^[!-~]+$/.test(bypass)))
    throw new Error('Vercel protection bypass requires an HTTPS preview and a valid header value');
  const loaded = values.file ? await loadInventory(production, values.file) : undefined;
  const loadedDiscovery = loaded?.json?.discovery;
  // The destination inventory is always merged, even when --file supplies the incoming targets.
  let existingInventory: JsonInventory | undefined;
  if (values.output) {
    try { existingInventory = await readInventoryJsonLenient(production, values.output); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  // An inventory saved from automatic discovery keeps explicit #top anchor semantics when reloaded.
  const strictTop = Boolean(values['auto-discover']) ||
    ['sitemap', 'crawl', 'combined'].includes(loadedDiscovery?.production?.method ?? '') ||
    ['sitemap', 'crawl', 'combined'].includes(existingInventory?.discovery.production?.method ?? '');
  const previewPolicy = {
    ...policy,
    ...(strictTop ? { verifyTopAnchor: true } : {}),
    ...(bypass ? { headers: {'x-vercel-protection-bypass': bypass} } : {})
  };
  const comparisonPolicy = strictTop ? { ...policy, verifyTopAnchor: true } : policy;
  let citations = loaded ? loaded.citations : values['source-repo'] ?
    await discover(production, values['source-repo'], values['source-path']) : [];
  const loadedSources = new Map<string, string[]>();
  for (const item of loaded?.json?.targets ?? []) loadedSources.set(item.url, item.discoverySources);
  let autoDiscovery: (SitemapResult & { method: 'sitemap' | 'crawl' | 'combined'; fallbackReason?: string; robotsBlocked: number }) | undefined;
  const includePaths = values['include-path'] ?? [];
  const excludePaths = values['exclude-path'] ?? [];
  const includeMatchers = compilePathMatchers(includePaths, 'include');
  const excludeMatchers = compilePathMatchers(excludePaths, 'exclude');
  const crawlSeedPaths = new Set(['/']);
  // Production discovery and any external baseline fallback share one deadline and request budget.
  const discoveryDeadline = Date.now() + discoveryTimeout;
  const discoveryBudget = { remaining: maxPages + 2000 };
  if (values['auto-discover']) {
    const deadline = discoveryDeadline;
    const requestBudget = discoveryBudget;
    const discoveryOptions = {
      maxPages, maxDocuments: 1000, maxTotalAnchors: 100000, maxDepth, concurrency, requestTimeout, discoveryTimeout,
      deadline, requestBudget, includePaths, excludePaths,
      anchors: anchors as 'none' | 'headings' | 'all', maxAnchorsPerPage: maxAnchors, errorPageMarker: policy.errorPageMarker
    };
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
  const productionTargets = new Set<string>();
  const sensitiveTargets = new Set<string>();
  const recordProductionTarget = (url: URL) => {
    if (isSensitiveTarget(url)) sensitiveTargets.add(relativeTarget(url));
    else productionTargets.add(relativeTarget(url));
  };
  for (const citation of citations)
    if (!loadedSources.has(relativeTarget(citation.url))) recordProductionTarget(citation.url);
  let externalDiscovery: Awaited<ReturnType<typeof discoverExternal>> | undefined;
  let externalReferences = new Map<string, JsonReference[]>();
  const externalWarnings: string[] = [];
  const githubScopes = [...(values['github-org'] ? [`org:${values['github-org']}`] : []),
    ...(values['github-repo'] ? [`repo:${values['github-repo']}`] : [])];
  let filteredExternal = 0;
  let robotsFiltered = 0;
  let robotsUnknown = 0;
  let robotsDeadlineExhausted = 0;
  const externalRobotsPolicy = autoDiscovery?.robots.state === 'available' && autoDiscovery.robots.text !== undefined ?
    parseRobots(autoDiscovery.robots.text, undefined, discoveryDeadline) : undefined;
  // Robots rules apply whenever automatic discovery produced a readable robots.txt; an unreadable file is not a denial.
  const externalRobots = (url: URL): 'allowed' | 'denied' | 'deadline' | 'unavailable' => {
    if (!autoDiscovery || autoDiscovery.robots.state === 'missing') return 'allowed';
    if (!externalRobotsPolicy) return 'unavailable';
    const decision = robotsAllows(url, externalRobotsPolicy, discoveryDeadline);
    return decision === undefined ? 'deadline' : decision ? 'allowed' : 'denied';
  };
  // Retained inventory targets must satisfy the same path and robots rules as fresh external references.
  // Inconclusive robots evaluations (unreadable file or exhausted deadline) preserve historical entries.
  const retainedTargetAllowed = (url: URL): 'allowed' | 'denied' | 'deadline' | 'unavailable' => {
    if (!pathInCrawlScope(url.pathname, includePaths, includeMatchers, excludeMatchers, crawlSeedPaths).eligible) return 'denied';
    const robots = externalRobots(url);
    if (robots === 'deadline') robotsDeadlineExhausted++;
    if (robots === 'unavailable') robotsUnknown++;
    return robots;
  };
  if (external) {
    try {
      externalDiscovery = await discoverExternal(production, {
        org: values['github-org'], repo: values['github-repo'], maxResults: githubMaxResults, maxRequests: githubMaxRequests,
        // Production discovery, GitHub search, and baseline fallback share one overall budget.
        requestTimeout, deadline: discoveryDeadline
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'GitHub external discovery failed';
      // A refresh keeps its previously verified references when authentication stops the new search.
      if (existingInventory?.discovery.github && /authentication failed/.test(message)) {
        externalWarnings.push(`GitHub external discovery failed; retaining the existing inventory: ${message}`);
        externalDiscovery = { references: new Map(), coverage: 'partial', warnings: [], scopes: githubScopes,
          stats: {searchRequests: 0, fileRequests: 0, requests: 0, repositories: 0, files: 0, skippedFiles: 0, changedFiles: 0, references: 0} };
      } else throw error;
    }
    externalWarnings.push(...externalDiscovery.warnings);
    const verifiedAt = new Date().toISOString();
    const byUrl = new Map<string, (typeof citations)[number][]>();
    for (const citation of citations) {
      const list = byUrl.get(citation.url.href) ?? [];
      list.push(citation);
      byUrl.set(citation.url.href, list);
    }
    for (const [href, sources] of externalDiscovery.references) {
      const url = new URL(href);
      // Credential-like query strings are never sent to either origin or written to the inventory.
      if (isSensitiveTarget(url)) { sensitiveTargets.add(relativeTarget(url)); continue; }
      if (!pathInCrawlScope(url.pathname, includePaths, includeMatchers, excludeMatchers, crawlSeedPaths).eligible) {
        filteredExternal++;
        continue;
      }
      // Robots-disallowed external targets are never saved or fetched; unreadable robots fails closed.
      const robots = externalRobots(url);
      if (robots !== 'allowed') {
        // An expired deadline is not a robots denial; it must fail closed and mark coverage partial.
        if (robots === 'deadline') robotsDeadlineExhausted++;
        else if (robots === 'unavailable') robotsUnknown++;
        else robotsFiltered++;
        continue;
      }
      const list = byUrl.get(href);
      if (list) {
        for (const citation of list) {
          const known = new Set((citation.sources ?? []).map(source => source.permalink));
          citation.sources = [...(citation.sources ?? []), ...sources.filter(source => !known.has(source.permalink))];
        }
      } else {
        const citation = { url, count: 1, engines: new Set(['github']), sources: [...sources] };
        citations.push(citation);
        byUrl.set(href, [citation]);
      }
      const references = externalReferences.get(relativeTarget(url)) ?? [];
      for (const source of sources) references.push({ provider: 'github', repository: source.repo, commit: source.commit,
        path: source.path, ...(source.line ? { line: source.line } : {}), permalink: source.permalink,
        verifiedAt: source.verifiedAt ?? verifiedAt });
      externalReferences.set(relativeTarget(url), references);
    }
  }
  if (filteredExternal) externalWarnings.push(`${filteredExternal} external target(s) outside the configured include/exclude paths were ignored`);
  if (robotsFiltered) externalWarnings.push(`${robotsFiltered} external target(s) disallowed by robots.txt were ignored`);
  if (robotsUnknown) externalWarnings.push(`${robotsUnknown} external target(s) were skipped because robots.txt could not be read`);
  if (sensitiveTargets.size) externalWarnings.push(`${sensitiveTargets.size} target(s) with sensitive query parameters were excluded from the inventory`);
  // A refresh must still compare retained inventory targets that current discovery no longer finds.
  if (preview && existingInventory) {
    const known = new Set(citations.map(citation => citation.url.href));
    let retained = 0;
    for (const target of existingInventory.targets) {
      const url = new URL(target.url, production);
      if (known.has(url.href) || isSensitiveTarget(url)) continue;
      if (retainedTargetAllowed(url) === 'denied') continue;
      citations.push({ url, count: 1, engines: new Set(['inventory']), sources: target.references.map(referenceSource) });
      if (target.references.length) externalReferences.set(relativeTarget(url), target.references);
      known.add(url.href);
      retained++;
    }
    if (retained) externalWarnings.push(`${retained} retained inventory target(s) were compared during this refresh`);
  }
  const rows: { path: string; count: number; engines: string[]; sources?: Source[]; verdict: ReturnType<typeof verdict>;
    production: string; preview: string }[] = [];
  let inspectedComparisonGroups = 0;
  if (preview) {
  const previewSite = preview;
  if (autoDiscovery) {
    // External anchors outside the configured discovery mode have no baseline yet; inspect them directly
    // with the same top-anchor and path/robots policy that guards preview inspection.
    const discovery = autoDiscovery;
    const robotsPolicy = discovery.robots.state === 'available' && discovery.robots.text !== undefined ?
      parseRobots(discovery.robots.text, undefined, discoveryDeadline) : undefined;
    const robotsBlocked = new Set(discovery.robotsBlockedUrls);
    // A missing robots file permits requests; an empty one allows everything; an unreadable or oversized one fails closed.
    const robotsAllow = (target: URL) => discovery.robots.state === 'missing' ? true :
      Boolean(robotsPolicy) && robotsAllows(target, robotsPolicy!, discoveryDeadline) === true;
    let baselineBudgetWarning = false;
    let baselineDeadlineWarning = false;
    const baselinePolicy = { ...policy, verifyTopAnchor: true, deadline: discoveryDeadline, beforeRequest: async (target: URL) => {
      if (Date.now() >= discoveryDeadline) {
        if (!baselineDeadlineWarning) {
          baselineDeadlineWarning = true;
          discovery.coverage = 'partial';
          if (discovery.warnings.length < 50) discovery.warnings.push('external baseline discovery deadline reached');
        }
        return false;
      }
      // Redirect hops may pass through in-scope ancestor corridors, matching sitemap and crawl discovery.
      if (!pathInCrawlScope(target.pathname, includePaths, includeMatchers, excludeMatchers, crawlSeedPaths).traversable) return false;
      if (robotsBlocked.has(target.href)) return false;
      if (!robotsAllow(target)) return false;
      if (discoveryBudget.remaining-- <= 0) {
        if (!baselineBudgetWarning) {
          baselineBudgetWarning = true;
          discovery.coverage = 'partial';
          if (discovery.warnings.length < 50) discovery.warnings.push('external baseline request limit reached');
        }
        return false;
      }
      return true;
    } };
    // External references on one document share a single production fetch, even with different fragments.
    const baselineGroups = new Map<string, URL[]>();
    for (const citation of citations) {
      // Auto-discovered targets without a baseline were intentionally withheld (robots, budget); never fetch them here.
      if (!(externalReferences.has(relativeTarget(citation.url)) || citation.engines.has('inventory')) ||
          discovery.baseline.has(citation.url.href)) continue;
      const key = citation.url.href.split('#', 1)[0];
      const urls = baselineGroups.get(key);
      if (urls) urls.push(citation.url); else baselineGroups.set(key, [citation.url]);
    }
    const pendingBaselines = baselineGroups.values();
    async function baselineWorker() {
      for (const urls of pendingBaselines) {
        const signal = AbortSignal.timeout(Math.max(1, Math.min(requestTimeout, discoveryDeadline - Date.now())));
        const findings = await inspectDocument(urls, production, {...baselinePolicy, signal});
        for (const [position, url] of urls.entries()) discovery.baseline.set(url.href, findings[position]);
      }
    }
    await Promise.all(Array.from({length: Math.min(concurrency, baselineGroups.size)}, baselineWorker));
  }
  const documents = new Map<string, number[]>();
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
      const baselineFinding = (index: number) => autoDiscovery?.baseline.get(citations[index].url.href);
      // A policy-blocked or missing baseline was never compared, so it must not report comparison-complete.
      const missingProductionBaselines = Boolean(autoDiscovery &&
        indexes.every(i => !baselineFinding(i) || baselineFinding(i)?.detail === BLOCKED_DETAIL));
      let previewFindings: Promise<Finding[]>;
      if (missingProductionBaselines) {
        previewFindings = Promise.resolve(indexes.map(() => ({
          state: 'unknown' as const,
          detail: 'preview inspection skipped because production discovery baseline is missing'
        })));
      } else {
        inspectedComparisonGroups++;
        previewFindings = inspectDocument(urls, previewSite, previewPolicy);
      }
      const [live, next] = await Promise.all([
        autoDiscovery ? Promise.resolve(indexes.map(i => baselineFinding(i) ??
          { state: 'unknown' as const, detail: 'missing production discovery baseline' })) : inspectDocument(urls, production, comparisonPolicy),
        previewFindings
      ]);
      for (const [position, index] of indexes.entries()) {
        const {url, count, engines} = citations[index];
        const path = url.pathname + (url.search ? '?[redacted]' : '') + url.hash;
        const detail = (text: string) => isSensitiveTarget(url) && url.search ? text.replaceAll(url.search, '?[redacted]') : text;
        rows[index] = {path, count, engines: [...engines].sort(), sources: citations[index].sources, verdict: verdict(live[position], next[position]),
          production: detail(live[position].detail), preview: bypass ? detail(next[position].detail).replaceAll(bypass, '[redacted]') : detail(next[position].detail)};
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(concurrency, documents.size)}, worker));
  }
  const rank = {regression:0, inconclusive:1, 'pre-existing':2, fixed:3, pass:4};
  rows.sort((a,b)=>rank[a.verdict]-rank[b.verdict] || b.count-a.count);
  const regressions = rows.filter(row => row.verdict === 'regression').length;
  const unknown = rows.filter(row => row.verdict === 'inconclusive').length;
  // A comparison-only run may legitimately find no references; only inventory generation refuses to write nothing.
  if (values.output && externalDiscovery && externalDiscovery.stats.references === 0 &&
      !existingInventory?.discovery.github && !loadedDiscovery?.github)
    throw new Error('GitHub external discovery verified no references; refusing to generate an empty inventory');
  let truncatedReferences = 0;
  let inventoryTruncated = false;
  if (values.output) {
    const references = new Map<string, JsonReference[]>();
    const now = new Date().toISOString();
    for (const citation of citations) {
      if (isSensitiveTarget(citation.url)) continue;
      const items = (citation.sources ?? []).filter(source => source.repo && source.commit).map(source => ({
        provider: 'github' as const, repository: source.repo, commit: source.commit, path: source.path,
        ...(source.line ? { line: source.line } : {}), permalink: source.permalink, verifiedAt: source.verifiedAt ?? now
      }));
      // References from saved or retained targets follow the current path and robots policy.
      if (!items.length || retainedTargetAllowed(citation.url) === 'denied') continue;
      // Distinct URLs can share a relativeTarget (for example /guide and /guide#); merge their sources.
      const key = relativeTarget(citation.url);
      const merged = references.get(key) ?? [];
      const known = new Set(merged.map(item => item.permalink));
      for (const item of items) if (!known.has(item.permalink)) merged.push(item);
      // The inventory schema bounds references per target; keep the deterministic first 100.
      if (merged.length > 100) truncatedReferences++;
      references.set(key, merged.slice(0, 100));
    }
    if (truncatedReferences)
      externalWarnings.push(`${truncatedReferences} target(s) had more than 100 references; only the first 100 were stored`);
    // Re-exporting a saved inventory must not upgrade coverage or drop its saved discovery metadata.
    let retainedFiltered = 0;
    const mergeBase = existingInventory ? {
      ...existingInventory,
      targets: existingInventory.targets.filter(target => {
        if (!target.references.length && !target.discoverySources.includes('github')) return true;
        const url = new URL(target.url, production);
        if (isSensitiveTarget(url) || retainedTargetAllowed(url) === 'denied') { retainedFiltered++; return false; }
        return true;
      })
    } : existingInventory;
    if (retainedFiltered)
      externalWarnings.push(`${retainedFiltered} retained external target(s) disallowed by current path or robots.txt rules were dropped`);
    const mergeSources = new Map([...loadedSources].filter(([url, sources]) =>
      !sources.includes('github') || retainedTargetAllowed(new URL(url, production)) !== 'denied'));
    // Robots evaluation that was inconclusive (unreadable file or exhausted deadline) is recorded before writing.
    if ((robotsDeadlineExhausted || robotsUnknown) && autoDiscovery) {
      autoDiscovery.coverage = 'partial';
      if (externalDiscovery) externalDiscovery.coverage = 'partial';
      const deadlineWarning = 'external target robots evaluation exceeded the discovery deadline';
      const unknownWarning = 'robots.txt could not be read; external targets were not verified';
      if (robotsDeadlineExhausted && autoDiscovery.warnings.length < 50 && !autoDiscovery.warnings.includes(deadlineWarning))
        autoDiscovery.warnings.push(deadlineWarning);
      if (robotsUnknown && autoDiscovery.warnings.length < 50 && !autoDiscovery.warnings.includes(unknownWarning))
        autoDiscovery.warnings.push(unknownWarning);
    }
    const savedProduction = loadedDiscovery?.production;
    const productionUpdate = autoDiscovery ? { method: autoDiscovery.method, coverage: autoDiscovery.coverage } :
      savedProduction ? { method: savedProduction.method,
        coverage: savedProduction.coverage === 'partial' || existingInventory?.discovery.production?.coverage === 'partial' ?
          'partial' as const : savedProduction.coverage } :
      existingInventory?.discovery.production ? existingInventory.discovery.production :
      { method: values.file ? 'file' : 'source', coverage: 'complete' as const };
    const savedGithub = loadedDiscovery?.github;
    const githubUpdate = externalDiscovery ? { coverage: externalDiscovery.coverage,
      verifiedAt: externalDiscovery.stats.references > 0 ? now : existingInventory?.discovery.github?.verifiedAt ?? now,
      scopes: externalDiscovery.scopes } :
      savedGithub ? { ...savedGithub,
        coverage: savedGithub.coverage === 'partial' || existingInventory?.discovery.github?.coverage === 'partial' ?
          'partial' as const : savedGithub.coverage } : undefined;
    const { inventory, stats } = mergeInventory(mergeBase, production, {
      production: productionUpdate,
      ...(githubUpdate ? { github: githubUpdate } : {}),
      references, productionTargets,
      ...(mergeSources.size ? { sources: mergeSources } : {})
    });
    if (stats.truncatedReferences)
      externalWarnings.push(`${stats.truncatedReferences} target(s) exceeded 100 stored references after merging`);
    if (truncatedReferences || stats.truncatedReferences) {
      inventoryTruncated = true;
      if (inventory.discovery.github) inventory.discovery.github.coverage = 'partial';
      if (inventory.discovery.production) inventory.discovery.production.coverage = 'partial';
      if (externalDiscovery) externalDiscovery.coverage = 'partial';
      else if (autoDiscovery) autoDiscovery.coverage = 'partial';
    }
    await writeInventoryJson(values.output, inventory, production);
    console.error(`Citation inventory: ${values.output} (${stats.newTargets} new targets, ${stats.existingTargets} retained targets, ${stats.verifiedReferences} verified references, ${stats.retainedReferences} retained references)`);
  }
  // Robots evaluations outside inventory merging (for example preview refresh retention) also invalidate coverage.
  if ((robotsDeadlineExhausted || robotsUnknown) && autoDiscovery) {
    autoDiscovery.coverage = 'partial';
    if (externalDiscovery) externalDiscovery.coverage = 'partial';
    const deadlineWarning = 'external target robots evaluation exceeded the discovery deadline';
    const unknownWarning = 'robots.txt could not be read; external targets were not verified';
    if (robotsDeadlineExhausted && autoDiscovery.warnings.length < 50 && !autoDiscovery.warnings.includes(deadlineWarning))
      autoDiscovery.warnings.push(deadlineWarning);
    if (robotsUnknown && autoDiscovery.warnings.length < 50 && !autoDiscovery.warnings.includes(unknownWarning))
      autoDiscovery.warnings.push(unknownWarning);
  }
  const externalSummary = externalDiscovery ? `; external github: ${externalDiscovery.stats.references} verified references in ${externalDiscovery.stats.files} files across ${externalDiscovery.stats.repositories} repositories (${externalDiscovery.coverage} coverage)` : '';
  // Coverage from the input file or the retained output inventory stays relevant unless fresh discovery supersedes it.
  const savedComplete = (autoDiscovery || !existingInventory?.discovery.production ||
      existingInventory.discovery.production.coverage === 'complete') &&
    (externalDiscovery || !existingInventory?.discovery.github ||
      existingInventory.discovery.github.coverage === 'complete') && !inventoryTruncated;
  const loadedComplete = (!loadedDiscovery?.production || loadedDiscovery.production.coverage === 'complete') &&
    (!loadedDiscovery?.github || loadedDiscovery.github.coverage === 'complete') && savedComplete;
  const summary = (preview ? rows.length + ' checked, ' + regressions + ' new regression' + (regressions === 1 ? '' : 's') + ', ' + unknown + ' inconclusive' +
    (autoDiscovery ? `; ${autoDiscovery.method} discovery: ${autoDiscovery.pages} pages, ${autoDiscovery.anchors} anchors (${autoDiscovery.coverage})` : '') :
    citations.filter(citation => !isSensitiveTarget(citation.url)).length + ' targets inventoried' +
    (autoDiscovery ? `; ${autoDiscovery.method} discovery (${autoDiscovery.coverage})` : '')) + externalSummary +
    (loadedComplete ? '' : '; saved inventory coverage partial');
  const lines = rows.map(row => ('[' + row.verdict + ']' + '  ' + row.path + '  | live: ' + row.production +
    '  | preview: ' + row.preview + '  | citations: ' + row.count + ' ' + row.engines.join(', ') +
    (row.sources?.length ? ' | references: ' + row.sources.length + ' | published in: ' + row.sources[0].permalink : '')).trimEnd().replace(/[\u0000-\u001f\u007f]/g, ' '));
  const discoveryLines = autoDiscovery ? `\nDiscovery: ${autoDiscovery.method}, sitemap ${autoDiscovery.sitemapStatus}, ${autoDiscovery.sitemapDocuments} sitemap documents, ${autoDiscovery.pages} pages discovered, ${autoDiscovery.inspected} pages inspected, ${autoDiscovery.anchors} anchors, ${autoDiscovery.coverage} coverage within configured scope (not exhaustive)` +
    (autoDiscovery.robotsBlocked ? `, ${autoDiscovery.robotsBlocked} robots-blocked destinations` : '') +
    (autoDiscovery.fallbackReason ? `, fallback: ${autoDiscovery.fallbackReason}` : '') +
    (autoDiscovery.warnings.length ? '\nWarnings: ' + autoDiscovery.warnings.join('; ') : '') : '';
  const externalLines = externalDiscovery ? `\nExternal: github ${externalDiscovery.scopes.join(' ')}, ${externalDiscovery.stats.searchRequests} search requests, ${externalDiscovery.stats.fileRequests} file requests, ${externalDiscovery.stats.requests} API requests, ${externalDiscovery.stats.skippedFiles} skipped files, ${externalDiscovery.stats.changedFiles} files changed since indexing, ${externalDiscovery.coverage} coverage` +
    (externalWarnings.length ? '\nExternal warnings: ' + externalWarnings.join('; ') : '') : '';
  const report = 'Citation CI: ' + summary + discoveryLines + externalLines + '\n' + lines.join('\n');
  const externalReport = externalDiscovery ? { scopes: externalDiscovery.scopes, coverage: externalDiscovery.coverage,
    stats: externalDiscovery.stats, warnings: externalWarnings } : undefined;
  const discoveryReport = autoDiscovery ? { method: autoDiscovery.method, sitemapDocuments: autoDiscovery.sitemapDocuments,
    pages: autoDiscovery.pages, inspected: autoDiscovery.inspected, anchors: autoDiscovery.anchors,
    coverage: autoDiscovery.coverage, coverageScope: 'configured', sitemapStatus: autoDiscovery.sitemapStatus,
    robotsBlocked: autoDiscovery.robotsBlocked,
    ...(autoDiscovery.fallbackReason ? { fallbackReason: autoDiscovery.fallbackReason } : {}), warnings: autoDiscovery.warnings } : undefined;
  if (autoDiscovery?.warnings.length) console.error('Discovery warnings: ' + autoDiscovery.warnings.join('; '));
  if (externalWarnings.length) console.error('External discovery warnings: ' + externalWarnings.join('; '));
  console.log(values.json ? JSON.stringify({ summary, discovery: discoveryReport, external: externalReport, rows }, null, 2) : report);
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
    const externalWarningText = externalWarnings.join('; ');
    const externalWarningSummary = externalWarningText.length > 500 ? externalWarningText.slice(0, 500) + '… [truncated; full diagnostics in workflow log]' : externalWarningText;
    const summaryExternalLines = externalDiscovery ? `\nExternal: github ${externalDiscovery.scopes.join(' ')}, ${externalDiscovery.stats.references} verified references in ${externalDiscovery.stats.files} files across ${externalDiscovery.stats.repositories} repositories, ${externalDiscovery.stats.requests} API requests, ${externalDiscovery.coverage} coverage` +
      (externalWarningText ? `\nWarnings (${externalWarnings.length}):\n<pre><code>${escape(externalWarningSummary)}</code></pre>` : '') : '';
    let report = '## Citation CI\n\n' + summary + summaryDiscoveryLines.replaceAll('\n', '\n\n') + summaryExternalLines.replaceAll('\n', '\n\n') + '\n\n';
    if (report.length > summaryLimit - (findings.length ? 16384 : notice.length))
      report = '## Citation CI\n\n' + short(summary, 512) + '\n\n';
    let shown = 0;
    for (const r of findings.slice(0, 100)) {
      const sources = r.sources ?? [];
      const sourceLabel = (source: Source) => short(`${source.repo}/${source.path}${source.line ? ':' + source.line : ''}`, 256);
      const sourceLink = sources.length ? '<br>Published in: ' + sources.slice(0, 3).map(source => source.permalink.length <= 512 ?
        `<a href="${escape(source.permalink).replaceAll('"','&quot;')}">${sourceLabel(source)}</a>` : sourceLabel(source)).join(', ') +
        (sources.length > 3 ? ` and ${sources.length - 3} more` : '') : '';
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
  const discoveryComplete = (!autoDiscovery || autoDiscovery.coverage === 'complete') &&
    (!externalDiscovery || externalDiscovery.coverage === 'complete') && loadedComplete && !inventoryTruncated;
  const comparisonComplete = !preview || inspectedComparisonGroups > 0;
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,
    `comparison-complete=${comparisonComplete}\ndiscovery-complete=${discoveryComplete}\n`);
  if (process.env.GITHUB_ACTIONS && (regressions || unknown)) {
    const escapeCommand = (s: string) => s.replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A');
    console.error('::warning title=Published link check::'+summary+' — see the job summary for details.');
    for (const row of rows.filter(r=>r.verdict==='regression').slice(0,3)) {
      console.error('::warning title=Published link regression::'+escapeCommand(`${row.path}: ${row.preview}` +
        (row.sources?.length ? ` — published in ${row.sources[0].permalink}` : '')));
    }
  }
  return regressions ? 1 : preview && (unknown || !discoveryComplete) ? 2 : 0;
}
try { process.exitCode = await main(); }
catch (error) {
  console.error('Citation CI: ' + (error instanceof Error ? error.message : 'check failed'));
  process.exitCode = 2;
}
