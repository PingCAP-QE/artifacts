"""Read-only review of Google Artifact Registry build cohorts."""

import argparse
import hashlib
import json
import os
import re
import subprocess
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import URLError
from urllib.parse import quote, unquote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener


DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
IDENTIFIER = re.compile(r"[a-z0-9][a-z0-9-]*")
REPOSITORY = re.compile(r"[a-z0-9][a-z0-9.-]*")
PACKAGE = re.compile(r"[a-z0-9][a-z0-9_.-]*(?:/[a-z0-9][a-z0-9_.-]*)*")
BRANCH = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._/-]*")
ACCEPT_MANIFEST = ", ".join((
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.docker.distribution.manifest.v2+json",
))
REVIEW_LIMITATIONS = (
    "release_and_consumer_evidence_pending",
    "retained_dependency_graph_not_complete",
    "binary_build_age_uses_registry_creation",
)


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def checked_config(config):
    require(type(config["schema_version"]) is int and config["schema_version"] == 1, "unsupported schema")
    require(config["mode"] == "read_only", "only read_only mode is supported")
    registry = config["registry"]
    for key in ("project", "location"):
        require(IDENTIFIER.fullmatch(registry[key]), f"invalid registry {key}")
    require(REPOSITORY.fullmatch(registry["repository"]), "invalid registry repository")
    for key in ("image_package", "binary_package"):
        require(PACKAGE.fullmatch(registry[key]), f"invalid registry {key}")
    require(registry["image_package"] != registry["binary_package"], "the two packages must differ")
    require(BRANCH.fullmatch(config["branch"]), "invalid branch")
    require(IDENTIFIER.fullmatch(config["profile"]), "invalid profile")
    platforms = config["platforms"]
    require(
        isinstance(platforms, list) and platforms and len(set(platforms)) == len(platforms)
        and all(re.fullmatch(r"linux_(?:amd64|arm64)", p) for p in platforms),
        "invalid or duplicate pilot platform",
    )
    retention, pilot = config["retention"], config["pilot"]
    branches = retention["active_branches"]
    require(isinstance(branches, list) and all(BRANCH.fullmatch(b) for b in branches), "invalid active branches")
    days, minimum, limit = retention["branch_days"], pilot["min_age_days"], pilot["max_review_groups"]
    require(all(type(v) is int for v in (days, minimum, limit)), "age and group limits must be integers")
    require(30 <= days <= minimum <= 3660 and 1 <= limit <= 10, "pilot age or group limit out of range")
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
        # Never forward the Authorization header to another location.
        return None


class GAR:
    def __init__(self, config, token, opener=None, repository=None):
        require(token and not any(c.isspace() for c in token), "invalid or missing GAR access token")
        registry = checked_config(config)["registry"]
        p, loc, repo = (registry[k] for k in ("project", "location", "repository"))
        if repository is not None:
            loc, repo = repository["location"], repository["name"]
            require(IDENTIFIER.fullmatch(loc) and REPOSITORY.fullmatch(repo), "invalid repository coordinates")
        self.api = f"https://artifactregistry.googleapis.com/v1/projects/{p}/locations/{loc}/repositories/{repo}"
        self.registry = f"https://{loc}-docker.pkg.dev/v2/{p}/{repo}"
        self.packages = ({registry[k] for k in ("image_package", "binary_package")}
                         if repository is None else set())
        self.token = token
        self.opener = opener if opener is not None else build_opener(NoRedirect()).open

    def get(self, url, accept):
        req = Request(url, method="GET", headers={"Authorization": f"Bearer {self.token}", "Accept": accept})
        with self.opener(req, timeout=20) as response:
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
        raise ValueError("GAR pagination exceeds pilot limit")

    def discover_packages(self):
        repository = json.loads(self.get(f"{self.api}?fields=format,mode", "application/json"))
        require(repository.get("format") == "DOCKER" and repository.get("mode") == "STANDARD_REPOSITORY",
                "configured scope is not a standard Docker repository")
        packages = [unquote(r["name"].rsplit("/packages/", 1)[-1]) for r in self.pages(None, "packages")]
        require(len(packages) == len(set(packages)) and all(PACKAGE.fullmatch(p) for p in packages),
                "invalid or duplicate GAR package")
        self.packages = set(packages)
        return sorted(packages)

    def list_versions(self, package):
        return one_per_key((r["name"].rsplit("/", 1)[-1], r) for r in self.pages(package, "versions"))

    def list_tags(self, package):
        return one_per_key(
            (unquote(r["name"].rsplit("/", 1)[-1]), r["version"].rsplit("/", 1)[-1])
            for r in self.pages(package, "tags")
        )

    reread_tags = list_tags

    def get_manifest(self, package, digest):
        require(package in self.packages and DIGEST.fullmatch(digest), "invalid manifest scope")
        return self.get(f"{self.registry}/{package}/manifests/{digest}", ACCEPT_MANIFEST)


