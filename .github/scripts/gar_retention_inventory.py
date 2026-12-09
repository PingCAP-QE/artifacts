"""Read-only inventory and bounded GAR tag-cleanup dry-run across repositories."""

import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import subprocess
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener


DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
IDENTIFIER = re.compile(r"[a-z0-9][a-z0-9-]*")
REPOSITORY = re.compile(r"[a-z0-9][a-z0-9.-]*")
PACKAGE = re.compile(r"[a-z0-9][a-z0-9_.-]*(?:/[a-z0-9][a-z0-9_.-]*)*")
ACCEPT_MANIFEST = ", ".join((
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.docker.distribution.manifest.v2+json",
))

VERSION = r"v[0-9]+\.[0-9]+\.[0-9]+"
TAIL = r"(?:-(?P<profile>enterprise|failpoint|next-gen|nextgen))?(?:_(?P<platform>(?:linux|darwin)_(?:amd64|arm64)))?"
BUILD = re.compile(
    r"(?P<branch>main|master|release-[0-9]+\.[0-9]+(?:-beta\.[0-9]+)?)"
    r"-(?P<sha>[0-9a-f]{7,12})" + TAIL
)
DESCRIBE = re.compile(
    VERSION + r"(?:-(?:pre|(?:beta|rc)\.[0-9]+\.pre))?-[0-9]+-g(?P<sha>[0-9a-f]{7,40})" + TAIL
)
GA = re.compile(VERSION + r"(?:_(?:linux|darwin)_(?:amd64|arm64))?")
RELEASE_SHAPED = re.compile(VERSION + r"(?:[-_.].+)?")
INVENTORY_FIELDS = ("versions", "tags", "untagged", "standard_ga", "other_release_shaped", "unclassified_tagged")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def checked_inventory_config(config):
    require(type(config["schema_version"]) is int and config["schema_version"] == 2, "unsupported schema")
    require(config["mode"] in {"read_only", "dry_run"}, "only read_only or dry_run mode is supported")
    require(IDENTIFIER.fullmatch(config["project"]), "invalid GAR project")
    repos = config["repositories"]
    require(isinstance(repos, list) and 1 <= len(repos) <= 30, "invalid repository allowlist")
    coordinates = []
    for repo in repos:
        pair = repo["location"], repo["name"]
        require(IDENTIFIER.fullmatch(pair[0]) and REPOSITORY.fullmatch(pair[1]), "invalid repository coordinates")
        coordinates.append(pair)
    require(len(set(coordinates)) == len(coordinates), "duplicate repository coordinates")
    age, samples, workers = (config[k] for k in ("branch_retention_days", "samples_per_repository", "workers"))
    require(all(type(n) is int for n in (age, samples, workers)), "inventory limits must be integers")
    require(30 <= age <= 3660, "invalid review age")
    require(1 <= samples <= 10 and 1 <= workers <= 12, "out of range sample or concurrency limit")
    return config


def time_or_none(value):
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed if parsed.tzinfo is not None else None
    except (AttributeError, ValueError):
        return None


def one_per_key(rows):
    result = {}
    for key, value in rows:
        require(key not in result, "duplicate registry inventory entry")
        result[key] = value
    return result


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Do not forward an Authorization header to a redirect target.
        return None


