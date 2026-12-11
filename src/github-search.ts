import { links, isMarkdownPath } from './discover.ts';
import type { Source } from './check.ts';

export type GitHubDiscoveryOptions = {
  org?: string;
  repo?: string;
  maxResults?: number;
  maxRequests?: number;
  maxFiles?: number;
  requestTimeout?: number;
  deadline: number;
  token?: string;
  now?: () => number;
};

export type GitHubDiscoveryStats = {
  searchRequests: number;
  fileRequests: number;
  requests: number;
  repositories: number;
  files: number;
  skippedFiles: number;
  changedFiles: number;
  references: number;
};

export type GitHubDiscoveryResult = {
  /** Keyed by absolute target URL. */
  references: Map<string, Source[]>;
  coverage: 'complete' | 'partial';
  warnings: string[];
  scopes: string[];
  stats: GitHubDiscoveryStats;
};

const API = 'https://api.github.com';
const MAX_SEARCH_RESULTS = 1000;
const PAGE_SIZE = 100;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 300;
const MAX_REFERENCES = 5000;
const MAX_WARNINGS = 50;
const MAX_WARNING_LENGTH = 512;
const MAX_URL_LENGTH = 8192;
const MAX_PATH_LENGTH = 1024;
const CONCURRENCY = 4;
const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const COMMIT = /^[a-f0-9]{40}$/;

class BudgetReached extends Error {}

type Candidate = { repository: string; path: string; blobSha: string };

function sleep(milliseconds: number) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

export function validateGitHubScope(org: string | undefined, repo: string | undefined) {
  if (!org && !repo) throw new Error('GitHub external discovery requires --github-org or --github-repo');
  if (org !== undefined && !ORG.test(org)) throw new Error('--github-org must be a GitHub organization name');
  if (repo !== undefined && (!REPO.test(repo) || repo.endsWith('/.') || repo.endsWith('/..')))
    throw new Error('--github-repo must be owner/name');
}

function boundedWarnings(initial: string[] = []) {
  const items = initial.slice(0, MAX_WARNINGS);
  const seen = new Set(items);
  let omitted = Math.max(0, initial.length - items.length);
  return {
    warn(message: string) {
      if (items.length >= MAX_WARNINGS) { omitted++; return; }
      const bounded = message.length > MAX_WARNING_LENGTH ? message.slice(0, MAX_WARNING_LENGTH - 1) + '…' : message;
      const clean = bounded.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
        character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
      if (seen.has(clean)) return;
      seen.add(clean);
      items.push(clean);
    },
    get() { return omitted ? [...items, `${omitted} additional warning(s) omitted`] : items; }
  };
}

function safePath(path: unknown) {
  if (typeof path !== 'string' || !path || path.length > MAX_PATH_LENGTH) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(path) || path.startsWith('/') || path.split('/').some(part => part === '.' || part === '..'))
    return undefined;
  return path;
}

