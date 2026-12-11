import { MIMEType } from 'node:util';
import { parse } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';

export type Finding = { state: 'ok' | 'broken' | 'unknown'; detail: string };
export type Source = { repo: string; commit: string; path: string; line?: number; permalink: string;
  provider?: 'github'; verifiedAt?: string };
export type Citation = { url: URL; count: number; engines: Set<string>; sources?: Source[] };

export const MAX_ANCHOR_ID_LENGTH = 2048;
// Findings produced when crawl policy (robots.txt, origin, or path scope) prevented a request.
export const BLOCKED_DETAIL = 'request blocked by crawl policy';

export function site(value: string): URL {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Expected an HTTP(S) origin, e.g. https://docs.example.com');
  }
  return url;
}

const localName = (name: string) => name.slice(name.lastIndexOf(':') + 1);

const XML_ENTITIES: Record<string, string> = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};

function decodeXmlEntities(value: string) {
  return value.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, ref: string) => {
    if (ref[0] !== '#') return XML_ENTITIES[ref] ?? match;
    const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    if (!Number.isFinite(code) || code > 0x10FFFF) return match;
    return String.fromCodePoint(code);
  });
}

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr']);
const isElementNode = (node: DefaultTreeAdapterTypes.Node): node is DefaultTreeAdapterTypes.Element =>
  'tagName' in node && 'attrs' in node;

// XML parsing keeps self-closing headings from absorbing sibling content in XHTML.
function xmlAnchorIds(html: string, mode: 'headings' | 'all', deadline?: number) {
  const ids = new Set<string>();
  const open: string[] = [];
  let headingDepth = 0;
  let processed = 0;
  for (const tag of htmlTags(html, deadline)) {
    if ((processed++ & 255) === 0 && deadline !== undefined && Date.now() >= deadline)
      throw new Error('discovery deadline exceeded');
    if (tag.closing) {
      const index = open.lastIndexOf(localName(tag.name));
      if (index < 0) continue;
      while (open.length > index) {
        const name = open.pop()!;
        if (/^h[1-6]$/.test(name)) headingDepth--;
      }
      continue;
    }
    const local = localName(tag.name);
    const heading = /^h[1-6]$/.test(local);
    const id = tag.attrs.get('id');
    if (id && (mode === 'all' || heading || headingDepth > 0)) ids.add(decodeXmlEntities(id));
    if (mode === 'all' && local === 'a') {
      const name = tag.attrs.get('name');
      if (name) ids.add(decodeXmlEntities(name));
    }
    if (!tag.selfClosing && !VOID_ELEMENTS.has(local)) {
      open.push(local);
      if (heading) headingDepth++;
    }
  }
  return ids;
}

function anchorIds(html: string, mode: 'headings' | 'all' = 'all', xml = false, deadline?: number) {
  if (xml) return xmlAnchorIds(html, mode, deadline);
  return staticDocument(html, mode, false, deadline).anchors;
}

