import test from 'node:test';
import assert from 'node:assert/strict';
import {parseRobots,robotsAllows} from '../src/robots.ts';

const allows = (text, path, agent='Citation-CI/1.0') => robotsAllows(new URL(path,'https://docs.example'),parseRobots(text,agent));

test('combines matching user-agent groups and prefers specific groups to wildcard groups',()=>{
  const text='User-agent: *\nDisallow: /private\n\nUser-agent: citation-ci\nAllow: /private/public\nDisallow: /private/public/secret\n';
  assert.equal(allows(text,'/private/other'),true);
  assert.equal(allows(text,'/private/public'),true);
  assert.equal(allows(text,'/private/public/secret'),false);
  assert.equal(robotsAllows(new URL('https://docs.example/private/other'),parseRobots(text,'OtherBot')),false);
});

test('uses the longest matching rule and gives allow precedence for an equal-length conflict',()=>{
  assert.equal(allows('User-agent: *\nDisallow: /docs/private\nAllow: /docs/private','/docs/private'),true);
  assert.equal(allows('User-agent: *\nAllow: /docs/\nDisallow: /docs/private','/docs/private'),false);
  assert.equal(allows('User-agent: *\nDisallow: /docs/private','/docs/private/page'),false);
});

test('supports wildcard and end-of-path matching',()=>{
  const rules='User-agent: *\nDisallow: /calendar/*/edit$\nDisallow: /draft/*';
  assert.equal(allows(rules,'/calendar/2026/edit'),false);
  assert.equal(allows(rules,'/calendar/2026/edit/next'),true);
  assert.equal(allows(rules,'/draft/new'),false);
});

test('normalizes percent-encoded unreserved characters and preserves encoded reserved characters',()=>{
  const rules='User-agent: *\nDisallow: /café\nDisallow: /reserved%2Fpart';
  assert.equal(allows(rules,'/caf%C3%A9'),false);
  assert.equal(allows(rules,'/caf%C3%A9téria'),false);
  assert.equal(allows(rules,'/reserved%2fpart'),false);
  assert.equal(allows(rules,'/reserved/part'),true);
});

test('matches supplementary Unicode characters in robots rules',()=>{
  assert.equal(allows('User-agent: *\nDisallow: /emoji/😀','/emoji/%F0%9F%98%80'),false);
});

test('matches robots rules against the path component while preserving query-bearing URLs',()=>{
  const policy=parseRobots('User-agent: *\nDisallow: /docs/private');
  assert.equal(robotsAllows(new URL('https://docs.example/docs/private?draft=1'),policy),false);
  assert.equal(robotsAllows(new URL('https://docs.example/docs/public?draft=1'),policy),true);
});

test('ignores comments and empty directives, and reports malformed rules',()=>{
  const policy=parseRobots('User-agent: * # all agents\nDisallow: # allow all\nAllow:\nDisallow: relative\n');
  assert.equal(policy.rules.length,0);
  assert.equal(policy.malformed,1);
  assert.equal(robotsAllows(new URL('https://docs.example/private'),policy),true);
});

test('empty access directives terminate a robots group without adding a rule',()=>{
  const policy=parseRobots('User-agent: citation-ci\nDisallow:\nUser-agent: *\nDisallow: /\n');
  assert.equal(robotsAllows(new URL('https://docs.example/private'),policy),true);
});

test('bounds rules parsing and stops matching when the discovery deadline expires',()=>{
  const limited=parseRobots('User-agent: *\nDisallow: /'+'x'.repeat(70000));
  assert.equal(limited.denyAll,true);
  const policy=parseRobots('User-agent: *\nDisallow: /private');
  assert.equal(robotsAllows(new URL('https://docs.example/private'),policy,Date.now()-1),undefined);
  const parsing=parseRobots('User-agent: *\n'+('Disallow: /x\n'.repeat(200)), 'citation-ci', Date.now()-1);
  assert.equal(parsing.deadlineExceeded,true);
  assert.equal(parsing.denyAll,true);
});
