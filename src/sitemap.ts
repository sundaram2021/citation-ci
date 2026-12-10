import * as http from 'node:http';
import * as https from 'node:https';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { SaxesParser } from 'saxes';
import type { Citation, Finding } from './check.ts';
import { compilePathMatchers, matches, pathInCrawlScope, validatePathFilterCount } from './path-filter.ts';
import { parseRobots, robotsAllows, type RobotsPolicy } from './robots.ts';

export type SitemapOptions = {
  maxPages: number;
  maxTotalAnchors: number;
  maxDocuments: number;
  maxDepth: number;
  concurrency: number;
  requestTimeout: number;
  discoveryTimeout: number;
  includePaths: string[];
  excludePaths: string[];
  deadline?: number;
  requestBudget?: { remaining: number };
  allowEmpty?: boolean;
  collectLinks?: boolean;
};

export type SitemapResult = {
  citations: Citation[];
  baseline: Map<string, Finding>;
  links: Map<string, string[]>;
  robots: { state: 'available' | 'missing' | 'inaccessible'; text?: string; url?: string };
  robotsBlocked: number;
  robotsBlockedUrls: string[];
  sitemapDocuments: number;
  pages: number;
  inspected: number;
  anchors: number;
  coverage: 'complete' | 'partial';
  sitemapStatus: 'usable' | 'incomplete' | 'unavailable' | 'empty' | 'not-checked';
  warnings: string[];
};

type XmlDocument = { kind: 'urlset' | 'sitemapindex'; locations: string[]; truncated: boolean; invalidLocations: number; malformedStructure: boolean; emptyIndex: boolean };

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_XML_BYTES = 16 * 1024 * 1024;
const MAX_XML_DEPTH = 256;
const MAX_LOCATIONS_PER_SITEMAP = 10000;
const MAX_ROBOTS_LINES = 10000;
const MAX_LOCATION_LENGTH = 8192;
const MAX_TOTAL_PAGE_URL_LENGTH = 8 * 1024 * 1024;
const MAX_TOTAL_INDEX_LINK_LENGTH = 8 * 1024 * 1024;
const MAX_TOTAL_ANCHOR_URL_LENGTH = 8 * 1024 * 1024;
const MAX_WARNINGS = 50;
const MAX_WARNING_LENGTH = 512;
const MAX_REDIRECTS = 5;
const MAX_CONTENT_ENCODINGS = 3;
const XML_PARSE_CHUNK_CHARS = 64 * 1024;