function staticDocument(html: string, mode: 'headings' | 'all', navigation = true, deadline?: number,
  documentUrl?: URL, onLink?: (url: URL) => boolean) {
  const ids = new Set<string>();
  const allIds = new Set<string>();
  const root = parse(html);
  const stack: { node: DefaultTreeAdapterTypes.Node; inHeading: boolean; inHead: boolean }[] =
    [{ node: root, inHeading: false, inHead: false }];
  let base: URL | undefined;
  let baseSeen = false;
  let processed = 0;
  while (stack.length) {
    if ((processed++ & 255) === 0 && deadline !== undefined && Date.now() >= deadline)
      throw new Error('discovery deadline exceeded');
    const { node, inHeading, inHead } = stack.pop()!;
    const element = isElementNode(node) ? node : undefined;
    const heading = inHeading || Boolean(element && /^h[1-6]$/.test(element.tagName));
    if (element) {
      if (navigation && element.tagName === 'base' && inHead) {
        const href = element.attrs.find(attr => attr.name === 'href')?.value;
        if (href !== undefined && documentUrl && !baseSeen) {
          baseSeen = true;
          try {
            const candidate = new URL(href, documentUrl);
            // Browsers fall back to the document URL for data:, javascript:, and other non-fetchable bases.
            if (candidate.protocol === 'http:' || candidate.protocol === 'https:') base = candidate;
          } catch { /* Invalid base URLs are ignored. */ }
        }
      }
      for (const attr of element.attrs) {
        const headingId = attr.name === 'id' && (mode === 'all' || heading);
        const namedAnchor = element.tagName === 'a' && attr.name === 'name';
        if (attr.value && (attr.name === 'id' || namedAnchor)) allIds.add(attr.value);
        if (attr.value && (headingId || (mode === 'all' && namedAnchor))) ids.add(attr.value);
      }
    }
    if ('childNodes' in node) for (let i = node.childNodes.length - 1; i >= 0; i--)
      stack.push({ node: node.childNodes[i], inHeading: heading, inHead: inHead || Boolean(element && element.tagName === 'head') });
  }
  let linksComplete = true;
  if (navigation && documentUrl && onLink) {
    const pending: DefaultTreeAdapterTypes.Node[] = [root];
    let visited = 0;
    while (pending.length) {
      if ((visited++ & 255) === 0 && deadline !== undefined && Date.now() >= deadline)
        throw new Error('discovery deadline exceeded');
      const node = pending.pop()!;
      const element = isElementNode(node) ? node : undefined;
      if (element && (element.tagName === 'a' || element.tagName === 'area')) {
        const href = element.attrs.find(attr => attr.name === 'href')?.value;
        if (href !== undefined) {
          try {
            if (!onLink(new URL(href, base ?? documentUrl))) { linksComplete = false; break; }
          } catch { /* Invalid destinations are not navigable. */ }
        }
      }
      if ('childNodes' in node) for (let i = node.childNodes.length - 1; i >= 0; i--)
        pending.push(node.childNodes[i]);
    }
  }
  return { anchors: ids, allAnchors: allIds, linksComplete };
}

async function readHtml(res: Response) {
  const reader = res.body?.getReader();
  if (!reader) throw new Error('empty response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2 * 1024 * 1024) throw new Error('HTML exceeds 2 MiB');
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    const contentType = res.headers.get('content-type') ?? '';
    const charset = new MIMEType(contentType).params.get('charset') ??
      detectCharset(bytes, /^application\/xhtml\+xml(?:\s*;|$)/i.test(contentType));
    return new TextDecoder(charset).decode(bytes);
  } finally {
    await reader.cancel();
  }
}

function unknown(error: unknown): Finding {
  return { state: 'unknown', detail: error instanceof Error ? error.message : 'request failed' };
}

function detectCharset(bytes: Buffer, xhtml = false) {
  if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return 'utf-8';
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) return 'utf-16le';
  if (bytes[0] === 0xFE && bytes[1] === 0xFF) return 'utf-16be';
  const head = bytes.subarray(0, 1024).toString('latin1').replace(/<!--[\s\S]*?-->/g, '');
  const xmlDeclared = xhtml ? /^\s*<\?xml\b[^>]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(head)?.[1] : undefined;
  if (xmlDeclared) {
    try {
      const encoding = new TextDecoder(xmlDeclared).encoding;
      return encoding === 'utf-16le' || encoding === 'utf-16be' ? 'utf-8' : encoding;
    } catch { /* fall back to meta declarations */ }
  }
  for (const label of metaCharsets(head)) {
    let encoding: string;
    try { encoding = new TextDecoder(label).encoding; } catch { continue; }
    // Browsers treat a meta-declared UTF-16 document as UTF-8; BOM and HTTP labels still decide.
    return encoding === 'utf-16le' || encoding === 'utf-16be' ? 'utf-8' : encoding;
  }
  return 'utf-8';
}

