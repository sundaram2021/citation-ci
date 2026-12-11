# Citation CI reference guide

Citation CI catches broken doc links, redirects that lose the destination, and missing anchors on preview deployments before you merge. It compares production with a preview using published GitHub Markdown or MDX links, CSV, TXT or versioned JSON inventories, automatically discovered sitemap pages and static HTML anchors, or verified external references from GitHub code search. For links discovered in a guide, the report points to the source file and line.

## Automatically discover documentation pages

Automatic discovery needs no repository token or manually maintained inventory:

```sh
npm run check -- --production https://docs.example.com \
  --preview https://preview.example.com --auto-discover
```

By default, `auto` reads same-origin sitemap declarations from `robots.txt` and inspects a usable sitemap without crawling. If the sitemap inventory is unavailable, empty after filtering, or incomplete, Citation CI starts a bounded breadth-first crawl from `/` and combines newly reachable pages with known sitemap targets. Use `sitemap` to prohibit crawling, or `crawl` to skip sitemap discovery:

```sh
npm run check -- --production https://docs.example.com \
  --preview https://preview.example.com --auto-discover --discovery-mode crawl
```

The Action exposes the same choice:

```yaml
- uses: sundaram2021/citation-ci@v1
  with:
    production: https://docs.example.com
    preview: ${{ env.PREVIEW_URL }}
    auto-discover: 'true'
    discovery-mode: auto
    mode: enforce
```

The crawler starts at the configured production homepage. It follows only static `a[href]` and `area[href]` navigation links after resolving them against the final document URL and the first valid `<base href>` in the document head. It does not execute JavaScript, inspect forms, scripts, stylesheets, images, or media, and does not crawl cross-origin links. Response content types are checked; non-HTML responses are not added as crawl pages. Fragments are comparison targets, not separate fetches. Query strings are preserved exactly. To prevent query-driven crawl graphs, at most four distinct query strings are crawled per pathname; excess variants produce partial-coverage warnings rather than being rewritten or silently checked at another URL.

Path filters match pathnames only. `*` matches any characters, including `/`; includes restrict pages eligible for comparison. When includes are set, `/`, ancestor paths, and paths below a wildcard's literal prefix may be traversed to reach matching paths without being added as comparison targets. Excludes take precedence and prevent both comparison and traversal. Without includes, all reachable same-origin paths are in scope except exclusions. At most 50 include/exclude patterns may be supplied together, each no longer than 256 characters. Seeds are the homepage; no extra seed-path configuration is required.

Crawler requests use the identifiable `Citation-CI/1.0` user agent and follow robots rules for its product token. Matching specific user-agent groups are combined; the wildcard group applies when there is no matching specific group. `Allow` and `Disallow` use longest-match precedence, with `Allow` winning equal-length conflicts; `*`, terminal `$`, comments, empty directives, and percent-encoding normalization are supported. Rules match the URL path component; query strings remain unchanged in requests but do not alter robots matching. A missing robots file (HTTP 204, 404, or 410) permits crawling. Retrieval failures, oversized rules files, or parser resource-limit exhaustion conservatively disallow crawling; malformed individual rules are ignored and warned. These tested semantics are intentionally described without claiming complete RFC 9309 conformance.

Sitemap inspection and fallback share one deadline, request budget, page/inspection limits, URL inventories, anchor limits, warning budget, and comparison engine. Production HTML fetched for sitemap baselines is reused for crawl links when an incomplete sitemap requires fallback; successfully inspected documents are not fetched again. The existing document inspector still handles redirects, charsets, XHTML, anchor validation, error-page markers, and inconclusive results. Production requests do not receive preview authentication or Vercel bypass headers.

Defaults bound discovery to 1,000 pages/inspections, 1,000 sitemap documents, depth 10, 4 concurrent page requests (maximum 16), a 10-second request timeout, and a five-minute shared deadline. The aggregate request-attempt budget is `max-pages + 2,000`, including sitemap, robots, page requests, and redirect hops. Additional fixed limits include a 10,000-item crawl queue, 100,000 discovered links, four query variants per pathname, 8,192-character URLs, 2 MiB HTML responses, 500 KiB/10,000-line robots files, 200 anchors per page, 100,000 total anchors, 8 MiB retained page/link/anchor-URL inventories, and 50 warnings of at most 512 characters each. Sitemap XML retains its existing 8 MiB response, 16 MiB decoded XML, 256-level nesting, and 10,000-location limits. Reaching a limit marks discovery partial and preserves confirmed regressions; partial coverage fails closed in enforce mode. Report mode can pass after a completed comparison while retaining the warning and `discovery-complete: false`.

