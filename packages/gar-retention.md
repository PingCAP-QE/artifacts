# GAR retention preview

This is a read-only review pilot beside the build and delivery configuration.
It makes only `GET` requests to Artifact Registry. It never deletes versions,
moves tags, or changes repository cleanup policies.

## Configure the scope

Edit [`gar-retention.json`](./gar-retention.json) to set the repository, exact
image and binary OCI package paths, branch, build profile and platforms.
`retention.branch_days` is the retention floor and `pilot.min_age_days` may
only make the pilot more conservative. `retention.active_branches` protects
the newest verified build per stream, including ties; rows with uncertain
timestamps are skipped independently.
The pilot inspects at most `pilot.max_review_groups` cohorts per run.

The initial pilot examines `master/failpoint` builds of `hub/tikv/pd/image`
and `hub/tikv/pd/package`, looks back at least 90 days and inspects one build
cohort. Registry creation time is only an age screen; platform image builds
also need an old GAR build timestamp. The binary build time still needs
independent provenance.

The tool pairs an exact branch/commit tag with its matching Git describe
alias on the same digest. Anything else on a group member, including a GA
tag or a moving branch alias, excludes the group. It verifies that the OCI
index references the expected individual platforms, hashes the retrieved
manifests by digest, and re-reads the group's tag set.

`review_only` means an operator can investigate the group further. It is not
a deletion list or a storage estimate. Release and consumer evidence,
references outside the selected cohort, and binary build provenance are not
attested. No dry-run result is authorization to delete anything.

## Run locally

With the necessary GAR reader access, log in with `gcloud` and run from the
repository root:

```bash
python3 -B packages/scripts/gar_retention_preview.py --summary
python3 -B -m unittest discover -s packages/scripts -p 'test_gar_retention_preview.py' -v
```

Omit `--summary` only in a trusted terminal to view the reviewed digests and
tags. Use `--check-config` for offline configuration validation.

## GitHub Actions

On the default branch, **GAR retention preview** can be triggered manually or
runs at 03:17 UTC on Mondays. The cloud job runs only on the default branch
of this repository and only when both repository variables are present:

| Variable | Value |
| --- | --- |
| `GAR_RETENTION_WIF_PROVIDER` | Full Google Cloud Workload Identity Federation provider resource name |
| `GAR_RETENTION_READER_SERVICE_ACCOUNT` | Dedicated GAR read-only service account email |

Bind that service account to `roles/artifactregistry.reader` on the target
repository, and restrict WIF impersonation to this repository, the default
branch and this workflow. Do not reuse a publishing identity or provide a
service account key. The workflow uses an in-memory short-lived access token.
Until configured, runs validate the fixtures and report that live preview
was skipped. PR runs do not get GCP credentials. The hosted report shows
aggregate counts only; it does not upload inventory, tag or digest lists.