function metaCharsets(head: string) {
  const labels: string[] = [];
  for (const { name, attrs } of htmlTags(head)) {
    if (name !== 'meta') continue;
    const declared = attrs.get('charset')?.trim();
    if (declared) { labels.push(declared); continue; }
    if (attrs.get('http-equiv')?.trim().toLowerCase() === 'content-type') {
      const label = /charset\s*=\s*["']?\s*([^"'\s;]+)/i.exec(attrs.get('content') ?? '')?.[1];
      if (label) labels.push(label);
    }
  }
  return labels;
}

// Scans real start tags only: quoted attribute values and raw-text elements cannot yield meta declarations.
type HtmlTag = { name: string; attrs: Map<string, string>; closing: boolean; selfClosing: boolean };

function* htmlTags(html: string, deadline?: number): Generator<HtmlTag> {
  const lower = html.toLowerCase();
  let i = html.indexOf('<');
  let processed = 0;
  while (i >= 0) {
    if ((processed++ & 255) === 0 && deadline !== undefined && Date.now() >= deadline)
      throw new Error('discovery deadline exceeded');
    if (html.startsWith('<![CDATA[', i)) {
      const end = html.indexOf(']]>', i + 9);
      i = html.indexOf('<', end < 0 ? html.length : end + 3);
      continue;
    }
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      i = html.indexOf('<', end < 0 ? html.length : end + 3);
      continue;
    }
    if (html[i + 1] === '!' || html[i + 1] === '?') {
      const end = html.indexOf('>', i);
      i = html.indexOf('<', end < 0 ? html.length : end + 1);
      continue;
    }
    const closing = html[i + 1] === '/';
    const name = (closing ? /^<\/([a-zA-Z][^\s/>]*)/ : /^<([a-zA-Z][^\s/>]*)/).exec(html.slice(i, i + 64))?.[1]?.toLowerCase();
    if (!name) { i = html.indexOf('<', i + 1); continue; }
    if (closing) {
      const end = html.indexOf('>', i);
      yield { name, attrs: new Map(), closing: true, selfClosing: true };
      i = html.indexOf('<', end < 0 ? html.length : end + 1);
      continue;
    }
    const attrs = new Map<string, string>();
    let j = i + 1 + name.length;
    for (;;) {
      while (j < html.length && /\s/.test(html[j])) j++;
      if (j >= html.length) break;
      if (html[j] === '>') { j++; break; }
      if (html[j] === '/') { j++; continue; }
      const attr = /^[^\s=/>]+/.exec(html.slice(j))?.[0];
      if (!attr) { j++; continue; }
      j += attr.length;
      while (j < html.length && /\s/.test(html[j])) j++;
      let value = '';
      if (html[j] === '=') {
        j++;
        while (j < html.length && /\s/.test(html[j])) j++;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, j + 1);
          value = html.slice(j + 1, end < 0 ? html.length : end);
          j = end < 0 ? html.length : end + 1;
        } else {
          value = /^[^\s>]*/.exec(html.slice(j))![0];
          j += value.length;
        }
      }
      if (!attrs.has(attr.toLowerCase())) attrs.set(attr.toLowerCase(), value);
    }
    const selfClosing = /\/\s*>$/.test(html.slice(i, j));
    if (!selfClosing && ['script', 'style', 'template', 'textarea', 'title'].includes(localName(name))) {
      // Only a real end tag (followed by whitespace, '/', or '>') ends raw text; lookahead avoids
      // resuming inside script strings, and the full name keeps prefixed elements closed. CDATA
      // sections are opaque, so a literal end tag inside them cannot end the raw text early.
      const end = new RegExp('</' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[\\s/>])', 'i');
      for (;;) {
        const close = end.exec(html.slice(j));
        const cdata = html.indexOf('<![CDATA[', j);
        if (cdata < 0 || (close && close.index < cdata - j)) { j = close ? j + close.index : html.length; break; }
        const cdataEnd = html.indexOf(']]>', cdata + 9);
        if (cdataEnd < 0) { j = html.length; break; }
        j = cdataEnd + 3;
      }
    }
    yield { name, attrs, closing: false, selfClosing };
    i = html.indexOf('<', j);
  }
}

