# GAR retention full dry-run

The retention job is a **full, read-only tag cleanup dry-run**. It uses Deno
and the GAR REST API to enumerate every configured package, version and tag,
then evaluates the configured rules. It never calls `tags.delete`, changes a
repository cleanup policy, or deletes a version.

## Configuration

[`gar-retention.yaml`](./gar-retention.yaml) contains the repository allowlist
and ordered rules. A rule can configure:

- `include_tag_patterns` and `exclude_tag_patterns` for tag matching;
- `older_than_days`, based on the GAR version `createTime`;
- `keep_latest_per_stream`, where a stream is branch/profile/platform;
- `keep_tag_patterns` for formal releases and other protected aliases;
- `delete_aliases: group`, which reports the complete verified build/describe
  alias group rather than removing only one alias.

Keep and safety checks win over deletion matches. A candidate must have an
exact build/describe pair with no extra alias, be older than the rule threshold,
and not be among the newest configured groups for any of its streams. The job
only reports candidates; `delete_requests_sent` is always `0`.

## Action report

The `GAR retention inventory` workflow produces three report sections in the
Action Summary:

1. total counts for repositories, packages, versions, tags, groups and
   candidate tags;
2. one row per package with candidate and keep counts;
3. expandable tag-level details showing the first configured set of tags that
   would be deleted, together with its digest, rule, build and creation time;
   the complete detail set is in the artifact.

The complete JSON report is also uploaded as the short-lived
`gar-retention-dry-run-<run_id>` artifact, so a large full scan does not depend
on the Summary page's rendering limit.

Execution settings are deliberately outside the policy file. The workflow sets
`GAR_RETENTION_WORKERS` for request concurrency and
`GAR_RETENTION_SUMMARY_MAX_TAG_DETAILS` for the amount of tag detail rendered
in the Summary. They can also be supplied as `--workers` and
`--summary-max-tag-details` when running locally.

## Run locally

With GAR Reader access and Deno 2.8.3:

```bash
deno check .github/scripts/gar_retention_inventory.ts
deno test --allow-read .github/scripts/test_gar_retention_inventory.ts
deno run --allow-net --allow-env --allow-read --allow-run=gcloud \
  .github/scripts/gar_retention_inventory.ts --summary
```

Use `--check-config` for offline validation. Use `--render-summary REPORT`
to render a saved JSON report as GitHub-style Markdown.

The workflow uses the dedicated WIF identity with GAR Reader access only. A
future execution mode would require a separately approved identity with
`artifactregistry.tags.delete`; the current workflow has no such permission.
