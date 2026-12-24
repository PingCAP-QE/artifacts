# GAR retention tag cleanup

The retention job uses Deno and the GAR REST API to enumerate every configured
package, version and tag, then evaluates the configured rules. **Scheduled and manual
runs both follow `mode` in [gar-retention.yaml](./gar-retention.yaml).**
The daily schedule runs at 00:00 Asia/Shanghai (16:00 UTC). With `mode: execute`,
both triggers delete eligible tags. Set `mode: dry_run` on main to preview
future runs without sending DELETE requests. Missing or invalid modes fail
validation before authentication. Manual dispatch takes no inputs.

The script deletes individual tags only. It never changes repository cleanup
policies or deletes versions, images or packages.

## Configuration

[`gar-retention.yaml`](./gar-retention.yaml) contains the shared `project` and
`location` and ordered rules. The scan scope is the deduplicated union of all
rules' `repositories` lists in that project and location; no separate top-level
repository list is needed. Each rule selects repository names by exact match
(for example, `hub`), without a location prefix or regular expressions. The
current rules scan `hub`, `hub-enterprise` and `tidbx`. A rule can configure:

- `include_tag_patterns` to select tags for age-based cleanup;
- `older_than_days`, based on the GAR version `createTime`;
- `keep_tag_patterns` for formal releases and other protected aliases.

The first matching include rule supplies a tag's age threshold. Before selecting
any candidates, the script checks all tags in the package against keep patterns
from every rule covering that repository and package. A keep match protects the
entire digest and all its aliases, even if the kept tag does not match an include
rule. This protects exact deployment tags on the current branch build. Protection
does not extend to other digests, packages or repositories.

Overlapping rules share keep protection; include thresholds are not combined.
If multiple includes match, YAML rule order determines the chosen threshold.
The current three rules have disjoint repository or package scopes.

Tags outside the include patterns remain untouched. On an unprotected digest,
each tag is selected independently by include pattern and age; deletion of one
tag does not imply deletion of other aliases. No build-tag parser, alias pairing,
or latest-build count is involved.

Age is measured from the version's GAR `createTime`, not the tag's creation,
last pull, or last retag time. Missing or invalid version metadata is skipped.
The configured release keep pattern protects version refs (including prereleases
and ref-plus-SHA tags), while allowing git-describe build tags to be selected.
Before deleting, the job completes inventory for all packages, then dispatches
candidates through a global worker pool in round-robin package order. Large
packages can use multiple workers and smaller packages do not wait for an entire
large package to finish. Before each deletion, a worker reads fresh version
metadata and all current aliases of the target digest (with pagination) in
parallel, waits for both, then reads the individual tag's current target. It
re-evaluates policy, age and keep protection with these fresh values. A moved,
missing or newly protected tag is skipped. A read or DELETE error
stops starting further deletions in that package, records the failure, and fails
the run after publishing its report. Workers recheck the package failure flag
before the final target read and before DELETE; already-issued DELETE requests
may still complete. Other packages continue independently.
A DELETE returning 404 is counted as a concurrent disappearance, not a deletion.
Saved reports are for inspection only and cannot be supplied as execution input.
Dry-run sends no DELETE requests; `delete_requests_sent` remains `0`.

### Repository-specific rules

All current rules use a 30-day version-age threshold.

| Rule | Repositories and packages | Historical build tags |
|---|---|---|
| `classic-kernel-builds` | `hub`, `hub-enterprise`; all packages | Unprofiled, enterprise and failpoint ref-plus-SHA and git-describe tags |
| `tidbx-nextgen-builds` | `tidbx`; excludes the `pingcap/tiproxy/` namespace | Both `nextgen` and `next-gen`, whether appended as a profile suffix or already present in the ref/version |
| `tidbx-tiproxy-builds` | `tidbx`; `pingcap/tiproxy/image` and `pingcap/tiproxy/package` | Unprofiled ref-plus-SHA and git-describe tags, including calendar versions |

The build script does not append another nextgen profile suffix when the base
tag already contains `nextgen`. For example, both
`master-abcdef1-nextgen_linux_amd64` and
`release-nextgen-202611-abcdef1_linux_amd64` are historical build tags.
Version tags can likewise be `v26.3.1-2-gabcdef1-next-gen` or
`v8.5.4-nextgen.202611.1-2-gabcdef1`.

TiProxy is built with the `release` profile, even for nextgen delivery, as
specified by `packages.yaml.tmpl` and `delivery.yaml`. Its historical tags can
therefore be `main-abcdef1` or `v26.3.1-2-gabcdef1`, without a profile suffix.
Its separate rule prevents that exception from selecting unprofiled builds in
other packages. Release refs (including ref-plus-SHA aliases) remain protected.

