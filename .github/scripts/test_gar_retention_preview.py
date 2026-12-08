"""Test the read-only retention preview with synthetic GAR responses."""

import hashlib
import io
import json
import unittest
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlsplit

from gar_retention_preview import GAR, checked_config, preview, public_summary


NOW = datetime(2026, 12, 8, tzinfo=timezone.utc)
OLD = "2026-05-20T02:00:00Z"
CONFIG = {
    "schema_version": 1,
    "mode": "read_only",
    "registry": {
        "project": "example-builds", "location": "us", "repository": "hub",
        "image_package": "example/pd/image", "binary_package": "example/pd/package",
    },
    "branch": "master",
    "profile": "failpoint",
    "platforms": ["linux_amd64", "linux_arm64"],
    "retention": {"branch_days": 30, "active_branches": ["master"]},
    "pilot": {"min_age_days": 90, "max_review_groups": 1},
}


class FakeGAR:
    def __init__(self):
        self.versions = {}
        self.tags = {}
        self.current_tags = {}
        self.manifests = {}

    def add_build(self, sha):
        registry = CONFIG["registry"]
        for kind in ("image", "binary"):
            package = registry[f"{kind}_package"]
            versions = self.versions.setdefault(package, {})
            tags = self.tags.setdefault(package, {})
            metadata = {"buildTime": OLD} if kind == "image" else {}
            index_children = []
            for platform in CONFIG["platforms"]:
                os, arch = platform.split("_")
                raw = json.dumps({"schemaVersion": 2, "fixture": [kind, sha, platform]}).encode()
                d = "sha256:" + hashlib.sha256(raw).hexdigest()
                self.manifests[package, d] = raw
                versions[d] = {"createTime": OLD, "metadata": metadata}
                tags[f"master-{sha}-failpoint_{platform}"] = d
                tags[f"v9.0.0-beta.2.pre-1-g{sha}123-failpoint_{platform}"] = d
                if kind == "image":
                    index_children.append({"digest": d, "size": len(raw), "platform": {"os": os, "architecture": arch}})
            if kind == "image":
                raw = json.dumps({"schemaVersion": 2, "manifests": index_children}).encode()
                d = "sha256:" + hashlib.sha256(raw).hexdigest()
                self.manifests[package, d] = raw
                versions[d] = {"createTime": OLD, "metadata": {}}
                tags[f"master-{sha}-failpoint"] = d
                tags[f"v9.0.0-beta.2.pre-1-g{sha}123-failpoint"] = d

    def list_versions(self, package):
        return self.versions[package].copy()

    def list_tags(self, package):
        return self.tags[package].copy()

    def reread_tags(self, package):
        return self.current_tags.get(package, self.tags[package]).copy()

    def get_manifest(self, package, digest):
        return self.manifests[package, digest]