def aliases(config):
    branch, profile = (re.escape(config[k]) for k in ("branch", "profile"))
    tail = rf"-{profile}(?:_(?P<platform>linux_(?:amd64|arm64)))?"
    short = re.compile(rf"{branch}-(?P<sha>[0-9a-f]{{7,12}})" + tail)
    describe = re.compile(
        r"v[0-9]+\.[0-9]+\.[0-9]+(?:-(?:pre|(?:beta|rc)\.[0-9]+\.pre))?"
        r"-[0-9]+-g(?P<sha>[0-9a-f]{7,40})" + tail
    )
    return short, describe


def inventory(config, client):
    short, describe = aliases(config)
    grouped, latest, counts = defaultdict(lambda: defaultdict(list)), {}, {}
    registry = config["registry"]
    for kind in ("image", "binary"):
        package = registry[f"{kind}_package"]
        versions, tags = client.list_versions(package), client.list_tags(package)
        require(all(DIGEST.fullmatch(d) for d in versions) and set(tags.values()) <= versions.keys(),
                "inconsistent GAR version and tag inventory")
        reverse = defaultdict(list)
        for tag, digest in tags.items():
            reverse[digest].append(tag)
        counts[kind] = {"versions": len(versions), "tags": len(tags), "untagged": len(versions) - len(reverse)}
        for tag, digest in tags.items():
            match = short.fullmatch(tag)
            if not match:
                continue
            platform = match["platform"] or "index"
            if platform not in config["platforms"] and not (kind == "image" and platform == "index"):
                continue
            row = versions[digest]
            created = time_or_none(row.get("createTime"))
            if kind == "image" and platform != "index":
                built = time_or_none(row.get("metadata", {}).get("buildTime"))
            else:
                built = created
            stream = kind, platform
            if built is not None:
                latest[stream] = max(latest.get(stream, built), built)
            all_tags = sorted(reverse[digest])
            companions = [describe.fullmatch(t) for t in all_tags if t != tag]
            exact = len(companions) == 1 and companions[0] is not None and (
                companions[0]["sha"].startswith(match["sha"]) and companions[0]["platform"] == match["platform"]
            )
            grouped[match["sha"]][stream].append({
                "package": package, "platform": platform, "digest": digest, "tags": all_tags,
                "created": created, "built": built, "exact": exact,
            })
    return grouped, latest, counts


def verified_manifest(client, row):
    raw = client.get_manifest(row["package"], row["digest"])
    require("sha256:" + hashlib.sha256(raw).hexdigest() == row["digest"], "manifest digest mismatch")
    parsed = json.loads(raw)
    require(parsed.get("schemaVersion") == 2, "unsupported manifest schema")
    return parsed, len(raw)


def inspect_group(client, streams, platforms):
    index, _ = verified_manifest(client, streams["image", "index"])
    expected = {}
    for kind, platform in sorted(streams):
        if platform == "index":
            continue
        row = streams[kind, platform]
        manifest, size = verified_manifest(client, row)
        require("manifests" not in manifest, "platform tag points to a nested index")
        if kind == "image":
            expected[platform] = row["digest"], size
    try:
        actual = one_per_key(
            (c["platform"]["os"] + "_" + c["platform"]["architecture"], (c["digest"], c["size"]))
            for c in index["manifests"]
        )
    except (KeyError, TypeError, ValueError):
        return False
    return set(actual) == set(platforms) and actual == expected


