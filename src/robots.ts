export type RobotsRule = { allow: boolean; pattern: string; specificity: number };
export type RobotsPolicy = { rules: RobotsRule[]; malformed: number; denyAll?: boolean; deadlineExceeded?: boolean };

const MAX_ROBOTS_BYTES = 500 * 1024;
const MAX_ROBOTS_LINES = 10000;
const MAX_ROBOTS_RULES = 10000;
const MAX_ROBOTS_RULE_BYTES = 64 * 1024;
const MAX_URL_LENGTH = 8192;
const PRODUCT_TOKEN = 'citation-ci';

function normalizePercentEncoding(value: string) {
  const encoded = value.replace(/[^\x00-\x7f]/gu, character =>
    [...Buffer.from(character)].map(byte => '%' + byte.toString(16).toUpperCase().padStart(2, '0')).join(''));
  return encoded.replace(/%([0-9a-f]{2})/gi, (whole, digits: string) => {
    const code = Number.parseInt(digits, 16);
    const character = String.fromCharCode(code);
    return /^[A-Za-z0-9._~-]$/.test(character) ? character : '%' + digits.toUpperCase();
  });
}

function specificity(pattern: string) {
  return Buffer.byteLength(pattern.replaceAll('*', '').replace(/\$$/, ''));
}

export function parseRobots(text: string, userAgent = PRODUCT_TOKEN, deadline?: number): RobotsPolicy {
  if (Buffer.byteLength(text) > MAX_ROBOTS_BYTES) return { rules: [], malformed: 1, denyAll: true };
  const lines = text.split(/\r\n?|\n/, MAX_ROBOTS_LINES + 1);
  if (lines.length > MAX_ROBOTS_LINES) return { rules: [], malformed: 1, denyAll: true };
  const groups: { agents: string[]; rules: RobotsRule[] }[] = [];
  let group: { agents: string[]; rules: RobotsRule[] } | undefined;
  let hasRules = false;
  let malformed = 0;
  let totalRuleBytes = 0;
  let totalRules = 0;
  for (let index = 0; index < lines.length; index++) {
    if ((index & 63) === 0 && deadline !== undefined && Date.now() >= deadline)
      return { rules: [], malformed: malformed + 1, denyAll: true, deadlineExceeded: true };
    const raw = lines[index];
    const line = raw.split('#', 1)[0].trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (value !== '*' && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value)) {
        malformed++; group = undefined; hasRules = false; continue;
      }
      if (!group || hasRules) {
        group = { agents: [], rules: [] };
        groups.push(group);
        hasRules = false;
      }
      group.agents.push(value.toLowerCase());
      continue;
    }
    if (field !== 'allow' && field !== 'disallow') continue;
    if (!group) continue;
    hasRules = true;
    if (!value) continue;
    if (!value.startsWith('/')) { malformed++; continue; }
    const pattern = normalizePercentEncoding(value);
    totalRuleBytes += Buffer.byteLength(pattern);
    if (pattern.length > MAX_URL_LENGTH || totalRuleBytes > MAX_ROBOTS_RULE_BYTES || totalRules >= MAX_ROBOTS_RULES)
      return { rules: [], malformed: malformed + 1, denyAll: true };
    group.rules.push({ allow: field === 'allow', pattern, specificity: specificity(pattern) });
    totalRules++;
  }
  const productToken = userAgent.split(/[ /]/, 1)[0].toLowerCase();
  const matching = groups.filter(candidate => candidate.agents.includes(productToken));
  const selected = matching.length ? matching : groups.filter(candidate => candidate.agents.includes('*'));
  const rules = selected.flatMap(candidate => candidate.rules);
  return { rules, malformed };
}

function patternMatches(rawPattern: string, target: string, deadline?: number): boolean | undefined {
  const endAnchored = rawPattern.endsWith('$');
  const pattern = endAnchored ? rawPattern.slice(0, -1) : rawPattern;
  const segments = pattern.split('*');
  let cursor = 0;
  for (let index = 0; index < segments.length; index++) {
    if ((index & 255) === 0 && deadline !== undefined && Date.now() >= deadline) return undefined;
    const segment = segments[index];
    if (!segment) continue;
    if (index === 0 && !pattern.startsWith('*')) {
      if (!target.startsWith(segment)) return false;
      cursor = segment.length;
      continue;
    }
    if (index === segments.length - 1 && endAnchored) {
      return target.endsWith(segment) && cursor <= target.length - segment.length;
    }
    const found = target.indexOf(segment, cursor);
    if (found < 0) return false;
    cursor = found + segment.length;
  }
  return !endAnchored || cursor === target.length || segments.at(-1) === '';
}

export function robotsAllows(url: URL, policy: RobotsPolicy, deadline?: number): boolean | undefined {
  if (policy.denyAll) return false;
  const target = normalizePercentEncoding(url.pathname);
  const matches: { rule: RobotsRule; length: number }[] = [];
  for (let index = 0; index < policy.rules.length; index++) {
    if ((index & 31) === 0 && deadline !== undefined && Date.now() >= deadline) return undefined;
    const rule = policy.rules[index];
    const matched = patternMatches(rule.pattern, target, deadline);
    if (matched === undefined) return undefined;
    if (matched) matches.push({ rule, length: rule.specificity });
  }
  if (!matches.length) return true;
  const longest = Math.max(...matches.map(match => match.length));
  return matches.filter(match => match.length === longest).some(match => match.rule.allow);
}
