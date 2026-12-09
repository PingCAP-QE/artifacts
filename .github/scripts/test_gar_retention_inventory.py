"""Use synthetic inventories to exercise full-scope retention screening."""

import hashlib
import io
import json
import unittest
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlsplit

from gar_retention_inventory import (
    GAR, checked_inventory_config, dry_run_plan, inventory_summary, review_sample, scan_package,
)


NOW = datetime(2026, 12, 8, tzinfo=timezone.utc)
OLD = "2026-09-01T00:00:00Z"
NEW = "2026-12-01T00:00:00Z"
REPO = {"location": "us", "name": "gcr.io"}
CONFIG = {
    "schema_version": 2,
    "mode": "read_only",
    "project": "example-builds",
    "repositories": [REPO],
    "branch_retention_days": 30,
    "samples_per_repository": 1,
    "workers": 1,
}


def digest(n):
    return f"sha256:{n:064x}"


class FakeGAR:
    def __init__(self):
        self.versions, self.tags = {}, {}

    def add(self, n, tags, time=OLD):
        d = digest(n)
        self.versions[d] = {"createTime": time, "metadata": {"buildTime": time}}
        self.tags.update({tag: d for tag in tags})

    def list_versions(self, package):
        return self.versions

    def list_tags(self, package):
        return self.tags


class PackageTest(unittest.TestCase):
    def setUp(self):
        self.gar = FakeGAR()
        self.gar.add(1, ["master-aaaaaaa-failpoint_linux_amd64",
                         "v9.0.0-beta.2.pre-11-gaaaaaaa123-failpoint_linux_amd64"])
        self.gar.add(2, ["master-bbbbbbb-failpoint_linux_amd64",
                         "v9.0.0-beta.2.pre-12-gbbbbbbb123-failpoint_linux_amd64"], NEW)

    def scan(self):
        return scan_package(self.gar, "example/build", NOW, 30)

    def test_verifies_old_build_aliases_and_holds_the_latest_stream(self):
        report = self.scan()
        self.assertEqual(report["screened_groups"], 1)
        self.assertEqual(report["sample"]["build"], "aaaaaaa")
        self.assertEqual(report["inventory"]["versions"], 2)

    def test_formal_or_unknown_alias_excludes_the_entire_build_group(self):
        self.gar.tags["v8.5.4"] = digest(1)
        self.assertEqual(self.scan()["screened_groups"], 0)
        self.gar.tags.pop("v8.5.4")
        self.gar.tags["unclassified-external-alias"] = digest(1)
        self.assertEqual(self.scan()["screened_groups"], 0)

    def test_all_detected_branches_keep_latest_even_if_old(self):
        self.gar.add(3, ["release-8.5-ccccccc_linux_arm64", "v8.5.5-pre-7-gccccccc123_linux_arm64"])
        self.assertEqual(self.scan()["screened_groups"], 1)

    def test_inconsistent_tag_snapshot_never_produces_a_sample(self):
        self.gar.tags["orphan"] = digest(99)
        report = self.scan()
        self.assertEqual(report["screened_groups"], 0)
        self.assertTrue(report["incomplete"])
        self.assertIsNone(report["sample"])

    def test_untagged_and_release_variants_are_not_build_candidates(self):
        self.gar.add(3, [])
        self.gar.add(4, ["v8.5.4-nextgen.202510.0"])
        report = self.scan()
        self.assertEqual(report["inventory"]["untagged"], 1)
        self.assertEqual(report["inventory"]["other_release_shaped"], 1)
        self.assertEqual(report["screened_groups"], 1)


