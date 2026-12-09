import {
  exactAliasPair,
  markdown,
  planPackage,
  validateConfig,
} from "./gar_retention_inventory.ts";

const digest = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
const repo = { location: "us", name: "hub" };
const policy = {
  name: "history",
  repository_patterns: ["^us/hub$"],
  package_patterns: ["^pingcap/tidb/images/br$"],
  include_tag_patterns: ["^master-[0-9a-f]{7,12}-failpoint_linux_amd64$"],
  exclude_tag_patterns: [],
  keep_tag_patterns: ["^v[0-9]+\\."],
  older_than_days: 30,
  keep_latest_per_stream: 1,
  delete_aliases: "group" as const,
};
const config = {
  schema_version: 3,
  mode: "dry_run" as const,
  project: "example-builds",
  repositories: [repo],
  policies: [policy],
  workers: 2,
  summary_max_tag_details: 1000,
};

Deno.test("validates the full dry-run configuration", () => {
  validateConfig(config);
});

Deno.test("requires an exact build/describe alias pair", () => {
  const build = "master-aaaaaaa-failpoint_linux_amd64";
  const describe = "v9.0.0-beta.2.pre-11-gaaaaaaa123-failpoint_linux_amd64";
  if (!exactAliasPair(build, [build, describe])) throw new Error("expected alias pair to match");
  if (exactAliasPair(build, [build, describe, "v9.0.0"])) throw new Error("extra aliases must be protected");
});

Deno.test("plans all eligible tags while keeping the newest stream group", () => {
  const versions = new Map([
    [digest(1), { createTime: "2026-09-01T00:00:00Z" }],
    [digest(2), { createTime: "2026-12-01T00:00:00Z" }],
  ]);
  const tags = new Map([
    ["master-aaaaaaa-failpoint_linux_amd64", digest(1)],
    ["v9.0.0-beta.2.pre-11-gaaaaaaa123-failpoint_linux_amd64", digest(1)],
    ["master-bbbbbbb-failpoint_linux_amd64", digest(2)],
    ["v9.0.0-beta.2.pre-12-gbbbbbbb123-failpoint_linux_amd64", digest(2)],
  ]);
  const report = planPackage(config, "us/hub", "pingcap/tidb/images/br", versions, tags);
  if (report.candidate_groups !== 1 || report.candidate_tags !== 2) throw new Error(`unexpected candidate counts: ${JSON.stringify(report)}`);
  if (report.delete_tags.length !== 2 || report.delete_tags[0].action !== "would_delete_tag") throw new Error("missing delete tag details");
  if (report.kept_groups !== 1) throw new Error("newest group was not kept");
});

Deno.test("renders total, package, and tag detail sections", () => {
  const report = {
    totals: { repositories: 1, packages: 1, candidate_tags: 1, delete_requests_sent: 0 },
    repositories: { "us/hub": { packages: { "pingcap/tidb/images/br": {
      versions: 1, tags: 1, matched_groups: 1, candidate_groups: 1, candidate_tags: 1, kept_groups: 0,
      delete_tags: [{ tag: "master-aaaaaaa-failpoint_linux_amd64", version: digest(1), rule: "history", created_at: "2026-09-01T00:00:00.000Z" }],
    } } } },
  };
  const output = markdown(report);
  for (const text of ["Total summary", "Package summary", "Tags that would be deleted", "master-aaaaaaa-failpoint_linux_amd64"]) {
    if (!output.includes(text)) throw new Error(`missing summary section: ${text}`);
  }
});