class GAR:
    def __init__(self, config, token, repository, opener=None):
        checked_inventory_config(config)
        require(repository in config["repositories"], "repository is outside the configured scope")
        require(token and not any(c.isspace() for c in token), "invalid or missing GAR access token")
        project, location, name = config["project"], repository["location"], repository["name"]
        self.api = (
            f"https://artifactregistry.googleapis.com/v1/projects/{project}/locations/{location}/repositories/{name}"
        )
        self.registry = f"https://{location}-docker.pkg.dev/v2/{project}/{name}"
        self.packages = set()
        self.token = token
        self.opener = opener if opener is not None else build_opener(NoRedirect()).open

    def get(self, url, accept):
        request = Request(url, method="GET", headers={"Authorization": f"Bearer {self.token}", "Accept": accept})
        with self.opener(request, timeout=20) as response:
            data = response.read(16 * 1024 * 1024 + 1)
        require(len(data) <= 16 * 1024 * 1024, "GAR response exceeds read limit")
        return data

    def pages(self, package, kind):
        if kind == "packages" and package is None:
            base = f"{self.api}/packages"
        else:
            require(package in self.packages and kind in {"tags", "versions"}, "invalid inventory scope")
            base = f"{self.api}/packages/{quote(package, safe='')}/{kind}"
        fields = {"packages": "name", "versions": "name,createTime,metadata", "tags": "name,version"}
        token, seen = None, set()
        for _ in range(100):
            query = {"pageSize": 1000, "fields": f"nextPageToken,{kind}({fields[kind]})"}
            if token:
                query["pageToken"] = token
            page = json.loads(self.get(f"{base}?{urlencode(query)}", "application/json"))
            yield from page.get(kind, [])
            token = page.get("nextPageToken")
            if not token:
                return
            require(token not in seen, "repeated GAR page token")
            seen.add(token)
        raise ValueError("GAR pagination exceeds the inventory limit")

    def discover_packages(self):
        repository = json.loads(self.get(f"{self.api}?fields=format,mode", "application/json"))
        require(repository.get("format") == "DOCKER" and repository.get("mode") == "STANDARD_REPOSITORY",
                "configured scope is not a standard Docker repository")
        packages = [unquote(row["name"].rsplit("/packages/", 1)[-1]) for row in self.pages(None, "packages")]
        require(len(packages) == len(set(packages)) and all(PACKAGE.fullmatch(pkg) for pkg in packages),
                "invalid or duplicate GAR package")
        self.packages = set(packages)
        return sorted(packages)

    def list_versions(self, package):
        return one_per_key((row["name"].rsplit("/", 1)[-1], row) for row in self.pages(package, "versions"))

    def list_tags(self, package):
        return one_per_key(
            (unquote(row["name"].rsplit("/", 1)[-1]), row["version"].rsplit("/", 1)[-1])
            for row in self.pages(package, "tags")
        )

    def get_manifest(self, package, digest):
        require(package in self.packages and DIGEST.fullmatch(digest), "invalid manifest scope")
        return self.get(f"{self.registry}/{package}/manifests/{digest}", ACCEPT_MANIFEST)


def verified_manifest(client, row):
    raw = client.get_manifest(row["package"], row["digest"])
    require("sha256:" + hashlib.sha256(raw).hexdigest() == row["digest"], "manifest digest mismatch")
    parsed = json.loads(raw)
    require(parsed.get("schemaVersion") == 2, "unsupported manifest schema")
    return parsed, len(raw)


def access_token():
    configured = os.environ.get("GAR_RETENTION_ACCESS_TOKEN")
    if configured:
        return configured
    result = subprocess.run(
        ["gcloud", "auth", "print-access-token", "--quiet"], capture_output=True, text=True, timeout=25,
    )
    require(result.returncode == 0, "could not obtain a gcloud access token")
    return result.stdout.strip()


def versions_and_tags(client, package):
    versions, tags = client.list_versions(package), client.list_tags(package)
    if not set(tags.values()) <= versions.keys():
        # A writer can publish between calls. Refresh versions once, but do not
        # screen this package if any alias still lacks a matching version.
        versions = client.list_versions(package)
    return versions, tags


def tag_indexes(tags):
    by_digest = defaultdict(list)
    for tag, digest in tags.items():
        by_digest[digest].append(tag)
    return by_digest


def matches_companion(match, tag, aliases):
    if len(aliases) != 2:
        return False
    other = next(alias for alias in aliases if alias != tag)
    companion = DESCRIBE.fullmatch(other)
    return bool(companion and companion["sha"].startswith(match["sha"])
                and companion["platform"] == match["platform"] and companion["profile"] == match["profile"])


def weekly_rank(now, *parts):
    week = now.strftime("%G-%V")
    return hashlib.sha256("\0".join((week, *parts)).encode()).digest()