Both tidbx rules explicitly keep floating release branch tags with a six-digit
month (`release-nextgen-202611`), a legacy eight-digit date
(`release-nextgen-20251023`), or a hotfix version and date
(`release-nextgen-26.3.9-20261207`). The `next-gen` spelling and platform suffixes
are supported too. These numeric dates otherwise look like short SHAs.
Appending a commit SHA, for example `release-nextgen-26.3.9-20261207-029f8b6`,
selects a historical build only once its version reaches the age threshold and
no keep alias protects that digest.
A floating branch tag protects all aliases on its digest. For example, if
`release-nextgen-26.3.9-20261207`,
`release-nextgen-26.3.9-20261207-029f8b6` and
`v26.3.9-1-g029f8b66fb-nextgen` point to the same digest, all three are preserved
regardless of age. When the branch tag moves to a new digest, aliases left on
the old digest can become candidates if no other keep alias protects it.
Nextgen release branches use these nextgen-specific names, not classic
`release-X.Y` or `release-X.Y-beta.N` branch names.

## Action report

The `GAR retention inventory` workflow produces a conclusion-first Action
Summary:

1. the mode, initial candidate count, actual deleted/skipped/failed counts in
   execution mode, inventory errors, and the number of DELETE requests sent;
2. a decision table separating all scanned tags, tags outside the configured
   include rules, matched tags, candidates and kept tags;
3. a package table containing only packages with candidates, while packages with
   zero candidates are collapsed below it;
4. expandable tag-level details showing the first configured set of candidate
   tags, together with their digest, rule, version creation time and action.

The summary explicitly distinguishes **tags** from **versions**. A candidate
tag is one old, unprotected tag; it is not a version deletion. Multiple tags
can point to one version. `versions_losing_all_tags` counts candidate versions
whose every current tag is a candidate, while
`candidate_versions_retaining_tags` counts candidate versions that still have
at least one other tag. The full JSON artifact retains the raw skip-reason
breakdown (`protected_tag`, `protected_digest`, `too_new` and
`no_matching_policy`) and every candidate detail.

The complete JSON report is also uploaded as the short-lived
`gar-retention-<run_id>` artifact. Both the JSON report and the Action Summary
show the effective mode. Summary and artifact publication
also run after a scan/execution failure when a report was produced. Version-impact
counts describe the initial plan, not a post-deletion inventory. Each tag's
`action` records whether it was deleted, skipped, failed or not attempted.

Concurrency, time limits and report size stay outside the policy file. The workflow sets
`GAR_RETENTION_WORKERS` for package inventory concurrency per repository,
`GAR_RETENTION_DELETE_WORKERS` for global tag deletion concurrency,
`GAR_RETENTION_EXECUTION_SECONDS` for a shared deletion time budget, and
`GAR_RETENTION_SUMMARY_MAX_TAG_DETAILS` for the amount of tag detail rendered
in the Summary. The corresponding local flags are `--workers`, `--delete-workers`
and `--summary-max-tag-details`. Deletion defaults to 32 workers, accepts 1–64,
and is shared across all repositories/packages. Each worker issues at most two
simultaneous requests during the independent preflight reads, then reads the
tag target and sends DELETE sequentially. Thus execution has at most twice the
configured worker count in flight, rather than multiplying concurrency by the
number of repositories or packages. The JSON report records inventory/execution
seconds, deletion workers and successful deletions per second; the Action Summary
also shows the throughput. The time budget can be supplied
as `--execution-seconds` (default 2400, maximum 3000). The workflow allows 60
minutes and obtains a one-hour token; it stops starting deletions after 40
minutes to leave time for report generation and publication. Tags
left over are marked `deferred_execution_deadline`, counted in `deferred_tags`
(and skipped), and re-inventoried by the next run. This permits a large initial
backlog to make progress without relying on a hard job timeout.

### Offline performance comparison

The fixture benchmark simulates 2 ms network latency per request for balanced
and uneven package sizes. It sends the same number of mocked HTTP requests and
checks successful deletion counts in both implementations, reporting the median
of three runs. It requires no network permission and performs no live deletes:

```bash
git show BASE:.github/scripts/gar_retention_inventory.ts > /tmp/gar-retention-baseline.ts
deno run --allow-read .github/scripts/gar_retention_inventory_bench.ts \
  /tmp/gar-retention-baseline.ts
```

Replace `BASE` with the revision to compare. These simulated results demonstrate
concurrency and tail-latency behavior, not a promised production speedup. Actual
throughput depends on GAR latency, quotas and the remaining package distribution;
use the recorded performance metrics to tune the worker count.

## Run locally

With GAR Reader access and the workflow's Deno version:

```bash
deno check .github/scripts/gar_retention_inventory.ts
deno test --allow-read --allow-env=LOG_TOKENS,LOG_STREAM .github/scripts/
deno run --allow-net --allow-env --allow-read --allow-run=gcloud \
  .github/scripts/gar_retention_inventory.ts --dry-run --summary
```

