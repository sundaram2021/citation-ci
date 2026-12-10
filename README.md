# Citation CI

Citation CI catches broken doc links, redirects that lose the destination, and missing anchors on preview deployments before you merge. It compares production with a preview using published GitHub Markdown or MDX links, CSV or TXT inventories, or automatically discovered sitemap pages and static HTML anchors. For links discovered in a guide, the report points to the source file and line.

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
2. Copy [the PR workflow](examples/workflows/vercel-pr.yml) to `.github/workflows/published-links.yml` in your docs repository.
3. In GitHub Actions settings, add variables `DOCS_PRODUCTION_ORIGIN` and `VERCEL_PROJECT_ID`, plus `VERCEL_TEAM_ID` for a team-owned project. Add `VERCEL_TOKEN` as a secret with access to read deployments.
4. If the links live in another repo, set `LINK_SOURCE_REPO` to its `owner/repo` and adjust `source-path` in the workflow. For another private repo, pass a token with read access to its contents as `source-token`.

The workflow waits up to five minutes for the PR’s exact commit to have a ready preview. Open the `published-links` job summary to see findings. The workflow skips fork and Dependabot PRs.

Vercel discovery accepts only a single deployment hostname ending in `.vercel.app` from the API. For a protected deployment, set `vercel-protection-bypass` to your automation bypass secret. The CLI reads `VERCEL_AUTOMATION_BYPASS_SECRET` from the environment. Only configure it for a trusted HTTPS preview. The checker sends it in the `x-vercel-protection-bypass` header and stops at cross-origin redirects.

### Other deployment providers

Copy [the deployment status workflow](examples/workflows/deployment-preview.yml) for providers such as Netlify, Cloudflare Pages, Render or Vercel that publish GitHub deployment statuses. Configure the integration to supply the preview **origin** as its environment URL. The workflow compares each successful non-production deployment with `DOCS_PRODUCTION_ORIGIN`. It reads the published README without checking out deployment code and uses no preview credentials.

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