function parseXml(xml: string, deadline: number): XmlDocument {
  let root = '';
  let rootNamespace = '';
  const stack: { name: string; namespace: string; text: string; entry: boolean; invalidEntry: boolean; unexpectedRootChild: boolean; location: boolean; locationCount: number; invalidLocation: boolean; hasLocation: boolean }[] = [];
  const locations: string[] = [];
  let truncated = false;
  let invalidLocations = 0;
  let malformedStructure = false;
  let sitemapIndexEntries = 0;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw new Error('Sitemaps containing a DOCTYPE are not accepted'); });
  const appendText = (text: string) => {
    const node = stack.at(-1);
    if (node?.location) node.text += text;
    else if (node && node.namespace === rootNamespace && (node.name === root || node.entry) && text.trim())
      malformedStructure = true;
  };
  parser.on('opentag', tag => {
    if (stack.length >= MAX_XML_DEPTH) throw new Error('sitemap XML nesting depth limit reached');
    const name = tag.local;
    const namespace = tag.uri;
    if (!stack.length) {
      root = name;
      rootNamespace = namespace;
      if (!['', 'http://www.sitemaps.org/schemas/sitemap/0.9'].includes(rootNamespace))
        throw new Error('Unsupported sitemap namespace');
    }
    const parent = stack.at(-1);
    if (parent?.location) parent.invalidLocation = true;
    const expectedEntry = root === 'urlset' ? 'url' : 'sitemap';
    const directEntryCandidate = stack.length === 1 && parent?.name === root && name === expectedEntry;
    const unexpectedRootChild = stack.length === 1 && parent?.name === root && namespace === rootNamespace && name !== expectedEntry;
    const entry = stack.length === 1 && parent?.name === root && name === expectedEntry && namespace === rootNamespace;
    if (entry && root === 'sitemapindex') sitemapIndexEntries++;
    const location = name === 'loc' && parent?.entry === true && namespace === rootNamespace;
    if (name === 'loc' && namespace === rootNamespace && stack.some(node => node.entry) && !location) malformedStructure = true;
    if (location && parent) {
      parent.locationCount++;
      if (parent.locationCount > 1) malformedStructure = true;
    }
    stack.push({ name, namespace, text: '', entry, invalidEntry: directEntryCandidate && !entry, unexpectedRootChild, location, locationCount: 0, invalidLocation: false, hasLocation: false });
  });
  parser.on('text', appendText);
  parser.on('cdata', appendText);
  parser.on('closetag', () => {
    const node = stack.pop();
    if (node?.location) {
      if (node.invalidLocation) {
        invalidLocations++;
        const entry = stack.at(-1);
        if (entry?.entry) entry.hasLocation = true;
        return;
      }
      const value = node.text.trim();
      if (value) {
        const entry = stack.at(-1);
        if (entry?.entry) entry.hasLocation = true;
        if (value.length > MAX_LOCATION_LENGTH || locations.length >= MAX_LOCATIONS_PER_SITEMAP) truncated = true;
        else locations.push(value);
      } else if (stack.at(-1)?.entry) truncated = true;
    }
    if (node?.entry && !node.hasLocation) truncated = true;
    if (node?.invalidEntry || node?.unexpectedRootChild) malformedStructure = true;
  });
  for (let offset = 0; offset < xml.length; offset += XML_PARSE_CHUNK_CHARS) {
    if (Date.now() >= deadline) throw new Error('discovery deadline exceeded');
    parser.write(xml.slice(offset, offset + XML_PARSE_CHUNK_CHARS));
  }
  if (Date.now() >= deadline) throw new Error('discovery deadline exceeded');
  parser.close();
  if (stack.length || !['urlset', 'sitemapindex'].includes(root)) throw new Error('Unsupported or malformed sitemap XML');
  return { kind: root as XmlDocument['kind'], locations, truncated, invalidLocations, malformedStructure,
    emptyIndex: root === 'sitemapindex' && sitemapIndexEntries === 0 };
}

function eligible(url: URL, origin: URL) {
  return url.origin === origin.origin && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}

async function bodyBytes(response: Response, deadline: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('empty sitemap response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      if (Date.now() >= deadline) throw new Error('discovery deadline exceeded');
      const { done, value } = await reader.read();
      if (Date.now() >= deadline) throw new Error('discovery deadline exceeded');
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('sitemap response exceeds 8 MiB');
      chunks.push(value);
    }
  } finally {
    try { await reader.cancel(); } finally { reader.releaseLock(); }
  }
  let bytes = Buffer.concat(chunks);
  const encodings = (response.headers.get('content-encoding') ?? '').split(',')
    .map(encoding => encoding.trim().toLowerCase()).filter(encoding => encoding && encoding !== 'identity');
  if (encodings.length) {
    const normalized: ('gzip' | 'deflate' | 'br')[] = [];
    for (const encoding of encodings) {
      if (encoding === 'gzip' || encoding === 'x-gzip') normalized.push('gzip');
      else if (encoding === 'deflate' || encoding === 'br') normalized.push(encoding);
      else throw new Error('unsupported sitemap content-encoding');
    }
    if (normalized.length > MAX_CONTENT_ENCODINGS) throw new Error('too many sitemap content-encoding layers');
    for (const encoding of normalized.reverse()) bytes = await decodeCompressed(bytes, encoding, deadline);
  }
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = await decodeCompressed(bytes, 'gzip', deadline);
  }
  if (Date.now() >= deadline) throw new Error('discovery deadline exceeded');
  if (bytes.byteLength > MAX_XML_BYTES) throw new Error('sitemap XML exceeds 16 MiB');
  return bytes;
}