function xmlNavigationLinks(html: string, documentUrl: URL, deadline: number | undefined,
  onLink: (url: URL) => boolean) {
  const xhtmlNamespace = 'http://www.w3.org/1999/xhtml';
  let base = new URL(documentUrl);
  let baseSelected = false;
  const navigationTags = function* () {
    // Namespace bindings are mutated in place and scoped by push/pop, so deeply nested documents
    // never copy the inherited map per element.
    const stack: { name: string; namespace: string; head: boolean; changes: [string, string | undefined][] }[] = [];
    const bindings = new Map<string, string>();
    let openHeads = 0;
    const restore = (changes: [string, string | undefined][]) => {
      for (const [prefix, previous] of changes) {
        if (previous === undefined) bindings.delete(prefix);
        else bindings.set(prefix, previous);
      }
    };
    for (const tag of htmlTags(html, deadline)) {
      if (tag.closing) {
        const index = stack.findLastIndex(entry => entry.name === tag.name);
        if (index >= 0) while (stack.length > index) {
          const closed = stack.pop()!;
          if (closed.head) openHeads--;
          restore(closed.changes);
        }
        continue;
      }
      const changes: [string, string | undefined][] = [];
      for (const [name, value] of tag.attrs) {
        const declared = name === 'xmlns' ? '' : name.startsWith('xmlns:') ? name.slice(6) : undefined;
        if (declared === undefined) continue;
        changes.push([declared, bindings.get(declared)]);
        bindings.set(declared, value);
      }
      const prefix = tag.name.includes(':') ? tag.name.slice(0, tag.name.indexOf(':')) : '';
      const namespace = bindings.get(prefix) ?? '';
      yield { tag, namespace, inHead: openHeads > 0 };
      const local = localName(tag.name);
      if (tag.selfClosing || VOID_ELEMENTS.has(local)) { restore(changes); continue; }
      const head = local === 'head' && namespace === xhtmlNamespace;
      stack.push({ name: tag.name, namespace, head, changes });
      if (head) openHeads++;
    }
  };
  for (const {tag, namespace, inHead} of navigationTags()) {
    if (namespace === xhtmlNamespace && localName(tag.name) === 'base' && !baseSelected && inHead && tag.attrs.has('href')) {
      baseSelected = true;
      try {
        const candidate = new URL(decodeXmlEntities(tag.attrs.get('href')!), documentUrl);
        if (candidate.protocol === 'http:' || candidate.protocol === 'https:') base = candidate;
      } catch { /* Invalid base URLs are ignored. */ }
    }
  }
  for (const {tag, namespace} of navigationTags()) {
    if (namespace !== xhtmlNamespace) continue;
    const tagLocalName = localName(tag.name);
    if (tagLocalName !== 'a' && tagLocalName !== 'area') continue;
    const href = tag.attrs.get('href');
    if (href === undefined) continue;
    try {
      if (!onLink(new URL(decodeXmlEntities(href), base))) return false;
    } catch { /* Invalid destinations are not navigable. */ }
  }
  return true;
}

function encodableAnchorId(id: string) {
  if (id.length > MAX_ANCHOR_ID_LENGTH || id.includes('\uFFFD')) return false;
  try { encodeURIComponent(id); return true; } catch { return false; }
}

export type CheckPolicy = {
  parentMoves?: ReadonlyMap<string, string>;
  errorPageMarker?: string;
  headers?: Record<string, string>;
  anchorMode?: 'headings' | 'all';
  anchorSink?: Set<string>;
  anchorFindingSink?: Map<string, Finding>;
  onAnchorLimit?: () => void;
  onAnchorFailure?: () => void;
  onInvalidAnchor?: () => void;
  maxAnchors?: number;
  verifyTopAnchor?: boolean;
  signal?: AbortSignal;
  beforeRequest?: (url: URL) => boolean | Promise<boolean>;
  onDocumentLinks?: (documentUrl: URL, link: URL) => boolean;
  onDocumentLinkLimit?: () => void;
  onDocumentResponse?: (documentUrl: URL, contentType: string, status: number) => void;
  deadline?: number;
};