def scan_package(client, package, now, min_age_days):
    versions, tags = versions_and_tags(client, package)
    reverse = tag_indexes(tags)
    counts = dict.fromkeys(INVENTORY_FIELDS, 0)
    counts.update(versions=len(versions), tags=len(tags))
    result = {"inventory": counts, "incomplete": False, "screened_groups": 0, "sample": None}
    if not all(DIGEST.fullmatch(digest) for digest in versions) or not reverse.keys() <= versions.keys():
        result["incomplete"] = True
        return result

    counts["untagged"] = len(versions) - len(reverse)
    grouped, newest = defaultdict(list), {}
    for digest, aliases in reverse.items():
        entry = versions[digest]
        created = time_or_none(entry.get("createTime"))
        build_time = time_or_none(entry.get("metadata", {}).get("buildTime"))
        observed = max(created, build_time) if created and build_time else created
        build_tags = [(tag, m) for tag in aliases if (m := BUILD.fullmatch(tag))]
        recognized = False
        for tag, match in build_tags:
            branch, commit = match["branch"], match["sha"]
            profile, platform = match["profile"] or "community", match["platform"] or "unsuffixed"
            stream = branch, profile, platform
            if observed is not None:
                newest[stream] = max(newest.get(stream, observed), observed)
            exact = matches_companion(match, tag, aliases)
            recognized |= exact
            grouped[branch, profile, commit].append({
                "package": package, "platform": platform, "digest": digest, "tags": sorted(aliases),
                "observed": observed, "stream": stream, "exact": exact,
            })
        if any(GA.fullmatch(tag) for tag in aliases):
            counts["standard_ga"] += 1
        elif any(RELEASE_SHAPED.fullmatch(tag) and not DESCRIBE.fullmatch(tag) for tag in aliases):
            counts["other_release_shaped"] += 1
        elif not recognized:
            counts["unclassified_tagged"] += 1

    cutoff = now - timedelta(days=min_age_days)
    for (branch, profile, commit), entries in grouped.items():
        if len({row["platform"] for row in entries}) != len(entries):
            continue
        # Protect the latest observed version of *every* detected branch stream.
        if any(not row["exact"] or not row["observed"] or row["observed"] >= cutoff
               or row["observed"] == newest[row["stream"]] for row in entries):
            continue
        result["screened_groups"] += 1
        rank = weekly_rank(now, package, branch, profile, commit)
        if result["sample"] is None or rank < result["sample"]["rank"]:
            result["sample"] = {
                "rank": rank, "package": package, "branch": branch, "profile": profile, "build": commit,
                "versions": [{key: row[key] for key in ("package", "platform", "digest", "tags")} for row in entries],
            }
    return result


def review_sample(client, sample):
    versions = sample["versions"]
    records = {row["digest"]: verified_manifest(client, row) for row in versions}
    index_children = {}
    for digest, (raw, _) in records.items():
        if "manifests" in raw:
            index_children[digest] = raw["manifests"]

    for index, children in index_children.items():
        others = {r["digest"]: r["platform"] for r in versions if r["digest"] != index}
        actual = {}
        for child in children:
            platform = child.get("platform", {})
            d = child.get("digest")
            if d in actual or d not in others or d in index_children or child.get("size") != records[d][1]:
                return "index_membership_unverified"
            actual[d] = platform.get("os", "") + "_" + platform.get("architecture", "")
        if not actual or actual != others:
            return "index_membership_unverified"
    tags = tag_indexes(client.list_tags(sample["package"]))
    if any(sorted(tags[row["digest"]]) != row["tags"] for row in versions):
        return "inventory_changed"
    return "review_only"


def dry_run_plan(sample):
    """Return only verified tag aliases that a future delete run could remove.

    A reviewed sample is eligible only when every digest has exactly the
    expected build/describe alias pair.  That is enforced by scan_package's
    ``exact`` check before a sample is created and by review_sample's fresh tag
    snapshot check.  This function deliberately emits tags, not digests: the
    next stage is still a report-only plan and never sends a DELETE request.
    """
    tags = sorted({tag for version in sample["versions"] for tag in version["tags"]})
    require(tags and all(BUILD.fullmatch(tag) or DESCRIBE.fullmatch(tag) for tag in tags),
            "dry-run sample contains an unrecognized tag")
    return {
        "package": sample["package"],
        "branch": sample["branch"],
        "profile": sample["profile"],
        "build": sample["build"],
        "candidate_tags": tags,
        "candidate_tag_count": len(tags),
        "action": "would_remove_tag",
    }