def preview(config, client, now):
    checked_config(config)
    grouped, latest, counts = inventory(config, client)
    expected = {("image", "index")} | {
        (kind, platform) for kind in ("image", "binary") for platform in config["platforms"]
    }
    active = config["branch"] in config["retention"]["active_branches"]
    cutoff = now - timedelta(days=config["pilot"]["min_age_days"])
    skipped, qualified = Counter(), []
    for sha, group in grouped.items():
        if group.keys() != expected or any(len(v) != 1 or not v[0]["exact"] for v in group.values()):
            skipped["scope_or_extra_tags"] += 1
            continue
        streams = {stream: rows[0] for stream, rows in group.items()}
        if any(
            not row["created"] or row["created"] >= cutoff
            or not row["built"] or row["built"] >= cutoff
            or (active and row["built"] == latest.get(stream))
            for stream, row in streams.items()
        ):
            skipped["age_or_branch_fallback"] += 1
            continue
        qualified.append((max(row["created"] for row in streams.values()), sha, streams))

    selected = []
    for _, sha, streams in sorted(qualified)[:config["pilot"]["max_review_groups"]]:
        if not inspect_group(client, streams, config["platforms"]):
            skipped["index_platform_mismatch"] += 1
            continue
        selected.append((sha, streams))

    current = {
        package: client.reread_tags(package) for package in sorted({
            row["package"] for _, streams in selected for row in streams.values()
        })
    }
    result = []
    current_by_digest = defaultdict(list)
    for package, tags in current.items():
        for tag, digest in tags.items():
            current_by_digest[package, digest].append(tag)
    for sha, streams in selected:
        if any(sorted(current_by_digest[row["package"], row["digest"]]) != row["tags"] for row in streams.values()):
            skipped["inventory_changed"] += 1
            continue
        result.append({
            "build": sha,
            "decision": "review_only",
            "limitations": list(REVIEW_LIMITATIONS),
            "versions": [
                {key: row[key] for key in ("package", "platform", "digest", "tags")}
                for row in sorted(streams.values(), key=lambda r: (r["package"], r["platform"]))
            ],
        })
    return {
        "mode": "read_only", "observed_at": now.isoformat(),
        "inventory": counts, "reviewable_groups_before_limit": len(qualified),
        "skipped_groups": dict(skipped), "groups": result,
    }


def public_summary(report):
    """Return only aggregate, non-identifying information for public Actions logs."""
    return {**{k: v for k, v in report.items() if k != "groups"}, "review_groups": len(report["groups"])}


def access_token():
    configured = os.environ.get("GAR_RETENTION_ACCESS_TOKEN")
    if configured:
        return configured
    result = subprocess.run(
        ["gcloud", "auth", "print-access-token", "--quiet"], capture_output=True, text=True, timeout=25,
    )
    require(result.returncode == 0, "could not obtain a gcloud access token")
    return result.stdout.strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    config_path = Path(__file__).resolve().parents[2] / "packages" / "gar-retention.json"
    parser.add_argument("--config", type=Path, default=config_path)
    parser.add_argument("--check-config", action="store_true", help="validate config without reading credentials")
    parser.add_argument("--summary", action="store_true", help="redact tags, commit identifiers and digests")
    args = parser.parse_args()
    try:
        config = checked_config(json.loads(args.config.read_text(encoding="utf-8")))
        if args.check_config:
            print("GAR retention configuration is valid (read-only).")
            return
        report = preview(config, GAR(config, access_token()), datetime.now(timezone.utc))
    except URLError as e:
        # Avoid printing response bodies or headers from authenticated requests.
        parser.exit(2, f"GAR read failed ({getattr(e, 'code', 'transport error')}). No report generated.\n")
    except (ValueError, KeyError, OSError, TypeError, subprocess.SubprocessError) as e:
        parser.exit(2, f"GAR preview stopped: {e}\n")
    print(json.dumps(public_summary(report) if args.summary else report, indent=2))


if __name__ == "__main__":
    main()