async function decodeCompressed(bytes: Buffer, encoding: 'gzip' | 'deflate' | 'br', deadline: number) {
  const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'deflate' ? createInflate() : createBrotliDecompress();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    if (Date.now() >= deadline) throw new Error('discovery deadline exceeded');
    for await (const chunk of Readable.from([bytes]).pipe(decoder)) {
      if (Date.now() >= deadline) throw new Error('discovery deadline exceeded');
      const decoded = Buffer.from(chunk as Uint8Array);
      size += decoded.byteLength;
      if (size > MAX_XML_BYTES) throw new Error('sitemap XML exceeds 16 MiB');
      chunks.push(decoded);
    }
  } catch (error) {
    if (error instanceof Error && ['sitemap XML exceeds 16 MiB', 'discovery deadline exceeded'].includes(error.message)) throw error;
    throw new Error('invalid or oversized compressed sitemap');
  }
  return Buffer.concat(chunks);
}

function rawGet(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
  return new Promise((resolve, reject) => {
    const onResponse = (incoming: http.IncomingMessage) => {
      try {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value === undefined) continue;
          for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
        }
        const status = incoming.statusCode ?? 502;
        if (status < 200) throw new Error('unsupported informational response');
        const hasNoBody = [204,205,304].includes(status);
        const body = hasNoBody ? null : Readable.toWeb(incoming) as unknown as BodyInit;
        if (hasNoBody) incoming.resume();
        resolve(new Response(body, {status, statusText: incoming.statusMessage, headers}));
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    };
    const options = {method: 'GET', headers: {'accept': '*/*', 'accept-encoding': 'gzip, deflate, br',
      'user-agent': 'Citation-CI/1.0'}, signal: init?.signal ?? undefined};
    const request = url.protocol === 'https:' ? https.request(url, options, onResponse) : http.request(url, options, onResponse);
    request.once('error', reject);
    request.end();
  });
}

class AlreadyParsed extends Error {
  readonly url: string;
  constructor(url: string) { super('sitemap already parsed'); this.url = url; }
}

type RequestBudget = { remaining: number };

async function getSameOrigin(url: URL, origin: URL, deadline: number, timeout: number, get: typeof fetch,
  isParsed?: (url: URL) => boolean, budget?: RequestBudget) {
  let current = new URL(url);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (isParsed?.(current)) throw new AlreadyParsed(current.href);
    if (!eligible(current, origin)) throw new Error('cross-origin sitemap URL or redirect rejected: ' + current.origin);
    if (current.href.length > MAX_LOCATION_LENGTH) throw new Error(`sitemap URL exceeds ${MAX_LOCATION_LENGTH} characters`);
    if (budget && budget.remaining-- <= 0) throw new Error('sitemap request limit reached');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('discovery deadline exceeded');
    const response = await get(current, { redirect: 'manual', signal: AbortSignal.timeout(Math.min(timeout, remaining)) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('redirect without a destination');
      current = new URL(location, current);
      current.hash = '';
      continue;
    }
    return { response, url: current };
  }
  throw new Error('sitemap redirect limit exceeded');
}

function sitemapUrl(raw: string, base: URL, origin: URL) {
  if (raw.length > MAX_LOCATION_LENGTH) throw new Error(`sitemap URL exceeds ${MAX_LOCATION_LENGTH} characters`);
  let url: URL;
  try { url = new URL(raw, base); }
  catch { throw new Error('invalid sitemap URL'); }
  if (url.href.length > MAX_LOCATION_LENGTH) throw new Error(`sitemap URL exceeds ${MAX_LOCATION_LENGTH} characters`);
  if (!eligible(url, origin) || url.hash) throw new Error('cross-origin or invalid sitemap URL rejected: ' + url.origin);
  return url;
}

