# Citation CI

**Backward compatibility testing for documentation URLs.**

[![CI](https://github.com/sundaram2021/citation-ci/actions/workflows/test.yml/badge.svg)](https://github.com/sundaram2021/citation-ci/actions/workflows/test.yml) [![Release](https://img.shields.io/github/v/release/sundaram2021/citation-ci)](https://github.com/sundaram2021/citation-ci/releases) [![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Catch broken documentation links, lost redirect destinations, and missing anchors **before you merge**. Citation CI compares your live site with a deployment preview and tells you which previously working destinations would break.

A documentation URL is a public interface. READMEs, SDK guides, support replies, search results, and AI answers can continue linking to it long after you reorganize your docs.

## Why Citation CI?

Imagine a PR renames the API keys section:

| Destination | Production | Preview |
| --- | --- | --- |
| `/docs/auth#api-keys` | HTTP 200, anchor exists | HTTP 200, anchor missing |

A status-only check passes. Citation CI reports a **regression** and can block the merge. Unlike checking a preview in isolation, it also distinguishes existing broken links from newly introduced breakage.

## Quick start

Add this step to a GitHub Actions job that runs after your preview is ready. Replace both example origins with your own; the preview must correspond to the revision you intend to merge.

```yaml
- uses: sundaram2021/citation-ci@v1
  with:
    production: https://docs.example.com
    preview: ${{ env.PREVIEW_URL }}
    auto-discover: 'true'
    mode: report
```

No API token or manually maintained inventory is needed for public, static documentation discovery. Start in report mode, review the job summary, then switch to `mode: enforce` and make the job a required check when you trust the coverage.

For repeatable, security-sensitive workflows, pin the Action to a full commit SHA from a published release rather than the moving major tag. The bundled Action uses Node 24 and does not install npm packages at runtime.

### Deployment integrations

| Preview provider | Ready-to-adapt workflow |
| --- | --- |
| Vercel, including protected previews | [Vercel PR workflow](examples/workflows/vercel-pr.yml) |
| Netlify, Cloudflare Pages, Render or other providers emitting GitHub deployment statuses | [Deployment status workflow](examples/workflows/deployment-preview.yml) |
| Any reachable preview | Use the explicit `preview` input above |

See the [setup and authentication guide](docs/reference.md#run-on-vercel-pull-requests) for required secrets, variables, exact-commit deployment selection and fork restrictions.

## Choose what to protect

| Input | Best for |
| --- | --- |
| Automatic sitemap and HTML discovery | Existing pages and static anchors across your docs |
| GitHub Markdown/MDX source | Links published in a known repository |
| CSV or TXT inventory | Search traffic, analytics exports, support links or collected AI citations |
| External GitHub discovery + JSON inventory | Verified references across a GitHub organization or repository |

Automatic discovery prefers sitemaps and falls back to a bounded same-origin crawler when needed. External GitHub discovery verifies links against commit-pinned source files and records file and line evidence. These are separate capabilities: a sitemap tells you what exists, not who links to it.

### Protect a known list of URLs

Create `citations.txt`:

```text
/docs/auth#api-keys
/docs/sdk/quickstart
```

After checking out the repository, use:

```yaml
- uses: sundaram2021/citation-ci@v1
  with:
    production: https://docs.example.com
    preview: ${{ env.PREVIEW_URL }}
    file: citations.txt
    mode: enforce
```

### Discover external references

For larger projects, generate a persistent inventory separately, review it, then check it on each PR. Use the [scheduled inventory refresh workflow](examples/workflows/refresh-inventory.yml) to automate refreshes through pull requests.

See [external discovery](docs/reference.md#discover-external-citations-on-github) for authentication, search scope, limits and inventory semantics. GitHub search is bounded and is not a comprehensive web or AI citation index.

## Understand the results

| Verdict | Meaning |
| --- | --- |
| `pass` | Destination works on both sites |
| `regression` | Working on production, broken on preview |
| `pre-existing` | Already broken on production and still broken on preview |
| `fixed` | Previously broken, now working on preview |
| `inconclusive` | Could not reliably determine the result |

| Exit code | Enforce | Report |
| --- | --- | --- |
| 0 — clean comparison | Pass | Pass |
| 1 — confirmed regression | Fail | Pass with findings |
| 2 — inconclusive or partial coverage | Fail | Pass only if comparison completed |
| 2 — setup or execution failure | Fail | Fail |

Findings appear in the job summary, with optional JSON output via the CLI and PR comments using `pr-comment: 'true'`. PR comments require pull-request write permission and are restricted to eligible same-repository PRs.

## Evidence, not just claims

A real [Paperlint PR](https://github.com/sundaram2021/paperlint/pull/1) compared live production with the PR checkout running on the Actions runner:

| Experiment | Result |
| --- | --- |
| [Working baseline](https://github.com/sundaram2021/paperlint/actions/runs/45561402983) | Passed |
| [Homepage changed to HTTP 410](https://github.com/sundaram2021/paperlint/actions/runs/45561704279) | Failed, regression detected |
| [Homepage restored](https://github.com/sundaram2021/paperlint/actions/runs/45561795753) | Passed |

The report pointed to the original published README line. This experiment did not validate protected Vercel preview selection.

The [CI suite](https://github.com/sundaram2021/citation-ci/actions/workflows/test.yml) checks the reproducible distribution bundle, TypeScript types, automated tests, and Action behavior for broken, repaired and invalid-input cases. A separate [public Kubernetes docs workflow](.github/workflows/verify-published.yml) exercises a pinned published revision and a current-checkout regression fixture.

### Performance

In a documented local fixture with 1,001 HTML pages and 3,003 anchors, crawl discovery and comparison covered 4,004 targets in 1.41 seconds with one production document fetch per page, plus robots.txt. This is a deterministic local benchmark, **not a production latency guarantee**. See [benchmark methodology](docs/reference.md#bounded-discovery-validation).

## Scope and security

- Static HTML only: no browser execution or semantic verification of page content.
- Discovery is bounded by request, time, page, anchor and memory-related limits; incomplete coverage is surfaced explicitly.
- Same-origin navigation, robots-aware crawling, bounded responses and credential-conscious reporting are built in.
- Use trusted origins and isolated runners. DNS rebinding is not comprehensively prevented; this is not a sandbox for arbitrary untrusted URLs.
- GitHub discovery is a bounded sample of verified references, not an exhaustive backlink index. AI citation and analytics exports must be supplied separately.
- A passing check protects the configured destinations and scope, not every URL on the internet.

Read the [full reference](docs/reference.md) for crawler behavior, redirects, soft-404 markers, inventory formats, security constraints and integration details.

## Run locally

Requires Node.js 24 or newer.

```sh
git clone https://github.com/sundaram2021/citation-ci.git
cd citation-ci
npm ci
npm run check -- --production https://docs.example.com \
  --preview https://preview.example.com --auto-discover
```

To develop or verify the Action:

```sh
npm run typecheck
npm test
npm run build
npm run demo
```

## License

[MIT](LICENSE). Issues and reproducible regression reports are welcome via [GitHub Issues](https://github.com/sundaram2021/citation-ci/issues).