Use `--check-config` for offline validation. Use `--render-summary REPORT`
to render a saved JSON report as GitHub-style Markdown.

Local runs default to preview even when the policy allows deletion. Use
`--dry-run` to request a preview explicitly. The workflow passes
`--use-config-mode` to follow the checked-out policy. Local `--execute` requires
`mode: execute` and fails with `mode: dry_run`. These flags are mutually exclusive.

The workflow keeps the existing WIF provider and service account variable
`GAR_RETENTION_READER_SERVICE_ACCOUNT` for compatibility. That account needs its
existing Reader access plus a custom role containing only
`artifactregistry.tags.delete` on `us/hub`, `us/hub-enterprise` and `us/tidbx`.
The role was created with `gcloud` and granted to this account on all three
repositories on 2026-12-11. The companion
[ee-infra change](https://github.com/PingCAP-QE/ee-infra/pull/226) retains those
repository memberships in Terraform and documents the inline `gcloud` commands.
The custom role is managed out of band; no role-definition YAML file is needed.
Missing WIF/account variables fail the workflow instead of silently skipping it.
No version, image or package delete permission is required or granted.

## Interaction with Terraform cleanup policies

The reviewed source is the sibling `PingCAP-QE/ee-infra` repository under
`terraform/gcp/pingcap-testing-account/modules/artifact-registry/`. This is a
source review, not confirmation of the deployed repository settings.

| Repository | Terraform retention | Script scope |
|---|---|---|
| `hub`, `hub-enterprise` | Keep tagged versions; delete untagged versions older than 1 day | Evaluate historical tags on versions at least 30 days old |
| `tidbx` | Keep tagged versions; delete untagged versions older than 1 day | Evaluate nextgen and TiProxy historical tags on versions at least 30 days old |
| `internal`, `serverless` | Keep tagged versions; delete untagged versions older than 1 day | Not scanned; no configured rule |
| `dev` | Keep tagged versions younger than 30 days; delete tagged versions older than 30 days and untagged versions older than 1 day | Not scanned; no configured rule |
| `hotfix` | Delete versions with `release-` tags older than 30 days; delete untagged versions older than 1 day | Not scanned; no configured rule |

For `hub`, `hub-enterprise` and `tidbx`, tag-only cleanup and Terraform's native cleanup
complement each other: removing a tag leaves the version and all other tags in
place. Any remaining tag keeps the version tagged and protected by Terraform.
Removing the last tag makes the version eligible for native untagged cleanup.

Important operational limits:

- The Terraform `1d` threshold is version age, not a one-day grace period after
  untagging. A 30-day-old version can be removed in the next cleanup run after
  losing its last tag. Cleanup runs periodically, approximately within a day.
- Digest-pinned consumers are not tags and do not protect a version from native
  cleanup. Needed digests require a persistent tag that does not get selected.
- A recent tag on an old version inherits the old version age. Neither this
  script nor the native policy measures time since that tag was added.
- Any remaining alias keeps a version tagged, even if other historical aliases
  are removed. The report counts this situation; it does not promise storage
  reclamation. Include patterns cover classic profiles in `hub` and
  `hub-enterprise`, and nextgen profiles plus the TiProxy exception in `tidbx`;
  other profiles and unmatched refs remain untouched. When a remaining alias
  matches a keep pattern, all aliases of that digest are protected by the script.
- Tag classification is based on configured name patterns. An arbitrary floating
  branch tag ending in a SHA-like suffix (for example, `feature-abcdef1`) is
  indistinguishable from a historical build tag by name alone; any such aliases
  that must survive need explicit keep patterns.
- Docker images referenced by a parent manifest are retained by native cleanup.
  After the parent is deleted, eligible children can be removed in a later run.
- The script's keep patterns cannot override Terraform's tagged-version delete
  rules in `dev` or `hotfix`; extending the script's policy scope there requires
  reviewing those native rules too. Native rules delete versions, not individual
  tags: in `hotfix`, a version sharing both a `release-` alias and a released
  `v...` alias can match the branch-delete rule and lose both aliases.
- The inventory is not an atomic snapshot. Execution re-reads tag targets,
  re-lists the target digest's aliases, and re-evaluates keep protection, policy
  and age immediately before deleting. The GAR tag DELETE API has no digest/etag
  precondition, so a tag or keep alias can still move between that read and
  deletion. Mutable candidates need coordination with writers; the workflow's
  shared concurrency lock only serializes retention runs.

Native behavior is documented in Google's [cleanup policy configuration](https://docs.cloud.google.com/artifact-registry/docs/repositories/cleanup-policy)
and [cleanup policy overview](https://docs.cloud.google.com/artifact-registry/docs/repositories/cleanup-policy-overview).
