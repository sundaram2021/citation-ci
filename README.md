# Citation CI

Citation CI catches broken doc links, redirects that lose the destination, and missing anchors on preview deployments before you merge. It compares production with the preview using links from published GitHub Markdown or MDX guides, or a CSV or TXT inventory from traffic analytics, AI citations, or support replies. For links discovered in a guide, the report points to the source file and line.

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

The PR example uses enforce mode, so regressions and inconclusive checks fail the job; make the job a required status check to block merging. The deployment-status example uses report mode and surfaces findings without blocking its deployment. Both reference the `v1` release tag. For strict pinning, replace `v1` with a full commit SHA from `main` that includes the bundled Action. The Action runs the committed Node 24 bundle without installing npm packages. For development, `npm run check` runs the TypeScript source and `npm run build` regenerates the bundle.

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
| All links are `pass`, `fixed`, or `pre-existing` | `0` | Pass | Pass |
| At least one `regression`, even if other links are `inconclusive` | `1` | Fail | Pass with findings |
| At least one `inconclusive`, no regressions | `2` | Fail | Pass with findings |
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
