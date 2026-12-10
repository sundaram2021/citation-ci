export type PathMatcher = (path: string) => boolean;

export const MAX_PATH_FILTERS = 50;
const MAX_PATH_FILTER_LENGTH = 256;

export function validatePathFilterCount(includes: string[], excludes: string[]) {
  if (includes.length + excludes.length > MAX_PATH_FILTERS)
    throw new Error(`at most ${MAX_PATH_FILTERS} path filters are supported`);
}

export function compilePathMatchers(patterns: string[], name: string): PathMatcher[] {
  if (patterns.length > MAX_PATH_FILTERS) throw new Error(`at most ${MAX_PATH_FILTERS} path filters are supported`);
  return patterns.map(pattern => {
    if (!pattern || pattern.length > MAX_PATH_FILTER_LENGTH)
      throw new Error(`each ${name} path filter must contain 1 to ${MAX_PATH_FILTER_LENGTH} characters`);
    const segments = pattern.split('*');
    const hasWildcard = segments.length > 1;
    if (!hasWildcard) return (path: string) => path === pattern;
    const first = segments[0];
    const last = segments.at(-1)!;
    return (path: string) => {
      let cursor = 0;
      if (first) {
        if (!path.startsWith(first)) return false;
        cursor = first.length;
      }
      for (let i = 1; i < segments.length - 1; i++) {
        const segment = segments[i];
        if (!segment) continue;
        const found = path.indexOf(segment, cursor);
        if (found < 0) return false;
        cursor = found + segment.length;
      }
      return !last || (path.endsWith(last) && cursor <= path.length - last.length);
    };
  });
}

export function matches(path: string, matchers: PathMatcher[]) {
  return matchers.some(match => match(path));
}

export function pathInCrawlScope(path: string, includes: string[], includeMatchers: PathMatcher[],
  excludeMatchers: PathMatcher[], seedPaths: Set<string>) {
  if (matches(path, excludeMatchers)) return { eligible: false, traversable: false };
  const eligible = !includeMatchers.length || matches(path, includeMatchers);
  if (eligible || seedPaths.has(path) || path === '/') return { eligible, traversable: true };
  if (!includeMatchers.length) return { eligible: false, traversable: true };
  const corridor = includes.some(pattern => {
    const wildcard = pattern.indexOf('*');
    const literal = wildcard < 0 ? pattern : pattern.slice(0, wildcard);
    const prefix = literal.endsWith('/') ? literal.slice(0, -1) || '/' : literal;
    return path === prefix || prefix.startsWith(path.endsWith('/') ? path : path + '/') ||
      (wildcard >= 0 && path.startsWith(prefix === '/' ? '/' : prefix + '/'));
  });
  return { eligible: false, traversable: corridor };
}