export async function discoverExternal(site: URL, options: GitHubDiscoveryOptions, get: typeof fetch = fetch): Promise<GitHubDiscoveryResult> {
  validateGitHubScope(options.org, options.repo);
  const maxResults = Math.min(options.maxResults ?? 200, MAX_SEARCH_RESULTS);
  const maxRequests = options.maxRequests ?? 50;
  const maxFiles = Math.min(options.maxFiles ?? MAX_FILES, MAX_FILES);
  const timeout = options.requestTimeout ?? 10000;
  const now = options.now ?? Date.now;
  const deadline = options.deadline;
  const token = options.token ?? process.env.GH_SOURCE_TOKEN;
  if (!token) throw new Error('GitHub external discovery requires GH_SOURCE_TOKEN with code search access');
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 2000) throw new Error('--github-max-requests must be an integer from 1 to 2000');
  if (!Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > MAX_SEARCH_RESULTS)
    throw new Error(`--github-max-results must be an integer from 1 to ${MAX_SEARCH_RESULTS}`);

  const warnings = boundedWarnings();
  const stats: GitHubDiscoveryStats = { searchRequests: 0, fileRequests: 0, requests: 0, repositories: 0, files: 0,
    skippedFiles: 0, changedFiles: 0, references: 0 };
  let coverage: 'complete' | 'partial' = 'complete';
  const partial = (message: string) => { coverage = 'partial'; warnings.warn(message); };
  const headers = new Headers({ accept: 'application/vnd.github+json', 'user-agent': 'citation-ci',
    'x-github-api-version': '2022-11-28', authorization: `Bearer ${token}` });
  const scopes = [...(options.org ? [`org:${options.org}`] : []), ...(options.repo ? [`repo:${options.repo}`] : [])];

  async function request(path: string) {
    for (let attempt = 0; ; attempt++) {
      if (stats.requests >= maxRequests) throw new BudgetReached('GitHub API request limit reached');
      if (now() >= deadline) throw new BudgetReached('GitHub discovery deadline reached');
      stats.requests++;
      const response = await get(API + path, { headers, redirect: 'error',
        signal: AbortSignal.timeout(Math.max(1, Math.min(timeout, deadline - now()))) });
      const retryAfterHeader = Number(response.headers.get('retry-after'));
      // GitHub returns secondary limits as 403 with Retry-After even when the primary quota remains.
      const rateLimited = response.status === 429 || response.status === 503 ||
        (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' ||
          (Number.isFinite(retryAfterHeader) && retryAfterHeader > 0)));
      if (!rateLimited) return response;
      const retryAfter = Number(response.headers.get('retry-after'));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined;
      await response.body?.cancel();
      if (attempt === 0 && wait !== undefined && wait <= 30000 && now() + wait < deadline) {
        await sleep(wait);
        continue;
      }
      throw new BudgetReached(`GitHub API rate limit reached (HTTP ${response.status})`);
    }
  }

  async function json(path: string, label: string) {
    const response = await request(path);
    if (response.status === 401) throw new Error('GitHub external discovery authentication failed (HTTP 401); check GH_SOURCE_TOKEN');
    if (response.status === 403) throw new Error('GitHub external discovery is forbidden (HTTP 403); check GH_SOURCE_TOKEN permissions');
    if (response.status === 422) throw new Error('GitHub rejected the external discovery query (HTTP 422)');
    if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}`);
    return response.json();
  }
  // Credential failures must surface instead of being recorded as skipped files or partial coverage.
  const fatal = (error: unknown) => error instanceof Error && /authentication failed|is forbidden/.test(error.message);

  const candidates = new Map<string, Candidate>();
  const host = site.hostname;
  let truncated = false;
  let matchedTotal = 0;
  try {
  search: for (const scope of scopes) {
    for (let page = 1; ; page++) {
      if (candidates.size >= maxResults) {
        truncated = true;
        partial(`GitHub search reached the ${maxResults} file limit before searching every scope`);
        break search;
      }
      if (page > Math.ceil(MAX_SEARCH_RESULTS / PAGE_SIZE)) break;
      if (now() >= deadline) throw new BudgetReached('GitHub discovery deadline reached');
      stats.searchRequests++;
      const query = encodeURIComponent(`"${host}" in:file ${scope}`);
      const data: unknown = await json(`/search/code?q=${query}&per_page=${PAGE_SIZE}&page=${page}`, 'GitHub code search');
      if (!data || typeof data !== 'object') throw new Error('Invalid GitHub search response');
      const body = data as Record<string, unknown>;
      if (!Number.isSafeInteger(body.total_count) || typeof body.incomplete_results !== 'boolean' || !Array.isArray(body.items))
        throw new Error('Invalid GitHub search response');
      if (body.incomplete_results) partial('GitHub search reported incomplete results');
      const total = body.total_count as number;
      matchedTotal = Math.max(matchedTotal, total);
      const items = body.items as unknown[];
      for (const raw of items) {
        if (candidates.size >= maxResults) { truncated = true; break; }
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as Record<string, unknown>;
        const repositoryInfo = item.repository as Record<string, unknown> | undefined;
        const repository = repositoryInfo?.full_name;
        const path = safePath(item.path);
        const blobSha = item.sha;
        if (typeof repository !== 'string' || !REPO.test(repository) || !path || typeof blobSha !== 'string' || !COMMIT.test(blobSha)) {
          partial('GitHub search returned an unsupported file entry');
          continue;
        }
        // Private repository provenance is never published without an explicit opt-in.
        if (repositoryInfo?.private !== false) {
          partial('GitHub search returned a result from a private or unclassified repository; private provenance is not reported');
          continue;
        }
        if (!scopeMatches(repository, scope)) continue;
        if (!isMarkdownPath(path)) { stats.skippedFiles++; continue; }
        candidates.set(repository + '\n' + path, { repository, path, blobSha });
      }
      if (items.length < PAGE_SIZE || page * PAGE_SIZE >= total) break;
    }
  }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'GitHub search failed';
    if (error instanceof BudgetReached) partial(message);
    // Authentication, permission, and query errors are not transient: surface them.
    else if (/authentication failed|is forbidden|rejected the external discovery query/.test(message)) throw error;
    // A transient search failure keeps candidates from earlier pages and scopes verifiable.
    else partial(`GitHub search stopped early: ${message}`);
  }
  // Non-Markdown matches do not consume the file cap, so only the fixed 1,000-result index bound is inherently partial.
  if (matchedTotal > MAX_SEARCH_RESULTS)
    partial(`GitHub search matched ${matchedTotal} files; only the first ${MAX_SEARCH_RESULTS} were considered`);
  if (truncated)
    partial(`GitHub search reached the ${maxResults}-file limit; additional matches were not considered`);
  if (!candidates.size) return { references: new Map(), coverage, warnings: warnings.get(), scopes, stats };

  const commits = new Map<string, Promise<string>>();
  const repositories = new Set([...candidates.values()].map(candidate => candidate.repository));
  stats.repositories = repositories.size;
  const commitFor = (repository: string) => {
    let pending = commits.get(repository);
    if (!pending) {
      pending = json(`/repos/${repository}/commits/HEAD`, `GitHub repository ${repository}`).then((data: unknown) => {
        const sha = (data as Record<string, unknown> | null)?.sha;
        if (typeof sha !== 'string' || !COMMIT.test(sha)) throw new Error(`Invalid GitHub commit for ${repository}`);
        return sha;
      });
      commits.set(repository, pending);
    }
    return pending;
  };

  const references = new Map<string, Source[]>();
  const identities = new Set<string>();
  const failedRepositories = new Set<string>();
  let totalBytes = 0;
  let stopped = false;
  const queue = [...candidates.values()].values();
  async function worker() {
    for (const candidate of queue) {
      if (stopped) return;
      if (stats.references >= MAX_REFERENCES) {
        partial(`GitHub reference limit of ${MAX_REFERENCES} reached`);
        stopped = true;
        return;
      }
      if (failedRepositories.has(candidate.repository)) { stats.skippedFiles++; continue; }
      let commit: string;
      try { commit = await commitFor(candidate.repository); }
      catch (error) {
        if (error instanceof BudgetReached) { stopped = true; partial(error.message); return; }
        if (fatal(error)) throw error;
        failedRepositories.add(candidate.repository);
        stats.skippedFiles++;
        partial(`${candidate.repository} could not be resolved: ${error instanceof Error ? error.message : 'request failed'}`);
        continue;
      }
      let data: unknown;
      try {
        stats.fileRequests++;
        data = await json(`/repos/${candidate.repository}/contents/${candidate.path.split('/').map(encodeURIComponent).join('/')}?ref=${commit}`,
          `GitHub file ${candidate.repository}/${candidate.path}`);
      } catch (error) {
        if (error instanceof BudgetReached) { stopped = true; partial(error.message); return; }
        if (fatal(error)) throw error;
        stats.skippedFiles++;
        partial(`${candidate.repository}/${candidate.path} could not be read: ${error instanceof Error ? error.message : 'request failed'}`);
        continue;
      }
      const file = data as Record<string, unknown> | null;
      if (!file || file.type !== 'file' || typeof file.content !== 'string' || file.encoding !== 'base64' ||
          !Number.isSafeInteger(file.size) || (file.size as number) < 0) {
        stats.skippedFiles++;
        partial(`${candidate.repository}/${candidate.path} returned an unsupported file response`);
        continue;
      }
      const size = file.size as number;
      if (size > MAX_FILE_BYTES || totalBytes + size > MAX_TOTAL_BYTES) {
        stats.skippedFiles++;
        partial(`${candidate.repository}/${candidate.path} exceeds the source size budget`);
        continue;
      }
      totalBytes += size;
      stats.files++;
      if (typeof file.sha === 'string' && file.sha !== candidate.blobSha) stats.changedFiles++;
      const body = Buffer.from(file.content, 'base64').toString('utf8');
      const mdx = /\.mdx$/i.test(candidate.path);
      for (const { url, line } of links(body, site, { mdx })) {
        if (url.href.length > MAX_URL_LENGTH) continue;
        const identity = candidate.repository + '\n' + candidate.path + '\n' + line + '\n' + url.href;
        if (identities.has(identity)) continue;
        if (stats.references >= MAX_REFERENCES) { partial(`GitHub reference limit of ${MAX_REFERENCES} reached`); stopped = true; break; }
        identities.add(identity);
        stats.references++;
        const item = references.get(url.href) ?? [];
        item.push({ repo: candidate.repository, commit, path: candidate.path, line,
          permalink: `https://github.com/${candidate.repository}/blob/${commit}/${candidate.path.split('/').map(encodeURIComponent).join('/')}#L${line}`,
          provider: 'github', verifiedAt: new Date(now()).toISOString() });
        references.set(url.href, item);
      }
    }
  }
  // Settle every worker so no reference or statistic can change after this function returns.
  const settled = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, candidates.size) }, worker));
  for (const result of settled) {
    if (result.status !== 'rejected') continue;
    if (!(result.reason instanceof BudgetReached)) throw result.reason;
    partial(result.reason instanceof Error ? result.reason.message : 'GitHub discovery budget reached');
  }
  if (stopped && coverage === 'complete') coverage = 'partial';
  for (const items of references.values()) items.sort((a, b) => a.repo.localeCompare(b.repo) || a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0));
  return { references, coverage, warnings: warnings.get(), scopes, stats };
}

function scopeMatches(repository: string, scope: string) {
  const value = scope.slice(scope.indexOf(':') + 1);
  return scope.startsWith('org:') ? repository.split('/', 1)[0].toLowerCase() === value.toLowerCase() :
    repository.toLowerCase() === value.toLowerCase();
}