class PreviewTest(unittest.TestCase):
    def setUp(self):
        self.gar = FakeGAR()
        self.gar.add_build("123abcd")
        self.gar.add_build("456abcd")
        self.image = CONFIG["registry"]["image_package"]

    def test_group_requires_both_packages_and_verifies_index(self):
        config = {**CONFIG, "retention": {"branch_days": 30, "active_branches": []}}
        result = preview(config, self.gar, NOW)
        self.assertEqual(result["mode"], "read_only")
        self.assertEqual(result["reviewable_groups_before_limit"], 2)
        self.assertEqual(len(result["groups"]), 1)
        group = result["groups"][0]
        self.assertEqual(group["decision"], "review_only")
        self.assertEqual(len(group["versions"]), 5)
        self.assertIn("release_and_consumer_evidence_pending", group["limitations"])

    def test_same_digest_formal_tag_blocks_group(self):
        self.gar.tags[self.image]["v8.5.4"] = self.gar.tags[self.image]["master-123abcd-failpoint"]
        config = {**CONFIG, "retention": {"branch_days": 30, "active_branches": []}}
        result = preview(config, self.gar, NOW)
        self.assertEqual(result["groups"][0]["build"], "456abcd")

    def test_active_branch_keeps_latest_including_ties(self):
        result = preview(CONFIG, self.gar, NOW)
        self.assertEqual(result["groups"], [])
        self.assertEqual(result["skipped_groups"]["age_or_branch_fallback"], 2)

    def test_disagreeing_sources_block_report(self):
        config = {**CONFIG, "retention": {"branch_days": 30, "active_branches": []}}
        self.gar.current_tags[self.image] = {
            **self.gar.tags[self.image], "v8.5.4": self.gar.tags[self.image]["master-123abcd-failpoint"],
        }
        result = preview(config, self.gar, NOW)
        self.assertEqual(result["groups"], [])
        self.assertEqual(result["skipped_groups"]["inventory_changed"], 1)

    def test_digest_mismatch_is_rejected(self):
        self.gar.manifests[self.image, self.gar.tags[self.image]["master-123abcd-failpoint"]] = b"{}"
        config = {**CONFIG, "retention": {"branch_days": 30, "active_branches": []}}
        with self.assertRaisesRegex(ValueError, "manifest digest mismatch"):
            preview(config, self.gar, NOW)

    def test_orphan_tag_blocks_inventory(self):
        self.gar.tags[self.image]["orphan"] = "sha256:" + "a" * 64
        with self.assertRaisesRegex(ValueError, "inconsistent GAR version and tag inventory"):
            preview(CONFIG, self.gar, NOW)

    def test_recent_builds_are_skipped(self):
        d = self.gar.tags[self.image]["master-123abcd-failpoint_linux_amd64"]
        self.gar.versions[self.image][d]["metadata"] = {"buildTime": "2026-12-01T00:00:00Z"}
        config = {**CONFIG, "retention": {"branch_days": 30, "active_branches": []}}
        self.assertEqual(preview(config, self.gar, NOW)["groups"][0]["build"], "456abcd")

    def test_index_cannot_substitute_other_platforms(self):
        tags = self.gar.tags[self.image]
        original = tags["master-123abcd-failpoint"]
        idx = json.loads(self.gar.manifests.pop((self.image, original)))
        idx["manifests"].pop()
        raw = json.dumps(idx).encode()
        d = "sha256:" + hashlib.sha256(raw).hexdigest()
        self.gar.manifests[self.image, d] = raw
        self.gar.versions[self.image][d] = self.gar.versions[self.image].pop(original)
        for tag in list(tags):
            if tags[tag] == original:
                tags[tag] = d
        config = {**CONFIG, "retention": {"branch_days": 30, "active_branches": []}}
        self.assertEqual(preview(config, self.gar, NOW)["skipped_groups"], {"index_platform_mismatch": 1})

    def test_public_summary_has_no_individual_tags_or_digests(self):
        config = {**CONFIG, "retention": {"branch_days": 30, "active_branches": []}}
        summary = public_summary(preview(config, self.gar, NOW))
        text = json.dumps(summary)
        self.assertEqual(summary["review_groups"], 1)
        self.assertNotIn("123abcd", text)
        self.assertNotIn("sha256:", text)
        self.assertNotIn("groups", summary)


class GARTest(unittest.TestCase):
    def test_paginated_requests_and_manifest_requests_are_get_only(self):
        package = CONFIG["registry"]["image_package"]
        d = "sha256:" + "a" * 64
        requests = []

        def get(req, timeout):
            requests.append(req)
            url = urlsplit(req.full_url)
            if url.hostname == "artifactregistry.googleapis.com":
                self.assertIn("example%2Fpd%2Fimage", url.path)
                if parse_qs(url.query).get("pageToken") == ["next"]:
                    return io.BytesIO(b'{"versions":[]}')
                return io.BytesIO(json.dumps({"versions": [{"name": f"packages/a/versions/{d}"}],
                                              "nextPageToken": "next"}).encode())
            self.assertEqual(url.hostname, "us-docker.pkg.dev")
            self.assertTrue(url.path.endswith(f"/manifests/{d}"))
            return io.BytesIO(b"manifest")

        gar = GAR(CONFIG, "test-token", opener=get)
        self.assertEqual(set(gar.list_versions(package)), {d})
        self.assertEqual(gar.get_manifest(package, d), b"manifest")
        self.assertEqual(len(requests), 3)
        self.assertTrue(all(r.get_method() == "GET" and r.get_header("Authorization") == "Bearer test-token"
                            for r in requests))

    def test_pagination_loop_and_unconfigured_scope_stop(self):
        gar = GAR(CONFIG, "test-token", opener=lambda req, timeout: io.BytesIO(b'{"nextPageToken":"same"}'))
        with self.assertRaisesRegex(ValueError, "repeated GAR page token"):
            gar.list_tags(CONFIG["registry"]["image_package"])
        with self.assertRaisesRegex(ValueError, "invalid inventory scope"):
            gar.list_tags("example/other/image")

    def test_only_read_only_config_and_bounded_pilot_are_accepted(self):
        with self.assertRaisesRegex(ValueError, "read_only"):
            checked_config({**CONFIG, "mode": "apply"})
        with self.assertRaisesRegex(ValueError, "out of range"):
            checked_config({**CONFIG, "pilot": {"min_age_days": 1, "max_review_groups": 1}})
        with self.assertRaisesRegex(ValueError, "invalid registry location"):
            checked_config({**CONFIG, "registry": {**CONFIG["registry"], "location": "us/../"}})


if __name__ == "__main__":
    unittest.main()