def dry_run_summary(samples):
    candidates = [dry_run_plan(sample) for sample in samples]
    return {
        "candidate_groups": len(candidates),
        "candidate_tags": sum(row["candidate_tag_count"] for row in candidates),
        "candidates": candidates,
        "delete_requests_sent": 0,
    }


def scan(config, token, now, gar_factory=GAR):
    options = checked_inventory_config(config)
    reports = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=options["workers"]) as pool:
        repos = {}
        for repo in options["repositories"]:
            key = f'{repo["location"]}/{repo["name"]}'
            client = gar_factory(config, token, repository=repo)
            packages = client.discover_packages()
            jobs = {p: pool.submit(scan_package, client, p, now, options["branch_retention_days"]) for p in packages}
            repos[key] = client, jobs
        for key, (client, jobs) in repos.items():
            totals = Counter(dict.fromkeys(INVENTORY_FIELDS, 0))
            incomplete, screened = 0, 0
            samples = []
            for future in jobs.values():
                report = future.result()
                totals.update(report["inventory"])
                incomplete += report["incomplete"]
                screened += report["screened_groups"]
                if report["sample"]:
                    samples.append(report["sample"])
            reviewed, rejected = [], Counter()
            for sample in sorted(samples, key=lambda row: row["rank"])[:options["samples_per_repository"]]:
                try:
                    decision = review_sample(client, sample)
                except HTTPError as error:
                    if error.code != 404:
                        raise
                    decision = "manifest_missing"
                if decision != "review_only":
                    rejected[decision] += 1
                    continue
                reviewed.append({**{k: v for k, v in sample.items() if k != "rank"}, "decision": decision})
            report = {
                "packages": len(jobs), "packages_with_incomplete_snapshots": incomplete,
                "inventory": dict(totals), "screened_groups": screened,
                "reviewed_samples": len(reviewed), "skipped_samples": dict(rejected), "samples": reviewed,
            }
            if options["mode"] == "dry_run":
                report["dry_run"] = dry_run_summary(reviewed)
            reports[key] = report
    limitations = ["age_based_on_registry_metadata", "no_reclaimable_bytes_estimate"]
    if options["mode"] == "dry_run":
        limitations.extend(("bounded_review_sample", "no_tag_delete_requests"))
    else:
        limitations.append("not_a_deletion_list")
    return {
        "mode": options["mode"], "observed_at": now.isoformat(), "repositories": reports,
        "limitations": limitations,
    }


def inventory_summary(report):
    return {
        **report,
        "repositories": {key: {k: v for k, v in repo.items() if k != "samples"}
                         for key, repo in report["repositories"].items()},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    path = Path(__file__).resolve().parents[2] / "packages" / "gar-retention.json"
    parser.add_argument("--config", type=Path, default=path)
    parser.add_argument("--check-config", action="store_true")
    parser.add_argument("--summary", action="store_true")
    args = parser.parse_args()
    try:
        config = json.loads(args.config.read_text(encoding="utf-8"))
        checked_inventory_config(config)
        if args.check_config:
            print("Full GAR inventory configuration is valid (read-only/dry-run; no tag deletion).")
            return
        report = scan(config, access_token(), datetime.now(timezone.utc))
    except URLError as error:
        parser.exit(2, f"GAR read failed ({getattr(error, 'code', 'transport error')}); no report generated.\n")
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        # The default CI summary must not expose package/tag/digest details in exceptions.
        parser.exit(2, "GAR inventory failed validation or could not be read; no report generated.\n")
    print(json.dumps(inventory_summary(report) if args.summary else report, indent=2))


if __name__ == "__main__":
    main()