class ScopeTest(unittest.TestCase):
    def test_accepts_inventory_config_without_pilot_settings(self):
        self.assertEqual(checked_inventory_config(CONFIG), CONFIG)

    def test_accepts_dry_run_mode_without_write_capability(self):
        config = {**CONFIG, "mode": "dry_run"}
        self.assertEqual(checked_inventory_config(config), config)

    def test_repository_is_verified_before_package_discovery(self):
        repo = {"location": "us", "name": "gcr.io"}
        client = GAR(CONFIG, "test-token", repository=repo,
                     opener=lambda req, timeout: io.BytesIO(b'{"mode":"REMOTE_REPOSITORY","format":"DOCKER"}'))
        with self.assertRaisesRegex(ValueError, "not a standard Docker repository"):
            client.discover_packages()

    def test_standard_repository_discovers_nested_and_single_packages(self):
        repo = {"location": "us", "name": "gcr.io"}

        def get(req, timeout):
            self.assertEqual(req.get_method(), "GET")
            if "/packages?" not in req.full_url:
                return io.BytesIO(b'{"mode":"STANDARD_REPOSITORY","format":"DOCKER"}')
            return io.BytesIO(b'{"packages":[{"name":"repositories/gcr.io/packages/a%2Fb"},'
                              b'{"name":"repositories/gcr.io/packages/single"}]}')

        client = GAR(CONFIG, "test-token", repository=repo, opener=get)
        self.assertEqual(client.discover_packages(), ["a/b", "single"])

    def test_duplicate_configured_repository_is_rejected(self):
        repo = {"location": "us", "name": "gcr.io"}
        config = {**CONFIG, "repositories": [repo, repo]}
        with self.assertRaisesRegex(ValueError, "duplicate repository"):
            checked_inventory_config(config)

    def test_rejects_old_schema_and_mutating_mode(self):
        with self.assertRaisesRegex(ValueError, "unsupported schema"):
            checked_inventory_config({**CONFIG, "schema_version": 1})
        with self.assertRaisesRegex(ValueError, "only read_only or dry_run"):
            checked_inventory_config({**CONFIG, "mode": "apply"})

    def test_dry_run_plan_contains_only_tag_aliases_and_no_digest(self):
        sample = {
            "package": "example/build",
            "branch": "master",
            "profile": "failpoint",
            "build": "aaaaaaa",
            "versions": [{
                "digest": digest(1),
                "tags": [
                    "master-aaaaaaa-failpoint_linux_amd64",
                    "v9.0.0-beta.2.pre-11-gaaaaaaa123-failpoint_linux_amd64",
                ],
            }],
        }
        plan = dry_run_plan(sample)
        self.assertEqual(plan["candidate_tag_count"], 2)
        self.assertEqual(plan["action"], "would_remove_tag")
        self.assertNotIn("sha256:", json.dumps(plan))

    def test_paginated_inventory_and_manifest_calls_are_get_only(self):
        d = digest(1)
        requests = []

        def get(req, timeout):
            requests.append(req)
            url = urlsplit(req.full_url)
            if url.path.endswith("/versions"):
                self.assertIn("/packages/a%2Fb/", url.path)
                if parse_qs(url.query).get("pageToken") == ["next"]:
                    return io.BytesIO(b'{"versions":[]}')
                return io.BytesIO(json.dumps({"versions": [{"name": f"packages/a/versions/{d}"}],
                                              "nextPageToken": "next"}).encode())
            if "/manifests/" in url.path:
                self.assertEqual(url.hostname, "us-docker.pkg.dev")
                return io.BytesIO(b"manifest")
            if url.path.endswith("/packages"):
                return io.BytesIO(b'{"packages":[{"name":"repositories/gcr.io/packages/a%2Fb"}]}')
            return io.BytesIO(b'{"mode":"STANDARD_REPOSITORY","format":"DOCKER"}')

        gar = GAR(CONFIG, "test-token", repository=REPO, opener=get)
        self.assertEqual(gar.discover_packages(), ["a/b"])
        self.assertEqual(set(gar.list_versions("a/b")), {d})
        self.assertEqual(gar.get_manifest("a/b", d), b"manifest")
        self.assertEqual(len(requests), 5)
        self.assertTrue(all(r.get_method() == "GET" and r.get_header("Authorization") == "Bearer test-token"
                            for r in requests))
        with self.assertRaisesRegex(ValueError, "invalid inventory scope"):
            gar.list_tags("unconfigured")

    def test_repeated_page_token_is_rejected(self):
        def get(req, timeout):
            if urlsplit(req.full_url).path.endswith("/packages"):
                return io.BytesIO(b'{"nextPageToken":"same"}')
            return io.BytesIO(b'{"mode":"STANDARD_REPOSITORY","format":"DOCKER"}')

        gar = GAR(CONFIG, "test-token", repository=REPO, opener=get)
        with self.assertRaisesRegex(ValueError, "repeated GAR page token"):
            gar.discover_packages()

    def test_public_output_only_has_aggregate_counts(self):
        raw = {"mode": "read_only", "repositories": {"us/hub": {"samples": [{"build": "123abcd"}],
               "inventory": {"versions": 10}, "reviewed_samples": 1}}}
        output = inventory_summary(raw)
        self.assertNotIn("123abcd", json.dumps(output))
        self.assertEqual(output["repositories"]["us/hub"]["reviewed_samples"], 1)

    def test_review_has_no_result_when_aliases_change(self):
        package = "a/b"
        raw = b'{"schemaVersion":2}'
        d = "sha256:" + hashlib.sha256(raw).hexdigest()
        sample = {"package": package, "versions": [
            {"package": package, "digest": d, "platform": "linux_amd64", "tags": ["old"]}]}

        class Registry:
            def get_manifest(self, package, digest):
                return raw

            def list_tags(self, package):
                return {"old": d, "new-ga": d}

        self.assertEqual(review_sample(Registry(), sample), "inventory_changed")

    def test_corrupt_manifest_is_rejected(self):
        class Registry:
            def get_manifest(self, package, digest):
                return b'{"schemaVersion":2}'

        sample = {"package": "a/b", "versions": [
            {"package": "a/b", "digest": digest(1), "platform": "linux_amd64", "tags": ["old"]}]}
        with self.assertRaisesRegex(ValueError, "manifest digest mismatch"):
            review_sample(Registry(), sample)

    def test_index_with_unverified_children_is_skipped(self):
        raw = json.dumps({"schemaVersion": 2, "manifests": [
            {"digest": digest(1), "size": 100, "platform": {"os": "linux", "architecture": "amd64"}}
        ]}).encode()
        d = "sha256:" + hashlib.sha256(raw).hexdigest()

        class Registry:
            def get_manifest(self, package, digest):
                return raw

        sample = {"package": "a/b", "versions": [
            {"package": "a/b", "digest": d, "platform": "unsuffixed", "tags": ["old"]}]}
        self.assertEqual(review_sample(Registry(), sample), "index_membership_unverified")


if __name__ == "__main__":
    unittest.main()
