"""Use synthetic inventories to exercise full-scope retention screening."""

import hashlib
import io
import json
import unittest
from datetime import datetime, timezone

from gar_retention_inventory import checked_inventory_config, inventory_summary, review_sample, scan_package
from gar_retention_preview import GAR
from test_gar_retention_preview import CONFIG


NOW = datetime(2026, 12, 8, tzinfo=timezone.utc)
OLD = "2026-09-01T00:00:00Z"
NEW = "2026-12-01T00:00:00Z"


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
        config = {**CONFIG, "full_inventory": {"repositories": [repo, repo],
                  "min_review_age_days": 30, "samples_per_repository": 1, "workers": 1}}
        with self.assertRaisesRegex(ValueError, "duplicate repository"):
            checked_inventory_config(config)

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

            def reread_tags(self, package):
                return {"old": d, "new-ga": d}

        self.assertEqual(review_sample(Registry(), sample), "inventory_changed")


if __name__ == "__main__":
    unittest.main()