The report includes the selected discovery method (`sitemap`, `crawl`, or `combined`), sitemap status, fallback reason, discovered and inspected page counts, anchor count, robots-blocked count, warnings, and coverage. `complete` means the configured discovery scope was exhausted within its limits; it does not mean every published URL was found. A crawler finds reachable pages only, not unlinked/orphan pages, and a sitemap may omit pages. JavaScript-generated content is outside scope.

### Bounded discovery validation

A deterministic local fixture used connected 100- and 1,000-page graphs, three anchors per page, repeated and cyclic links, 1 ms response delays, and identical production/preview HTML. Each run discovered and inspected every page, compared every page/anchor target, and had complete configured-scope coverage. The observed results were:

| Docs + homepage | Method | Discovered | Anchors | Targets | Production / preview requests | Time | Sampled peak RSS |
|---:|---|---:|---:|---:|---:|---:|---:|
| 101 | Crawl | 101 | 303 | 404 | 102 / 101 | 387 ms | 122,856 KiB |
| 101 | Sitemap | 101 | 303 | 404 | 103 / 101 | 372 ms | 113,848 KiB |
| 1,001 | Crawl | 1,001 | 3,003 | 4,004 | 1,002 / 1,001 | 1,410 ms | 198,708 KiB |
| 1,001 | Sitemap | 1,001 | 3,003 | 4,004 | 1,003 / 1,001 | 1,439 ms | 198,868 KiB |

Request counts include sitemap/robots requests. Crawl mode made one production request per discovered page plus `robots.txt`; no successfully inspected production page was fetched twice. The single-run measurements used Node v26.13.0 and sampled the CLI process RSS every 10 ms. They are fixture results, not performance guarantees.

## Discover external citations on GitHub

Production discovery finds pages that exist; it does not find who links to them. Add `--external-discovery github` to search a GitHub organization or repository for Markdown and MDX files that link to the production origin, verify every link against the file content at a resolved commit, and store the result in a versioned JSON inventory:

```sh
GH_SOURCE_TOKEN=... npm run discover -- --production https://docs.example.com \
  --auto-discover --external-discovery github --github-org example \
  --output citation-inventory.json

npm run check -- --production https://docs.example.com --preview https://preview.example.com \
  --file citation-inventory.json
```

Generation runs without a preview. Add `--preview` to generate and compare in one pass; targets found only through external references are inspected on production and preview instead of being reported inconclusive. The Action exposes the same mode:

```yaml
- uses: sundaram2021/citation-ci@v1
  with:
    production: https://docs.example.com
    preview: ${{ env.PREVIEW_URL }}
    auto-discover: 'true'
    external-discovery: github
    github-org: example
    source-token: ${{ secrets.CITATION_SEARCH_TOKEN }}
    inventory-output: citation-inventory.json
```

### How search and verification work

GitHub code search cannot match a full URL: punctuation is ignored, so querying `"https://docs.example.com/guide"` returns no reliable results. Citation CI instead searches for the hostname phrase, for example `"docs.example.com" in:file org:example`, then fetches each candidate file through the contents API at the repository's resolved `HEAD` commit and parses it with the same Markdown/MDX parser used for `--source-repo`. Only absolute links whose origin exactly equals the production origin are recorded; relative links, protocol-relative links, and foreign origins are ignored. Each reference carries the repository, commit, path, line, an immutable `github.com/{owner}/{repo}/blob/{commit}/{path}#L{line}` permalink, and a verification timestamp. Search indexes the default branch only and files below 384 KiB, so the inventory is a bounded sample of default-branch references, not an exhaustive index of every fork, branch, or private repository.

Scopes are required: use `--github-org OWNER` or `--github-repo OWNER/REPO`, or both. `--github-max-results` caps considered search files (default 200, maximum 1,000) and `--github-max-requests` caps all GitHub API requests in the run (default 50, maximum 2,000). Authentication reuses `GH_SOURCE_TOKEN`; code search requires an authenticated token with access to the searched repositories. A 401 fails the run unless a previous inventory is being refreshed. Rate-limit responses, including secondary limits returned as HTTP 403 with `Retry-After`, are retried once inside that window; remaining failures and exhausted budgets mark coverage `partial` and keep every reference verified so far. Partial GitHub coverage sets `discovery-complete: false`, so enforce mode fails closed and report mode passes only after a completed comparison, exactly like partial production discovery. A generation run that verifies no references and has no previous inventory fails instead of writing an empty inventory. Search results, file sizes (1 MiB per file, 16 MiB per run), parsed references (5,000), warnings (50), and the overall deadline are bounded.

