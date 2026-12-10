import type { Citation, Finding } from './check.ts';
import type { SitemapResult, SitemapOptions } from './sitemap.ts';
import { compilePathMatchers, pathInCrawlScope, validatePathFilterCount } from './path-filter.ts';
import { parseRobots, robotsAllows, type RobotsPolicy } from './robots.ts';

const MAX_URL_LENGTH = 8192;
const MAX_RESPONSE_BYTES = 500 * 1024;
const MAX_CRAWL_QUEUE = 10000;
const MAX_DISCOVERED_LINKS = 100000;
const MAX_RETAINED_URL_LENGTH = 8 * 1024 * 1024;
const MAX_QUERY_VARIANTS_PER_PATH = 4;
const MAX_WARNINGS = 50;
const MAX_WARNING_LENGTH = 512;
const MAX_REDIRECTS = 5;

type RobotsSource = SitemapResult['robots'];
type CrawlOptions = Pick<SitemapOptions, 'maxPages' | 'maxTotalAnchors' | 'maxDepth' | 'concurrency' |
  'requestTimeout' | 'includePaths' | 'excludePaths' | 'deadline' | 'requestBudget'> & {
    anchors: 'none' | 'headings' | 'all';
    maxAnchorsPerPage: number;
    errorPageMarker?: string;
  };
type Inspector = (url: URL, anchorSink: Set<string>, signal: AbortSignal, onAnchorLimit: () => void,
  anchorFindings: Map<string, Finding>, onAnchorFailure: () => void, onInvalidAnchor: () => void,
  onLinkLimit: () => void, discoveredLinks: Set<string>, beforeRequest: (url: URL) => Promise<boolean>,
  onDocumentResponse: (url: URL, contentType: string, status: number) => void) => Promise<Finding>;

async function boundedBody(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('robots.txt exceeds the 500 KiB crawler policy limit');
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    await reader.cancel();
  }
}

async function readRobots(origin: URL, options: CrawlOptions): Promise<{ source: RobotsSource; policy: RobotsPolicy; warning?: string }> {
  const deadline = options.deadline ?? Date.now() + 300000;
  let current = new URL('/robots.txt', origin);
  const budget = options.requestBudget ?? { remaining: options.maxPages + 1000 };
  try {
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      if (Date.now() >= deadline) throw new Error('discovery deadline exceeded');
      if (current.origin !== origin.origin || current.username || current.password || current.href.length > MAX_URL_LENGTH)
        throw new Error('robots.txt redirect rejected');
      if (budget.remaining-- <= 0) throw new Error('discovery request limit reached');
      const response = await fetch(current, { redirect: 'manual', headers: { 'user-agent': 'Citation-CI/1.0' },
        signal: AbortSignal.timeout(Math.min(options.requestTimeout, deadline - Date.now())) });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) throw new Error('robots.txt redirect without a destination');
        current = new URL(location, current);
        current.hash = '';
        continue;
      }
      if ([204, 404, 410].includes(response.status)) {
        await response.body?.cancel();
        return { source: { state: 'missing' }, policy: { rules: [], malformed: 0 } };
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error('robots.txt returned HTTP ' + response.status);
      }
      const text = await boundedBody(response);
      const policy = parseRobots(text, 'citation-ci', deadline);
      return { source: { state: 'available', text, url: current.href }, policy };
    }
    throw new Error('robots.txt redirect limit reached');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'request failed';
    return { source: { state: 'inaccessible' }, policy: { rules: [], malformed: 0 },
      warning: `robots.txt could not be read; crawling is disallowed: ${message}` };
  }
}

function policyFromSource(source: RobotsSource, deadline: number) {
  if (source.state === 'missing') return { rules: [], malformed: 0 };
  if (source.state === 'inaccessible' || source.text === undefined) return undefined;
  return parseRobots(source.text, 'citation-ci', deadline);
}

function sameOriginUrl(url: URL, origin: URL) {
  return url.origin === origin.origin && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
    url.href.length <= MAX_URL_LENGTH;
}

