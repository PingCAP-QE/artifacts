# GAR retention inventory and tag-cleanup dry-run

This is a read-only inventory and bounded tag-cleanup dry-run tool beside the
build and delivery configuration. It makes only `GET` requests to Artifact
Registry. It never deletes versions, removes tags, or changes repository
cleanup policies.

The configured `dry_run` mode identifies a bounded weekly sample of old build
groups whose manifest/index references and current tag aliases were rechecked.
The Action summary lists the tag aliases that a later, separately approved
deletion step could remove. `delete_requests_sent` must remain `0`; the dry-run
does not need or receive GAR write permission.

## Full repository inventory

`repositories` in [`gar-retention.json`](./gar-retention.json) enumerates the
approved standard Docker/OCI repositories in the configured project. Each
repository is checked with GAR before its packages, versions and tags are
listed through all pages. Remote caches and non-Docker formats are out of scope.
To add a newly created repository, review the allowlist and grant the reader
access at that repository, not at project scope.

The report separates versions, tags, untagged versions, standard GA,
release-shaped variants, unclassified tags, screened build groups, and
packages with incomplete snapshots. Common `main`, `master` and `release-X.Y`
build aliases paired with a matching Git describe tag are screened from the
`branch_retention_days` age floor; extra aliases and the latest observed build per stream
of every detected branch are excluded. Registry timestamps are an age signal,
not proof of build or release provenance.

All discovered packages are inventoried on each run. A rotating weekly sample
of at most `samples_per_repository` screened groups receives manifest digest,
index-membership and fresh tag checks. The sample is a bounded dry-run plan,
not an execution request or a complete deletion list. A candidate group is
listed only when each reviewed digest has the expected build/describe alias pair
and no extra alias. Formal release tags, floating aliases, incomplete snapshots,
unverified dependencies and the latest build of every detected branch stream
remain excluded.
The tool does not infer that a digest is unreferenced, attest release history,
or calculate reclaimable bytes. Incomplete snapshots are reported without
screening that package. Detailed sample identifiers are local-only.

## Run locally

With the necessary GAR reader access, log in with `gcloud` and run from the
repository root:

```bash
python3 -B .github/scripts/gar_retention_inventory.py --summary
python3 -B -m unittest discover -s .github/scripts -p 'test_gar_retention_inventory.py' -v
```

Omit `--summary` only in a trusted terminal to view the reviewed digests and
tags. Use `--check-config` for offline configuration validation.

## GitHub Actions

On the default branch, [**GAR retention inventory**](../.github/workflows/gar-retention-inventory.yaml)
can be triggered manually or runs at 03:17 UTC on Mondays. The cloud job runs only on the default branch
of this repository and only when both repository variables are present:

| Variable | Value |
| --- | --- |
| `GAR_RETENTION_WIF_PROVIDER` | Full Google Cloud Workload Identity Federation provider resource name |
| `GAR_RETENTION_READER_SERVICE_ACCOUNT` | Dedicated GAR read-only service account email |

Bind that service account to `roles/artifactregistry.reader` on each configured
GAR repository, and restrict WIF impersonation to this GitHub repository, the default
branch and this workflow. Do not reuse a publishing identity or provide a
service account key. The workflow uses an in-memory short-lived access token.
Until configured, runs validate the fixtures and report that live preview
was skipped. PR runs do not get GCP credentials. The hosted report shows
inventory counts plus the bounded dry-run tag plan; it does not upload a full
inventory or send any tag deletion request.