Results from private or unclassified repositories are skipped with a `partial`-coverage warning, so repository names, paths, commits, and permalinks are never published without an explicit opt-in. A transient search failure on a later page or scope (timeout, HTTP 5xx) also marks coverage `partial` but keeps candidates from earlier pages, so verified references are still recorded; authentication, permission, and query errors still fail the run.

### Inventory format and refresh

The inventory is deterministic JSON with `schemaVersion: 1`, the production origin, `generatedAt`, `discovery` metadata (production method/coverage and GitHub coverage/scopes/verification time), and `targets` sorted by origin-relative URL. Each target lists how it was discovered (`sitemap`, `crawl`, `github`, ...) and its verified references. Targets are stored as origin-relative paths so a copied inventory cannot silently redirect checks to another host. Query parameters are preserved, but targets with credential-like parameter names (`token`, `access_token`, `code`, `session`, ...) are excluded with a warning and never written to the file.

A refresh merges conservatively into the existing file: targets and references that are no longer found are retained, retained references keep their original verification time, and a new reference replaces an older one only for the same repository, path, and line. Re-running the command with the same `--output` performs this refresh; writes go to a temporary file and are renamed atomically, so an interrupted run cannot leave a truncated inventory. Files larger than 16 MiB, more than 10,000 targets, or more than 20,000 references are rejected. A target stores at most 100 references; excess references are dropped after sorting and mark coverage `partial`.

With `--preview` and `--output`, retained in-scope targets that current discovery no longer finds are still compared against the preview, with a production baseline fetched under the same path, robots, deadline, and request-budget rules. External targets disallowed by `robots.txt` are never saved or inspected. Targets with credential-like parameters are dropped from both incoming and existing inventories before merging.

A JSON inventory can also be read directly with `--file citation-inventory.json`; the `file` input accepts CSV, TXT, or JSON. Reloading keeps the saved discovery provenance: an inventory generated by `sitemap` or `crawl` discovery still verifies explicit `#top` anchors on both origins, saved `partial` coverage keeps `discovery-complete: false`, per-target discovery sources and production metadata are preserved on re-export, and an inventory without targets is rejected. When `--file` and `--output` are combined, the input supplies incoming targets while the existing `--output` file is still merged, so the destination keeps its historical targets and references.

### Scheduled refresh workflow

[The refresh workflow](../examples/workflows/refresh-inventory.yml) runs weekly and on demand, regenerates the inventory from production discovery and GitHub search, and opens or updates a pull request instead of pushing to a protected branch. It needs `contents: write` and `pull-requests: write`, a `DOCS_PRODUCTION_ORIGIN` variable, a `CITATION_GITHUB_ORG` variable, and a `CITATION_SEARCH_TOKEN` secret. The PR workflow stays unchanged; reviews still see reference links in the job summary and PR comment.

### Security notes

The inventory stores only origin-relative targets, commit-pinned permalinks, and timestamps. Sensitive query parameters are excluded from the file, and reported findings redact the query string for sensitive targets. The GitHub token is read from `GH_SOURCE_TOKEN` and never written to reports or the inventory. External content is treated as untrusted text: it is parsed, not executed, links must match the production origin exactly, and every rendered reference is escaped and bounded (three links per finding in comments and summaries). The Action requires an explicit `external-discovery: github`; GitHub inputs are rejected when external discovery is disabled.

### External discovery benchmark

`node scripts/benchmark.mjs` measures the discovery and inventory paths with a mocked transport, so it needs no network or credentials. On this machine (Node v22, single run):

| Scenario | Time | Details |
| --- | ---: | --- |
| GitHub discovery, 100 files × 4 links | 250 ms | 400 references |
| GitHub discovery, 1,000 files × 2 links | 524 ms | 2,000 references |
| GitHub discovery, 100 files with one duplicate link | 42 ms | 100 unique references |
| Inventory merge, 10,000 targets × 2 references | 117 ms | 8.5 MiB |
| Inventory parse, 10,000 targets | 222 ms | 10,000 targets |
| Inventory atomic write, 10,000 targets | 216 ms | validated, temporary file + rename |