function warnFactory(initial: string[]) {
  const warnings = initial.slice(0, MAX_WARNINGS);
  let omitted = Math.max(0, initial.length - warnings.length);
  return {
    warn(message: string) {
      if (warnings.length >= MAX_WARNINGS) { omitted++; return; }
      const bounded = message.length > MAX_WARNING_LENGTH ? message.slice(0, MAX_WARNING_LENGTH - 1) + '…' : message;
      warnings.push(bounded.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
        character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`));
    },
    get() { return omitted ? [...warnings, `${omitted} additional warning(s) omitted`] : warnings; }
  };
}

export async function discoverCrawl(origin: URL, options: CrawlOptions, inspect: Inspector,
  prior?: SitemapResult): Promise<SitemapResult & { method: 'crawl' | 'combined'; fallbackReason?: string; robotsBlocked: number }> {
  const deadline = options.deadline ?? Date.now() + 300000;
  const requestBudget = options.requestBudget ?? { remaining: options.maxPages + 2000 };
  validatePathFilterCount(options.includePaths, options.excludePaths);
  const includeMatchers = compilePathMatchers(options.includePaths, 'include');
  const excludeMatchers = compilePathMatchers(options.excludePaths, 'exclude');
  const seedPaths = new Set(['/']);
  const warnings = warnFactory(prior?.warnings ?? []);
  let coverage: SitemapResult['coverage'] = prior?.sitemapStatus === 'incomplete' ? 'partial' : 'complete';
  const blocked = new Set(prior?.robotsBlockedUrls ?? []);
  let robotsBlocked = blocked.size;
  const block = (url: URL) => {
    if (blocked.has(url.href)) return;
    blocked.add(url.href);
    robotsBlocked++;
    coverage = 'partial';
  };

  let robotsSource = prior?.robots ?? { state: 'inaccessible' as const };
  let robotsPolicy = policyFromSource(robotsSource, deadline);
  if (!prior || robotsPolicy === undefined) {
    const loaded = await readRobots(origin, { ...options, requestBudget });
    robotsSource = loaded.source;
    robotsPolicy = loaded.policy;
    if (loaded.warning) { warnings.warn(loaded.warning); coverage = 'partial'; }
  }
  if (robotsSource.state === 'inaccessible') {
    robotsPolicy = undefined;
    if (prior) {
      warnings.warn('robots.txt is inaccessible; discovered crawl destinations were not requested');
      coverage = 'partial';
    }
  } else if (robotsPolicy?.deadlineExceeded) {
    warnings.warn('discovery deadline reached while parsing robots.txt');
    coverage = 'partial';
  } else if (robotsPolicy?.denyAll) {
    warnings.warn('robots.txt exceeds parser resource limits; crawling is disallowed');
    coverage = 'partial';
  } else if (robotsSource.state === 'available' && robotsPolicy?.malformed) {
    warnings.warn('robots.txt contains malformed rules; invalid rules were ignored');
    coverage = 'partial';
  }
  const robotsDecisions = new Map<string, boolean>();
  const robotAllowed = (url: URL) => {
    if (!robotsPolicy) return undefined;
    const cached = robotsDecisions.get(url.pathname);
    if (cached !== undefined) return cached;
    const allowed = robotsAllows(url, robotsPolicy, deadline);
    if (allowed === undefined) {
      coverage = 'partial';
      warnings.warn('discovery deadline reached while checking robots.txt rules');
      return undefined;
    }
    robotsDecisions.set(url.pathname, allowed);
    return allowed;
  };

  const citations = new Map<string, Citation>();
  for (const citation of prior?.citations ?? []) citations.set(citation.url.href, citation);
  const baseline = new Map(prior?.baseline ?? []);
  const links = new Map(prior?.links ?? []);
  const pages = new Map<string, URL>();
  for (const citation of citations.values()) if (!citation.url.hash) pages.set(citation.url.href, citation.url);
  let totalUrlLength = [...pages.keys()].reduce((sum, href) => sum + href.length, 0);
  let totalLinks = [...links.values()].reduce((sum, values) => sum + values.length, 0);
  let totalLinkLength = [...links.values()].flat().reduce((sum, href) => sum + href.length, 0);
  let anchors = prior?.anchors ?? 0;
  let remainingAnchors = Math.max(0, options.maxTotalAnchors - anchors);
  let totalAnchorUrlLength = [...citations.values()].filter(citation => citation.url.hash)
    .reduce((sum, citation) => sum + citation.url.href.length, 0);
  let inspected = prior?.inspected ?? 0;
  let remainingInspections = Math.max(0, options.maxPages - inspected);
  let pageLimitReported = false;
  let depthLimitReported = false;
  let queueLimitReported = false;
  let linkLimitReported = false;
  let anchorLimitReported = false;
  let urlLimitReported = false;
  let totalAnchorLimitReported = false;
  let anchorFailureReported = false;
  let seedFailureReported = false;

  const queryVariants = new Map<string, Set<string>>();
  for (const href of pages.keys()) {
    const url = new URL(href);
    const variants = queryVariants.get(url.pathname) ?? new Set<string>();
    variants.add(url.search);
    queryVariants.set(url.pathname, variants);
  }
  const queue: { url: URL; depth: number }[] = [];
  const scheduled = new Set<string>();
  const enqueue = (url: URL, depth: number) => {
    url.hash = '';
    if (!sameOriginUrl(url, origin) || scheduled.has(url.href)) return;
    const scope = pathInCrawlScope(url.pathname, options.includePaths, includeMatchers, excludeMatchers, seedPaths);
    if (!scope.traversable) return;
    const allowed = robotAllowed(url);
    if (allowed === false) {
      if (!robotsPolicy?.denyAll) block(url);
      return;
    }
    if (Date.now() >= deadline) { coverage = 'partial'; return; }
    if (!robotsPolicy || robotsPolicy.denyAll) return;
    if (depth > options.maxDepth) {
      if (!depthLimitReported) { warnings.warn('crawl depth limit reached'); depthLimitReported = true; }
      coverage = 'partial';
      return;
    }
    const variants = queryVariants.get(url.pathname) ?? new Set<string>();
    if (!variants.has(url.search) && variants.size >= MAX_QUERY_VARIANTS_PER_PATH) {
      coverage = 'partial';
      warnings.warn(`query variant limit reached for ${url.pathname}`);
      return;
    }
    if (!variants.has(url.search)) {
      variants.add(url.search);
      queryVariants.set(url.pathname, variants);
    }
    if (!pages.has(url.href) && scope.eligible && pages.size >= options.maxPages) {
      if (!pageLimitReported) { warnings.warn('page limit reached during HTML crawling'); pageLimitReported = true; }
      coverage = 'partial';
      return;
    }
    if (queue.length >= MAX_CRAWL_QUEUE) {
      if (!queueLimitReported) { warnings.warn('crawl queue limit reached'); queueLimitReported = true; }
      coverage = 'partial';
      return;
    }
    if (totalUrlLength + url.href.length > MAX_RETAINED_URL_LENGTH) {
      if (!urlLimitReported) { warnings.warn('discovered page URL inventory limit reached'); urlLimitReported = true; }
      coverage = 'partial';
      return;
    }
    if (!pages.has(url.href)) totalUrlLength += url.href.length;
    scheduled.add(url.href);
    queue.push({ url, depth });
  };

  enqueue(new URL('/', origin), 0);
  const knownAnchorTargets = new Set(citations.keys());
  while (queue.length && Date.now() < deadline) {
    const batch = queue.splice(0, options.concurrency);
    const results = await Promise.all(batch.map(async item => {
      const scope = pathInCrawlScope(item.url.pathname, options.includePaths, includeMatchers, excludeMatchers, seedPaths);
      const knownLinks = links.get(item.url.href);
      if (knownLinks) return { ...item, scope, known: true, found: new Set<string>(), anchorFindings: new Map<string, Finding>(),
        result: baseline.get(item.url.href), outlinks: knownLinks, anchorLimit: false, anchorFailure: false,
        invalidAnchor: false, linkLimit: false, documentResponse: undefined, documentUrl: undefined };
      if (!remainingInspections) return { ...item, scope, known: false, found: new Set<string>(), anchorFindings: new Map<string, Finding>(),
        result: undefined, outlinks: [], anchorLimit: false, anchorFailure: false, invalidAnchor: false,
        linkLimit: false, documentResponse: undefined, documentUrl: undefined };
      remainingInspections--;
      inspected++;
      const found = new Set<string>();
      const anchorFindings = new Map<string, Finding>();
      const outlinks = new Set<string>();
      let anchorLimit = false;
      let anchorFailure = false;
      let invalidAnchor = false;
      let linkLimit = false;
      let documentResponse: { isHtml: boolean; status: number } | undefined;
      let documentUrl: string | undefined;
      const beforeRequest = async (target: URL) => {
        if (!sameOriginUrl(target, origin)) return false;
        if (!pathInCrawlScope(target.pathname, options.includePaths, includeMatchers, excludeMatchers, seedPaths).traversable)
          return false;
        const allowed = robotAllowed(target);
        if (!robotsPolicy || allowed !== true) {
          if (allowed === false && !robotsPolicy?.denyAll) block(target);
          return false;
        }
        const variants = queryVariants.get(target.pathname) ?? new Set<string>();
        if (!variants.has(target.search) && variants.size >= MAX_QUERY_VARIANTS_PER_PATH) {
          coverage = 'partial';
          warnings.warn(`query variant limit reached for ${target.pathname}`);
          return false;
        }
        variants.add(target.search);
        queryVariants.set(target.pathname, variants);
        if (requestBudget.remaining-- <= 0) {
          coverage = 'partial';
          warnings.warn('aggregate discovery request limit reached');
          return false;
        }
        return true;
      };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ...item, scope, known: false, found, anchorFindings, result: undefined, outlinks: [],
        anchorLimit, anchorFailure, invalidAnchor, linkLimit, documentResponse: undefined, documentUrl: undefined };
      const result = await inspect(item.url, found, AbortSignal.timeout(Math.min(options.requestTimeout, remaining)),
        () => { anchorLimit = true; }, anchorFindings, () => { anchorFailure = true; }, () => { invalidAnchor = true; },
        () => { linkLimit = true; }, outlinks, beforeRequest, (finalDocumentUrl, contentType, status) => {
          documentUrl = finalDocumentUrl.href;
          documentResponse = { isHtml: /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType), status };
        });
      return { ...item, scope, known: false, found, anchorFindings, result, outlinks: [...outlinks],
        anchorLimit, anchorFailure, invalidAnchor, linkLimit, documentResponse, documentUrl };
    }));

    if (Date.now() >= deadline) {
      coverage = 'partial';
      warnings.warn('discovery deadline reached while crawling production pages');
    }
    for (const item of results) {
      if (item.linkLimit) {
        coverage = 'partial';
        if (!linkLimitReported) { warnings.warn('per-document discovered HTML link inventory limit reached'); linkLimitReported = true; }
      }
      let traversalLinks = item.outlinks;
      if (item.known && item.result && item.scope.eligible && !citations.has(item.url.href)) {
        // A page reached only through a redirect is still a comparison target once it is linked.
        if (!pages.has(item.url.href)) pages.set(item.url.href, item.url);
        baseline.set(item.url.href, item.result);
        citations.set(item.url.href, { url: item.url, count: 1, engines: new Set() });
      }
      if (!item.known) {
        if (!item.result) {
          coverage = 'partial';
          if (!remainingInspections) {
            if (!pageLimitReported) { warnings.warn('inspected page limit reached during HTML crawling'); pageLimitReported = true; }
          }
          continue;
        }
        const pageResponse = item.documentResponse;
        const comparisonDocument = !pageResponse || pageResponse.isHtml || pageResponse.status !== 200 || item.result.state !== 'ok';
        if (item.scope.eligible && comparisonDocument) {
          if (!pages.has(item.url.href)) pages.set(item.url.href, item.url);
          baseline.set(item.url.href, item.result);
          if (!citations.has(item.url.href))
            citations.set(item.url.href, { url: item.url, count: 1, engines: new Set() });
        }
        if (item.result.state === 'broken' && item.depth === 0 && item.url.pathname === '/') {
          // A broken sole seed leaves nothing to crawl; never report complete discovery for it.
          coverage = 'partial';
          if (!seedFailureReported) {
            warnings.warn(`crawl seed / could not be inspected: ${item.result.detail}`);
            seedFailureReported = true;
          }
        }
        const retained: string[] = [];
        for (const href of item.outlinks) {
          if (totalLinks >= MAX_DISCOVERED_LINKS || totalLinkLength + href.length > MAX_RETAINED_URL_LENGTH) {
            coverage = 'partial';
            if (!linkLimitReported) { warnings.warn('discovered HTML link inventory limit reached'); linkLimitReported = true; }
            break;
          }
          totalLinks++;
          totalLinkLength += href.length;
          retained.push(href);
        }
        links.set(item.url.href, retained);
        traversalLinks = retained;
        // Cache the inspected document under its final redirect URL so a later link to it becomes
        // a comparison target without being fetched again (it stays enqueueable as a known page).
        if (item.documentUrl && item.documentUrl !== item.url.href && comparisonDocument) {
          let finalUrl: URL | undefined;
          try { finalUrl = new URL(item.documentUrl); } catch { /* Invalid final URLs cannot be scheduled. */ }
          if (finalUrl && sameOriginUrl(finalUrl, origin) &&
              pathInCrawlScope(finalUrl.pathname, options.includePaths, includeMatchers, excludeMatchers, seedPaths).traversable) {
            if (!links.has(finalUrl.href)) links.set(finalUrl.href, retained);
            if (!baseline.has(finalUrl.href)) baseline.set(finalUrl.href, item.result);
          }
        }
        if (item.anchorFailure) {
          coverage = 'partial';
          if (!anchorFailureReported) {
            warnings.warn('one or more production pages could not be inspected for automatic anchor discovery');
            anchorFailureReported = true;
          }
        }
        if (item.result.state === 'unknown') coverage = 'partial';
        if (item.anchorLimit) { coverage = 'partial'; warnings.warn('per-page automatic anchor limit reached'); }
        if (item.invalidAnchor) { coverage = 'partial'; warnings.warn('an automatic anchor ID was too long or could not be encoded'); }
        if (item.scope.eligible && comparisonDocument) {
          for (const id of item.found) {
            if (!remainingAnchors) {
              coverage = 'partial';
              if (!totalAnchorLimitReported) { warnings.warn('total automatic anchor limit reached'); totalAnchorLimitReported = true; }
              continue;
            }
            const target = new URL(item.url);
            target.hash = encodeURIComponent(id);
            const key = target.href;
            if (knownAnchorTargets.has(key)) continue;
            if (totalAnchorUrlLength + target.href.length > MAX_RETAINED_URL_LENGTH) {
              coverage = 'partial';
              if (!urlLimitReported) { warnings.warn('total automatic anchor URL size limit reached'); urlLimitReported = true; }
              continue;
            }
            remainingAnchors--;
            anchors++;
            totalAnchorUrlLength += target.href.length;
            knownAnchorTargets.add(key);
            citations.set(key, { url: target, count: 1, engines: new Set() });
            baseline.set(key, item.anchorFindings.get(id) ?? item.result);
          }
        }
      }
      for (const href of traversalLinks) {
        if (Date.now() >= deadline) { coverage = 'partial'; warnings.warn('discovery deadline reached while processing HTML links'); break; }
        let destination: URL;
        try { destination = new URL(href); } catch { continue; }
        if (!sameOriginUrl(destination, origin)) continue;
        destination.hash = '';
        const scope = pathInCrawlScope(destination.pathname, options.includePaths, includeMatchers, excludeMatchers, seedPaths);
        if (!scope.traversable) continue;
        if (scheduled.has(destination.href)) continue;
        const allowed = robotAllowed(destination);
        if (!robotsPolicy || allowed !== true) {
          if (allowed === false && !robotsPolicy?.denyAll) block(destination);
          continue;
        }
        const depth = item.depth + 1;
        if (depth > options.maxDepth) {
          if (!depthLimitReported) { warnings.warn('crawl depth limit reached'); depthLimitReported = true; }
          coverage = 'partial';
          continue;
        }
        if (pages.has(destination.href) && links.has(destination.href)) {
          if (!scheduled.has(destination.href)) {
            scheduled.add(destination.href);
            queue.push({ url: destination, depth });
          }
          continue;
        }
        enqueue(destination, depth);
      }
    }
  }
  if (queue.length) {
    coverage = 'partial';
    warnings.warn(Date.now() >= deadline ? 'discovery deadline reached with queued crawl pages' : 'crawl stopped with queued pages');
  }
  if (robotsBlocked) warnings.warn(`${robotsBlocked} crawl destination(s) were disallowed by robots.txt`);
  const finalCitations = [...citations.values()].sort((a, b) => a.url.href.localeCompare(b.url.href));
  if (!finalCitations.length) throw new Error('HTML crawling found no eligible pages within the configured scope' +
    (warnings.get().length ? ': ' + warnings.get().join('; ') : ''));
  const pageCount = finalCitations.filter(citation => !citation.url.hash).length;
  const method = prior && prior.pages > 0 ? 'combined' : 'crawl';
  return {
    citations: finalCitations, baseline, links, robots: robotsSource,
    robotsBlockedUrls: [...blocked],
    sitemapDocuments: prior?.sitemapDocuments ?? 0, pages: pageCount, inspected, anchors,
    coverage,     sitemapStatus: prior?.sitemapStatus ?? 'not-checked', warnings: warnings.get(),
    method, robotsBlocked,
    ...(prior && prior.sitemapStatus !== 'usable' ? { fallbackReason:
      prior.sitemapStatus === 'unavailable' ? 'no usable sitemap inventory' :
        prior.sitemapStatus === 'empty' ? 'sitemap contained no eligible pages' : 'sitemap inventory was incomplete' } : {})
  };
}