// All citations in a group share the exact document URL, including its query.
export async function inspectDocument(citations: URL[], origin: URL, policy: CheckPolicy = {}): Promise<Finding[]> {
  const source = citations[0];
  let current = new URL(origin);
  current.pathname = source.pathname;
  current.search = source.search;
  let overrideHash: string | undefined;
  let explicitFragmentDocument: string | undefined;
  let homepageSectionTargeted = false;
  const signal = policy.signal ?? AbortSignal.timeout(10000);
  const visited = new Set<string>();
  const all = (state: Finding['state'], detail: string) => citations.map(() => ({ state, detail }));
  try {
    for (let hop = 0; hop <= 8; hop++) {
      if (visited.has(current.href)) return all('broken', 'redirect loop');
      visited.add(current.href);
      if (policy.beforeRequest && !await policy.beforeRequest(new URL(current)))
        return all('unknown', BLOCKED_DETAIL);
      const res = await fetch(current, { redirect: 'manual', signal, headers: policy.headers });
      try {
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get('location');
          if (!location) return all('broken', 'redirect without a destination');
          const next = new URL(location, current);
          if (next.origin !== origin.origin || next.username || next.password)
            return all('unknown', 'redirect leaves configured origin');
          if (next.pathname === '/' && current.pathname !== '/') homepageSectionTargeted = Boolean(next.hash);
          if (location.includes('#')) {
            overrideHash = next.hash;
            explicitFragmentDocument = next.pathname + next.search;
          }
          next.hash = '';
          current = next;
          continue;
        }
        policy.onDocumentResponse?.(new URL(current), res.headers.get('content-type') ?? '', res.status);
        if ([204, 205, 404, 410].includes(res.status)) return all('broken', 'HTTP ' + res.status);
        if (!res.ok) return all('unknown', 'HTTP ' + res.status);
        const landedPath = current.pathname.replace(/\/+$/, '');
        const citedPath = source.pathname.replace(/\/+$/, '');
        const acceptedParent = policy.parentMoves?.get(source.pathname + source.search) === current.pathname + current.search;
        if (!acceptedParent && current.pathname === '/' && source.pathname !== '/' && !(homepageSectionTargeted && overrideHash))
          return all('broken', 'redirects to homepage');
        const undeclaredParent = !acceptedParent && landedPath !== '' && citedPath.startsWith(landedPath + '/');
        const inheritedOnParent = undeclaredParent && explicitFragmentDocument !== current.pathname + current.search;
        const html = /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(res.headers.get('content-type') ?? '');
        let ids: Set<string> | undefined;
        let htmlError: Finding | undefined;
        const hashes = citations.map(url => overrideHash ?? url.hash);
        const requiresAnchorCheck = (citation: URL) => policy.verifyTopAnchor && Boolean(citation.hash);
        let explicitLandingAnchor: string | undefined;
        if (overrideHash !== undefined) {
          try { explicitLandingAnchor = decodeURIComponent(overrideHash.slice(1)); }
          catch { explicitLandingAnchor = ''; }
        }
        const needsIds = citations.some((citation, index) => {
          const hash = hashes[index];
          return Boolean(hash && (requiresAnchorCheck(citation) || hash.toLowerCase() !== '#top') && !hash.includes(':~:'));
        });
        if (html && (needsIds || policy.errorPageMarker || policy.anchorSink || policy.onDocumentLinks)) {
          try {
            const body = await readHtml(res);
            if (policy.errorPageMarker && body.includes(policy.errorPageMarker))
              return all('broken', 'matched configured error page marker');
            const xml = /^application\/xhtml\+xml(?:\s*;|$)/i.test(res.headers.get('content-type') ?? '');
            let parsed: ReturnType<typeof staticDocument> | undefined;
            if (!xml && (policy.onDocumentLinks || policy.anchorSink)) {
              const documentUrl = new URL(current);
              parsed = staticDocument(body, policy.anchorMode === 'all' ? 'all' : 'headings',
                Boolean(policy.onDocumentLinks || policy.anchorSink), policy.deadline, documentUrl,
                policy.onDocumentLinks ? link => policy.onDocumentLinks!(documentUrl, link) : undefined);
              if (!parsed.linksComplete) policy.onDocumentLinkLimit?.();
            }
            if (needsIds) ids = xml ? anchorIds(body, 'all', true, policy.deadline) :
              parsed?.allAnchors ?? anchorIds(body, 'all', false, policy.deadline);
            if (policy.anchorSink) {
              const discovered = xml ? anchorIds(body, policy.anchorMode === 'all' ? 'all' : 'headings', true, policy.deadline) :
                parsed?.anchors ?? anchorIds(body, policy.anchorMode === 'all' ? 'all' : 'headings', false, policy.deadline);
              for (const id of discovered) {
                if (overrideHash !== undefined && id !== explicitLandingAnchor) continue;
                if (policy.anchorSink.has(id)) continue;
                if (!encodableAnchorId(id)) { policy.onInvalidAnchor?.(); continue; }
                if (policy.anchorSink.size >= (policy.maxAnchors ?? 200)) {
                  policy.onAnchorLimit?.();
                  break;
                }
                policy.anchorSink.add(id);
              }
              if (policy.anchorFindingSink && overrideHash !== undefined && !ids) ids = anchorIds(body, 'all', xml, policy.deadline);
            }
            if (xml && policy.onDocumentLinks) {
              const documentUrl = new URL(current);
              if (!xmlNavigationLinks(body, documentUrl, policy.deadline,
                link => policy.onDocumentLinks!(documentUrl, link))) policy.onDocumentLinkLimit?.();
            }
          } catch (error) {
            if (policy.errorPageMarker) throw error;
            htmlError = unknown(error);
            if (policy.anchorSink || policy.onDocumentLinks) policy.onAnchorFailure?.();
          }
        }
        const evaluate = (citation: URL, hash: string, knownAnchor = false): Finding => {
          if (!hash) {
            if (citation.hash) return {state: 'broken', detail: 'redirect discards cited anchor'};
            if (undeclaredParent)
              return {state: 'broken', detail: 'redirects to a parent section: ' + landedPath};
          } else {
            if (!html || hash.includes(':~:')) return {state: 'unknown', detail: 'unsupported fragment type'};
            let id: string;
            try { id = decodeURIComponent(hash.slice(1)); } catch { return {state: 'unknown', detail: 'invalid encoded fragment'}; }
            if (id.toLowerCase() !== 'top' || requiresAnchorCheck(citation)) {
              if (htmlError) return htmlError;
              if (!knownAnchor && !ids?.has(id)) return {state: 'broken', detail: 'missing HTML anchor'};
            }
            if (inheritedOnParent) return {state: 'unknown', detail: 'parent page inherits cited anchor: ' + landedPath};
          }
          return {state: 'ok', detail: 'HTTP ' + res.status};
        };
        const findings = citations.map((citation, i) => evaluate(citation, hashes[i]));
        if (policy.anchorFindingSink && policy.anchorSink) {
          for (const id of policy.anchorSink) {
            const target = new URL(source);
            target.hash = encodeURIComponent(id);
            const knownAnchor = overrideHash === undefined || explicitLandingAnchor === id;
            policy.anchorFindingSink.set(id, evaluate(target, overrideHash ?? target.hash, knownAnchor));
          }
        }
        return findings;
      } finally {
        if (!res.bodyUsed) await res.body?.cancel();
      }
    }
    return all('unknown', 'redirect limit exceeded');
  } catch (error) {
    return citations.map(() => unknown(error));
  }
}

export async function inspect(citation: URL, origin: URL): Promise<Finding> {
  return (await inspectDocument([citation], origin))[0];
}

export function verdict(live: Finding, preview: Finding) {
  if (live.state === 'unknown' || preview.state === 'unknown') return 'inconclusive';
  if (preview.state === 'ok') return live.state === 'broken' ? 'fixed' : 'pass';
  return live.state === 'ok' ? 'regression' : 'pre-existing';
}