export async function discoverSitemap(origin: URL, options: SitemapOptions,
  inspect: (url: URL, anchorSink: Set<string>, signal: AbortSignal, onAnchorLimit: () => void,
    anchorFindings: Map<string, Finding>, onAnchorFailure: () => void, onInvalidAnchor: () => void,
    onLinkLimit: () => void, discoveredLinks?: Set<string>, beforeRequest?: (url: URL) => Promise<boolean>) => Promise<Finding>,
  get: typeof fetch = rawGet): Promise<SitemapResult> {
  const deadline = options.deadline ?? Date.now() + options.discoveryTimeout;
  validatePathFilterCount(options.includePaths, options.excludePaths);
  const includeMatchers = compilePathMatchers(options.includePaths, 'include');
  const excludeMatchers = compilePathMatchers(options.excludePaths, 'exclude');
  const warnings: string[] = [];
  let omittedWarnings = 0;
  const warn = (message: string) => {
    if (warnings.length >= MAX_WARNINGS) { omittedWarnings++; return; }
    const bounded = message.length > MAX_WARNING_LENGTH ? message.slice(0, MAX_WARNING_LENGTH - 1) + '…' : message;
    warnings.push(bounded.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
      character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`));
  };
  const reportedWarnings = () => omittedWarnings ? [...warnings, `${omittedWarnings} additional warning(s) omitted`] : warnings;
  let coverage: SitemapResult['coverage'] = 'complete';
  let inventoryComplete = true;
  let sitemapFailureOtherThanMissing = false;
  const sitemapQueue: { url: URL; depth: number; parent?: string }[] = [];
  const seenSitemaps = new Set<string>();
  const queuedSitemaps = new Set<string>();
  const parsedSitemaps = new Set<string>();
  const parsedDepth = new Map<string, number>();
  const parsedLinks = new Map<string, URL[]>();
  const sitemapAliases = new Map<string, string>();
  const replayedLinks = new Set<string>();
  let totalIndexLinkLength = 0;
  const pages = new Map<string, URL>();
  let sitemapDocuments = 0;
  let totalPageUrlLength = 0;
  let fallbackFinalUrl: string | undefined;

  const budget: RequestBudget = options.requestBudget ?? { remaining: options.maxDocuments * 2 };
  // Queued entries only cost memory; every one of them can still be requested within the budget.
  const queueCapacity = options.maxDocuments * 2;
  const robotsUrl = new URL('/robots.txt', origin);
  const robots: SitemapResult['robots'] = { state: 'inaccessible' };
  let robotsPolicy: RobotsPolicy | undefined;
  const robotsBlockedUrls = new Set<string>();
  try {
    const { response: robotsResponse, url: finalRobotsUrl } = await getSameOrigin(robotsUrl, origin, deadline, options.requestTimeout, get, undefined, budget);
    if (robotsResponse.status === 200) {
      const bytes = await bodyBytes(robotsResponse, deadline);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const robotsBytes = Buffer.byteLength(text);
      if (robotsBytes <= 500 * 1024) {
        robots.state = 'available';
        robots.text = text;
        robots.url = finalRobotsUrl.href;
        robotsPolicy = parseRobots(text, 'citation-ci', deadline);
        if (robotsPolicy.malformed) { coverage = 'partial'; warn('robots.txt contains malformed rules or exceeded crawler parser limits'); }
      } else {
        coverage = 'partial'; inventoryComplete = false; sitemapFailureOtherThanMissing = true;
        warn('robots.txt exceeds the 500 KiB crawler policy limit');
      }
      const lines = text.split(/\r\n?|\n/, MAX_ROBOTS_LINES + 1);
      if (lines.length > MAX_ROBOTS_LINES) {
        coverage = 'partial'; inventoryComplete = false; sitemapFailureOtherThanMissing = true;
        warn('robots.txt line limit reached');
      }
      for (const line of lines.slice(0, MAX_ROBOTS_LINES)) {
        const declaration = line.split('#', 1)[0];
        const colon = declaration.indexOf(':');
        if (colon < 0 || declaration.slice(0, colon).trim().toLowerCase() !== 'sitemap') continue;
        const directive = declaration.slice(colon + 1).trim();
        if (!directive) continue;
        try {
          const url = sitemapUrl(directive, finalRobotsUrl, origin);
          if (seenSitemaps.has(url.href) || queuedSitemaps.has(url.href) || parsedSitemaps.has(url.href)) continue;
          if (queuedSitemaps.size >= queueCapacity) {
            coverage = 'partial'; inventoryComplete = false; sitemapFailureOtherThanMissing = true;
            warn('sitemap queue limit reached'); break;
          }
          sitemapQueue.push({ url, depth: 0 });
          queuedSitemaps.add(url.href);
        }
        catch (error) {
          coverage = 'partial'; inventoryComplete = false; sitemapFailureOtherThanMissing = true;
          warn(error instanceof Error ? error.message : 'invalid sitemap directive');
        }
      }
    } else if ([204, 404, 410].includes(robotsResponse.status)) {
      robots.state = 'missing';
      robotsPolicy = { rules: [], malformed: 0 };
    } else {
      coverage = 'partial';
      inventoryComplete = false;
      sitemapFailureOtherThanMissing = true;
      warn('robots.txt returned HTTP ' + robotsResponse.status + '; only the fallback sitemap can be checked');
    }
    await robotsResponse.body?.cancel();
  } catch (error) {
    coverage = 'partial';
    inventoryComplete = false;
    sitemapFailureOtherThanMissing = true;
    warn('robots.txt could not be read: ' + (error instanceof Error ? error.message : 'request failed'));
  }
  const robotsDecisions = new Map<string, boolean>();
  const crawlSeedPaths = new Set(['/']);
  const robotsGate = async (url: URL) => {
    if (Date.now() >= deadline) return false;
    if (url.origin !== origin.origin || url.username || url.password || url.href.length > MAX_LOCATION_LENGTH) return false;
    // Sitemap pages are already filtered by path, but redirect hops must not leave the crawl scope
    // (their links would otherwise seed the fallback crawl from an excluded path). Ancestor
    // corridor paths stay traversable, exactly as they do for the HTML crawler.
    if (!pathInCrawlScope(url.pathname, options.includePaths, includeMatchers, excludeMatchers, crawlSeedPaths).traversable)
      return false;
    if (!robotsPolicy) { coverage = 'partial'; return false; }
    const cached = robotsDecisions.get(url.pathname);
    const allowed = cached ?? robotsAllows(url, robotsPolicy, deadline);
    if (allowed === undefined) { coverage = 'partial'; warn('discovery deadline reached while checking robots.txt rules'); return false; }
    robotsDecisions.set(url.pathname, allowed);
    if (allowed) {
      if (budget.remaining-- <= 0) {
        coverage = 'partial';
        sitemapFailureOtherThanMissing = true;
        warn('aggregate discovery request limit reached');
        return false;
      }
      return true;
    }
    if (!robotsPolicy.denyAll) robotsBlockedUrls.add(url.href);
    coverage = 'partial';
    return false;
  };
  const fallbackUrl = new URL('/sitemap.xml', origin);
  let fallbackTried = false;
  let optionalFallbackProbe = false;
  const queueFallback = () => {
    if (fallbackTried || seenSitemaps.has(fallbackUrl.href) || queuedSitemaps.has(fallbackUrl.href) || parsedSitemaps.has(fallbackUrl.href)) return false;
    if (Date.now() >= deadline) return false;
    if (queuedSitemaps.size >= queueCapacity) {
      coverage = 'partial'; inventoryComplete = false; warn('sitemap queue limit reached'); return false;
    }
    fallbackTried = true;
    sitemapQueue.push({ url: fallbackUrl, depth: 0 });
    queuedSitemaps.add(fallbackUrl.href);
    return true;
  };
  if (!sitemapQueue.length) queueFallback();

  sitemapTraversal: for (;;) {
    while (sitemapQueue.length) {
      if (Date.now() >= deadline) { coverage = 'partial'; warn('discovery deadline reached'); break sitemapTraversal; }
      const item = sitemapQueue.shift()!;
      queuedSitemaps.delete(item.url.href);
      if (seenSitemaps.has(item.url.href) || parsedSitemaps.has(item.url.href)) continue;
      if (item.depth > options.maxDepth) {
        coverage = 'partial'; inventoryComplete = false; warn('sitemap nesting depth limit reached');
        continue;
      }
      seenSitemaps.add(item.url.href);
      let response: Response | undefined;
      let finalSitemapUrl: URL;
      let doc: XmlDocument;
      try {
        const fetched = await getSameOrigin(item.url, origin, deadline, options.requestTimeout, get,
          url => url.href !== item.url.href && parsedSitemaps.has(url.href), budget);
        response = fetched.response;
        finalSitemapUrl = fetched.url;
        if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
        if (parsedSitemaps.has(finalSitemapUrl.href)) { await response.body?.cancel(); continue; }
        if (parsedSitemaps.size >= options.maxDocuments) {
          coverage = 'partial'; inventoryComplete = false; warn('sitemap document limit reached');
          await response.body?.cancel();
          break sitemapTraversal;
        }
        doc = parseXml(new TextDecoder('utf-8', { fatal: true }).decode(await bodyBytes(response, deadline)), deadline);
      } catch (error) {
        if (error instanceof AlreadyParsed) {
          // A redirect to a parsed index still identifies the fallback root for the depth retry,
          // and the alias mapping lets the replay follow the parsed index behind it.
          if (error.url !== item.url.href) sitemapAliases.set(item.url.href, error.url);
          if (item.url.href === fallbackUrl.href) fallbackFinalUrl = error.url;
          continue;
        }
        const message = error instanceof Error ? error.message : 'request failed';
        const missingOptionalFallback = optionalFallbackProbe && item.url.href === fallbackUrl.href &&
          /HTTP (?:404|410)\b/.test(message);
        if (!missingOptionalFallback) {
          inventoryComplete = false;
          if (!/HTTP (?:404|410)\b/.test(message)) sitemapFailureOtherThanMissing = true;
          coverage = 'partial';
          warn(`sitemap ${item.url.pathname} could not be read: ${message}`);
        }
        await response?.body?.cancel().catch(() => {});
        continue;
      }
      if (optionalFallbackProbe && item.url.href === fallbackUrl.href) {
        coverage = 'partial';
        warn('declared sitemaps yielded no eligible pages; checked /sitemap.xml instead');
        optionalFallbackProbe = false;
      }
      parsedSitemaps.add(finalSitemapUrl.href);
      parsedDepth.set(finalSitemapUrl.href, item.depth);
      if (finalSitemapUrl.href !== item.url.href) sitemapAliases.set(item.url.href, finalSitemapUrl.href);
      if (item.url.href === fallbackUrl.href) fallbackFinalUrl = finalSitemapUrl.href;
      sitemapDocuments++;
      await response?.body?.cancel();
      if (doc.truncated) { coverage = 'partial'; inventoryComplete = false; warn(`sitemap ${item.url.pathname} entry or URL length limit reached`); }
      if (doc.invalidLocations) { coverage = 'partial'; inventoryComplete = false; warn('one or more sitemap locations contain child elements'); }
      if (doc.malformedStructure) { coverage = 'partial'; inventoryComplete = false; warn('sitemap contains malformed same-namespace entry structure'); }
      if (doc.emptyIndex) { coverage = 'partial'; inventoryComplete = false; warn(`sitemap ${item.url.pathname} contains an empty sitemap index`); }
      const indexLinks = new Map<string, URL>();
      for (const raw of doc.locations) {
        let url: URL;
        try { url = sitemapUrl(raw, finalSitemapUrl, origin); }
        catch (error) { coverage = 'partial'; inventoryComplete = false; warn(error instanceof Error ? error.message : 'invalid sitemap entry'); continue; }
        if (doc.kind === 'sitemapindex') {
          if (!indexLinks.has(url.href)) {
            if (totalIndexLinkLength + url.href.length > MAX_TOTAL_INDEX_LINK_LENGTH) {
              coverage = 'partial'; inventoryComplete = false; warn('sitemap index link inventory limit reached'); break;
            }
            totalIndexLinkLength += url.href.length;
            indexLinks.set(url.href, url);
          }
          if (seenSitemaps.has(url.href) || queuedSitemaps.has(url.href) || parsedSitemaps.has(url.href)) continue;
          if (queuedSitemaps.size >= queueCapacity) {
            coverage = 'partial'; inventoryComplete = false; warn('sitemap queue limit reached'); break;
          }
          sitemapQueue.push({ url, depth: item.depth + 1, parent: finalSitemapUrl.href });
          queuedSitemaps.add(url.href);
        } else {
          url.hash = '';
          if (includeMatchers.length && !matches(url.pathname, includeMatchers)) continue;
          if (matches(url.pathname, excludeMatchers)) continue;
          if (!pages.has(url.href) && totalPageUrlLength + url.href.length > MAX_TOTAL_PAGE_URL_LENGTH) {
            coverage = 'partial'; inventoryComplete = false; warn('discovered page URL inventory limit reached'); break;
          }
          if (!pages.has(url.href)) totalPageUrlLength += url.href.length;
          pages.set(url.href, url);
          if (pages.size > options.maxPages) {
            coverage = 'partial'; inventoryComplete = false; warn('page limit reached'); pages.delete(url.href); totalPageUrlLength -= url.href.length;
            break sitemapTraversal;
          }
        }
      }
      parsedLinks.set(finalSitemapUrl.href, [...indexLinks.values()]);
    }
    // Declared sitemaps can be stale, empty, or filtered down to nothing, so a working /sitemap.xml gets one bounded attempt.
    if (pages.size && !fallbackTried) break;
    // Replay cached index links from the fallback root at depths relative to it, without refetching
    // parsed documents. A later pass re-walks newly parsed indexes, so chained links are followed.
    const fallbackRoot = fallbackFinalUrl ?? fallbackUrl.href;
    let replayed = 0;
    if (parsedDepth.has(fallbackRoot)) {
      const visited = new Set<string>();
      const pending: { root: string; depth: number }[] = [{ root: fallbackRoot, depth: 0 }];
      while (pending.length) {
        const { root, depth } = pending.shift()!;
        if (visited.has(root)) continue;
        visited.add(root);
        for (const link of parsedLinks.get(root) ?? []) {
          const destination = sitemapAliases.get(link.href) ?? link.href;
          if (parsedSitemaps.has(destination)) { pending.push({ root: destination, depth: depth + 1 }); continue; }
          if (depth + 1 > options.maxDepth || seenSitemaps.has(link.href) || queuedSitemaps.has(link.href) || replayedLinks.has(link.href)) continue;
          replayedLinks.add(link.href);
          if (queuedSitemaps.size >= queueCapacity) { coverage = 'partial'; inventoryComplete = false; warn('sitemap queue limit reached'); break; }
          sitemapQueue.push({ url: link, depth: depth + 1, parent: root });
          queuedSitemaps.add(link.href);
          replayed++;
        }
      }
    }
    if (replayed) continue;
    if (pages.size) break;
    if (!queueFallback()) break;
    optionalFallbackProbe = true;
  }
  const sitemapStatus: SitemapResult['sitemapStatus'] = pages.size ? (inventoryComplete ? 'usable' : 'incomplete') :
    sitemapDocuments ? (inventoryComplete ? 'empty' : 'incomplete') :
      (sitemapFailureOtherThanMissing ? 'incomplete' : 'unavailable');
  const collectLinks = Boolean(options.collectLinks && !inventoryComplete);
  if ((!sitemapDocuments || !pages.size) && !options.allowEmpty)
    throw new Error((!sitemapDocuments ? 'No usable same-origin sitemap was found' : 'Sitemap discovery found no eligible pages') +
      (reportedWarnings().length ? ': ' + reportedWarnings().join('; ') : ''));

  const baseline = new Map<string, Finding>();
  const links = new Map<string, string[]>();
  const pageAnchors = new Map<string, Set<string>>();
  const pageList = [...pages.values()];
  let remainingAnchors = options.maxTotalAnchors;
  let anchorLimitReported = false;
  let totalAnchorUrlLength = 0;
  let totalDiscoveredLinkLength = 0;
  let discoveredLinkCount = 0;
  let anchorLengthWarningReported = false;
  let totalAnchorLengthWarningReported = false;
  let deadlineWarningReported = false;
  let inspectionWarningReported = false;
  for (let start = 0; start < pageList.length; start += options.concurrency) {
    const batch = pageList.slice(start, start + options.concurrency);
    const inspected = await Promise.all(batch.map(async url => {
      const found = new Set<string>();
      const anchorFindings = new Map<string, Finding>();
      const pageLinks = collectLinks ? new Set<string>() : undefined;
      let anchorLimitReached = false;
      let anchorScanFailed = false;
      let invalidAnchor = false;
      let linkLimitReached = false;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { url, found, anchorFindings, result: undefined, anchorLimitReached, anchorScanFailed, invalidAnchor };
      const result = await inspect(url, found, AbortSignal.timeout(Math.min(options.requestTimeout, remaining)),
        () => { anchorLimitReached = true; }, anchorFindings, () => { anchorScanFailed = true; }, () => { invalidAnchor = true; },
        () => { linkLimitReached = true; }, pageLinks, robotsGate);
      return { url, found, anchorFindings, pageLinks, result, anchorLimitReached, anchorScanFailed, invalidAnchor, linkLimitReached };
    }));
    if (Date.now() >= deadline) {
      coverage = 'partial';
      if (!deadlineWarningReported) warn('discovery deadline reached while inspecting production pages');
      deadlineWarningReported = true;
    }
    for (const { url, found, anchorFindings, pageLinks, result, anchorLimitReached, anchorScanFailed, invalidAnchor, linkLimitReached } of inspected) {
      if (linkLimitReached) {
        coverage = 'partial'; inventoryComplete = false;
        warn('per-document discovered HTML link inventory limit reached');
      }
      if (pageLinks && result?.state !== 'unknown') {
        const retained: string[] = [];
        for (const link of pageLinks) {
          if (discoveredLinkCount >= 100000 || totalDiscoveredLinkLength + link.length > 8 * 1024 * 1024) {
            coverage = 'partial'; inventoryComplete = false; warn('discovered HTML link inventory limit reached'); break;
          }
          discoveredLinkCount++;
          totalDiscoveredLinkLength += link.length;
          retained.push(link);
        }
        links.set(url.href, retained);
      }
      if (anchorScanFailed) {
        coverage = 'partial';
        if (!inspectionWarningReported) warn('one or more production pages could not be inspected for automatic anchor discovery');
        inspectionWarningReported = true;
      }
      if (!result) {
        coverage = 'partial';
        if (!deadlineWarningReported) warn('discovery deadline reached while inspecting production pages');
        deadlineWarningReported = true;
        continue;
      }
      if (collectLinks && result.state !== 'unknown' && !links.has(url.href)) links.set(url.href, []);
      baseline.set(url.href, result);
      if (result.state === 'unknown') {
        coverage = 'partial';
        if (!inspectionWarningReported) warn('one or more production pages could not be inspected for automatic anchor discovery');
        inspectionWarningReported = true;
      }
      if (anchorLimitReached) {
        coverage = 'partial';
        warn('per-page automatic anchor limit reached');
      }
      if (invalidAnchor) {
        coverage = 'partial';
        if (!anchorLengthWarningReported) warn('an automatic anchor ID was too long or could not be encoded');
        anchorLengthWarningReported = true;
      }
      const selected = new Set<string>();
      for (const id of found) {
        if (!remainingAnchors) {
          coverage = 'partial';
          if (!anchorLimitReported) warn('total automatic anchor limit reached');
          anchorLimitReported = true;
          continue;
        }
        const target = new URL(url);
        target.hash = encodeURIComponent(id);
        const targetUrlLength = target.href.length;
        if (totalAnchorUrlLength + targetUrlLength > MAX_TOTAL_ANCHOR_URL_LENGTH) {
          coverage = 'partial';
          if (!totalAnchorLengthWarningReported) warn('total automatic anchor URL size limit reached');
          totalAnchorLengthWarningReported = true;
          continue;
        }
        selected.add(id);
        remainingAnchors--;
        totalAnchorUrlLength += targetUrlLength;
        baseline.set(target.href, anchorFindings.get(id) ?? result);
      }
      pageAnchors.set(url.href, selected);
    }
  }

  const citations: Citation[] = [];
  let anchors = 0;
  for (const [key, url] of pages) {
    citations.push({ url, count: 1, engines: new Set() });
    for (const id of pageAnchors.get(key) ?? []) {
      const target = new URL(url);
      target.hash = encodeURIComponent(id);
      citations.push({ url: target, count: 1, engines: new Set() });
      anchors++;
    }
  }
  const inspected = [...baseline.keys()].filter(key => !key.includes('#')).length;
  if (robotsBlockedUrls.size) warn(`${robotsBlockedUrls.size} sitemap page request(s) were disallowed by robots.txt`);
  return { citations, baseline, links, robots, robotsBlocked: robotsBlockedUrls.size,
    robotsBlockedUrls: [...robotsBlockedUrls], sitemapDocuments, pages: pages.size, inspected, anchors, coverage,
    sitemapStatus, warnings: reportedWarnings() };
}