These are local fixture measurements, not guarantees; real runs are dominated by GitHub's search and contents API latency and rate limits.

### Live verification

A live run against the public `github` organization searched for `"docs.github.com" in:file org:github` with `--github-max-results 8` and `--github-max-requests 12`. It considered 8 files in 3 repositories, verified 16 references across 15 targets, and marked coverage `partial` because search matched 16,304 files. One verified reference, [github/docs README line 3 at commit `4a89dab`](https://github.com/github/docs/blob/4a89dab00fc8bd801f1bf08fda8dc19756159248/README.md#L3), returned HTTP 200. The live run used a real token and was not part of CI.

## Run against an existing preview

From this checkout, use Node.js 24 or later. Set `DOCS_ORIGIN` and `PREVIEW_ORIGIN` to the two site origins (scheme and host, no path), and `SOURCE_REPO` to the `owner/repo` that publishes the links.

```sh
npm ci
npm run check -- --production "$DOCS_ORIGIN" --preview "$PREVIEW_ORIGIN" \
  --source-repo "$SOURCE_REPO" --source-path README.md
```

The scan reads the source repo’s default branch. Use a directory as `--source-path` to check several Markdown files. Only absolute links to the production origin are checked. Set `GH_SOURCE_TOKEN` if the repo is private or you hit GitHub’s API limit.

Discovery also reads `.mdx` and `.mkd` files and static HTML anchors in Markdown. Computed JSX links and code samples are outside the scan.

### Import traffic or AI citations

Use `--file export.csv` instead of `--source-repo`. For Google Search Console, export the Pages table. For Vercel Analytics, Plausible or PostHog, export a page breakdown with a URL or path column and a visit or view count. Headers are case-insensitive and whitespace is trimmed. The first matching name in each row below takes priority.

| Field | Accepted column names |
|---|---|
| Page (required) | url, page, top pages, landing page, path |
| Count (defaults to 1) | count, clicks, visits, views, pageviews, impressions |
| Attribution (optional) | engine, source, referrer |

```csv
Landing Page,Visits,Source
/docs/auth#keys,"1,234",support
```

For a list from AI answers or support replies, use `--file citations.txt` with one URL per line. Blank lines and lines beginning with `#` are ignored. Both formats accept absolute URLs on the production origin and paths beginning with a single slash. Add `--json` for structured results.

## Run on Vercel pull requests

1. Enable Vercel’s Git integration for the docs repo. Production must be readable by the runner. For a protected preview, supply the optional bypass input below.
2. Copy [the PR workflow](../examples/workflows/vercel-pr.yml) to `.github/workflows/published-links.yml` in your docs repository.
3. In GitHub Actions settings, add variables `DOCS_PRODUCTION_ORIGIN` and `VERCEL_PROJECT_ID`, plus `VERCEL_TEAM_ID` for a team-owned project. Add `VERCEL_TOKEN` as a secret with access to read deployments.
4. If the links live in another repo, set `LINK_SOURCE_REPO` to its `owner/repo` and adjust `source-path` in the workflow. For another private repo, pass a token with read access to its contents as `source-token`.

The workflow waits up to five minutes for the PR’s exact commit to have a ready preview. Open the `published-links` job summary to see findings. The workflow skips fork and Dependabot PRs.

Vercel discovery accepts only a single deployment hostname ending in `.vercel.app` from the API. For a protected deployment, set `vercel-protection-bypass` to your automation bypass secret. The CLI reads `VERCEL_AUTOMATION_BYPASS_SECRET` from the environment. Only configure it for a trusted HTTPS preview. The checker sends it in the `x-vercel-protection-bypass` header and stops at cross-origin redirects.

### Other deployment providers

Copy [the deployment status workflow](../examples/workflows/deployment-preview.yml) for providers such as Netlify, Cloudflare Pages, Render or Vercel that publish GitHub deployment statuses. Configure the integration to supply the preview **origin** as its environment URL. The workflow compares each successful non-production deployment with `DOCS_PRODUCTION_ORIGIN`. It reads the published README without checking out deployment code and uses no preview credentials.

Both examples use report mode and reference the `v1` release tag. For strict pinning, replace `v1` with a full commit SHA from `main` that includes the bundled Action. The Action runs the committed Node 24 bundle without installing npm packages. For development, `npm run check` runs the TypeScript source and `npm run build` regenerates the bundle.

### Show findings in the PR conversation

On a revision that includes PR comments, set `pr-comment: 'true'` under the Action’s `with` block. Grant the calling job these permissions:

```yaml
permissions:
  contents: read
  pull-requests: write
```

The first regression or inconclusive result creates a comment showing up to five affected paths, the production and preview results, and a link to the run. Later runs update the same comment for the workflow and job, including after repairs or setup errors. A clean first run stays quiet. Use one commenting check per job and the example workflow’s per-PR concurrency group to serialize updates.

Comments default to off and run only on same-repository pull requests, skipping Dependabot. A comment permission error emits a warning. The existing enforce/report setting still determines the check result.

## Interpret the result

| Result | Meaning |
| --- | --- |
| `regression` | Works on production; broken on preview. |
| `pre-existing` | Broken on both sites. |
| `fixed` | Broken on production; works on preview. |
| `pass` | Works on both sites. |
| `inconclusive` | At least one site could not be checked reliably. |

Anchor checks use server-returned HTML. A JavaScript-generated anchor may be reported missing; a reachable page can pass even if its content has changed.

### Configure site-specific redirects and error pages

An undeclared redirect from a document to the homepage is broken even when the homepage reuses the original anchor ID. An explicit redirect to a homepage section (for example, `Location: /#installation`) still checks the replacement anchor.

For an intentional move to a parent page or a site that serves an error template with HTTP 200, add the relevant inputs under the Action's `with` block:

```yaml
parent-moves: '{"/manual/chapter":"/manual"}'
error-page-marker: 'data-template="docs-not-found"'
```

The CLI accepts the same values through `--parent-moves` and `--error-page-marker`. Parent moves match the exact source and final path, including query strings and trailing slashes. An exact move to the homepage is also supported, for example `{"/old":"/"}`. A match permits the parent redirect and still checks HTTP status and fragments. If an undeclared parent page inherits a fragment, a missing anchor is a regression against a working baseline. A matching ID is inconclusive because the parent may reuse that ID for another section. An explicit redirect to a section on the destination page checks the named anchor normally.

Choose a case-sensitive literal unique to the raw HTML of your error template. When configured, the checker reads HTML on both origins, including pages without a fragment. A matching page is broken. An unreadable HTML body or one larger than 2 MiB is inconclusive. Without a marker, ordinary HTTP 200 pages without fragments keep their status-only check.

### Does the GitHub check fail?

| Run result | CLI exit | `mode: enforce` | `mode: report` |
| --- | --- | --- | --- |
| All links are `pass`, `fixed`, or `pre-existing`; if enabled, discovery is complete | `0` | Pass | Pass |
| At least one `regression`, even if other links are `inconclusive` | `1` | Fail | Pass with findings |
| At least one `inconclusive`, no regressions | `2` | Fail | Pass with findings |
| Automatic discovery is partial, even if checked links have no findings | `2` | Fail | Pass after a completed comparison; summary warns and `discovery-complete=false` |
| The checker cannot complete (for example, no matching links or no ready preview) | `2` | Fail | Fail |

The action defaults to `enforce`; the example workflow sets `report` explicitly. In either mode, read the job summary for per-link findings. A failed check blocks merging only if the repository requires it.

## Paperlint: a live PR check

In [Paperlint PR #1](https://github.com/sundaram2021/paperlint/pull/1), Citation CI discovered the homepage link on [line 15 of the published profile README](https://github.com/sundaram2021/sundaram2021/blob/071127efe55384f5d74385aacefa04f1857a653d/README.md#L15). The workflow used `enforce` and compared live production with the exact PR commit served on the GitHub Actions runner.

| Run | Production `/` | PR checkout `/` | Verdict and check |
| --- | --- | --- | --- |
| [Baseline](https://github.com/sundaram2021/paperlint/actions/runs/45561402983) | 200 | 200 | `pass` — passed |
| [Homepage returns Gone](https://github.com/sundaram2021/paperlint/actions/runs/45561704279) | 200 | 410 | `regression` — failed with exit `1`; the report linked to the README line |
| [Homepage restored](https://github.com/sundaram2021/paperlint/actions/runs/45561795753) | 200 | 200 | `pass` — passed |

Checked separately, the hosted Vercel preview redirected to sign-in and returned an `inconclusive` verdict. The three runs above did not test automatic Vercel deployment selection. The PR was closed without merging.
