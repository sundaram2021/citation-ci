# Citation CI

Citation CI catches broken doc links, redirects that lose the destination, and missing anchors on preview deployments before you merge. It compares production with a preview using published GitHub Markdown or MDX links, CSV or TXT inventories, or automatically discovered sitemap pages and static HTML anchors. For links discovered in a guide, the report points to the source file and line.

## Automatically discover sitemap pages

For a public documentation site with a sitemap, discovery needs no repository token or manually maintained inventory:

```sh
npm run check -- --production https://docs.example.com \
  --preview https://preview.example.com --auto-discover
```

The Action accepts the same configuration:

```yaml
- uses: sundaram2021/citation-ci@v1
  with:
    production: https://docs.example.com
    preview: ${{ env.PREVIEW_URL }}
    auto-discover: 'true'
    mode: enforce
```

Automatic discovery reads `robots.txt` sitemap directives, or falls back to `/sitemap.xml` when no directive yields a usable same-origin sitemap URL, including when every declared sitemap is stale, unreachable, or lists no eligible pages. It follows nested sitemap indexes, accepts gzip sitemap bodies, keeps only URLs on the configured production origin, and deduplicates exact normalized URLs. The default `headings` anchor mode adds static IDs on semantic headings and their descendants. `all` adds any non-empty element ID and legacy named anchor. `none` checks only sitemap pages. JavaScript-generated anchors are not discovered.

Path filters match the URL pathname only. `*` matches any sequence, including `/`; includes are an allowlist when supplied, and excludes take precedence. Queries are preserved and are not matched by these filters. At most 50 include and exclude patterns may be supplied together, and each pattern is limited to 256 characters. Defaults cap discovery at 1,000 pages, 200 anchors per page, 100,000 total anchors, 1,000 sitemap documents, a nesting depth of 10, four concurrent requests, a 10-second request timeout, and a five-minute discovery deadline. `robots.txt` parsing stops after 10,000 lines. Each sitemap response is limited to 8 MiB, with gzip expansion separately limited to 16 MiB; XML nesting is limited to 256 elements, and each document retains at most 10,000 locations. Individual URLs are capped at 8,192 characters and generated anchors at 2,048 characters. The retained page URLs, cached index links, and full generated anchor-target URLs are each limited to 8 MiB. Reaching a discovery limit marks coverage partial. The document cap counts distinct parsed sitemaps: a sitemap reached through a redirect is parsed once, and redirects to an already parsed sitemap are not requested again. Queued sitemap URLs and request attempts, including redirect aliases, are each capped at twice that number, so an alias cannot crowd a distinct sitemap out of discovery. Queued entries are resolved within that request budget before the document cap stops traversal. At most 50 discovery warnings are retained, and each is truncated to 512 characters. Options include `--include-path`, `--exclude-path`, `--max-pages`, `--max-anchors-per-page`, `--max-depth`, `--concurrency` (1–16), `--request-timeout`, and `--discovery-timeout`; repeat the path options to supply several patterns.

Discovery rejects cross-origin sitemap entries and redirects, and reports partial coverage. In enforce mode, partial discovery fails closed. In report mode, the Action can pass after a completed comparison, but the job summary reports partial coverage and `discovery-complete` remains `false`. If no usable sitemap or eligible page is found, discovery fails rather than reporting a complete scan. This first automatic-discovery implementation does not yet crawl HTML when a site has no usable sitemap. It discovers published production pages and anchors, not external citations; GitHub-wide reference search and persistent JSON inventories are not part of this release.

### Bounded discovery validation

A local Node 24 fixture used nested sitemap indexes, two heading anchors per page, and identical production and preview pages. With 100 pages, automatic mode compared 300 targets in 458 ms and sampled 118,400 KiB peak RSS; the explicit-inventory run took 445 ms and sampled 119,636 KiB. Automatic mode made 104 production and 100 preview requests, compared with 100 per origin for the explicit inventory. With 1,000 pages, both modes compared 3,000 targets. Automatic mode took 1,495 ms and sampled 207,100 KiB; the explicit inventory took 1,308 ms and sampled 208,044 KiB. Automatic mode made 1,004 production and 1,000 preview requests, compared with 1,000 per origin for the explicit inventory. All fixture comparisons passed. RSS was sampled from the CLI process at 5 ms intervals; these local measurements are not runtime guarantees.

A low-rate live sample read the [MDN robots.txt](https://developer.mozilla.org/robots.txt) and [sitemap index](https://developer.mozilla.org/sitemap.xml), then inspected three `/en-US/docs/*` pages. The requests were serial with at least 250 ms between them. The run made six GET requests and found 18 heading anchors; all three sampled pages returned HTTP 200. Coverage was partial by design because the run capped sitemap documents at two and pages at three. This was a discovery smoke test, not a live production-versus-preview regression test.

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
