import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { parse as parseYaml } from "npm:yaml@2.9.1";
import {
  executePackage,
  executePlans,
  executionMode,
  GAR,
  markdown,
  planPackage,
  runtimeOptions,
  scan,
  scanRepositories,
  validateConfig,
} from "./gar_retention_inventory.ts";

const digest = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
const now = Date.parse("2026-12-10T00:00:00Z");
const day = 86_400_000;
const daysAgo = (days: number) => new Date(now - days * day).toISOString();
const pkg = "pingcap/tidb/images/br";
const policy = {
  name: "history",
  repositories: ["hub"],
  package_patterns: ["^pingcap/tidb/images/br$"],
  include_tag_patterns: ["^.*$"],
  keep_tag_patterns: ["^master$", "^v[0-9]+\\.[0-9]+\\.[0-9]+$"],
  older_than_days: 30,
};
const config = {
  schema_version: 4,
  mode: "dry_run" as const,
  project: "example-builds",
  location: "us",
  policies: [policy],
};
const executeConfig = { ...config, mode: "execute" as const };
const oldVersions = new Map([[digest(1), { createTime: daysAgo(90) }]]);
const realVersions = new Map([[digest(1), { createTime: daysAgo(30) }]]);
const realConfig = validateConfig(
  parseYaml(
    await Deno.readTextFile(
      new URL("../../packages/gar-retention.yaml", import.meta.url),
    ),
  ),
);

Deno.test("configuration", async (t) => {
  // Table rows run as named native test steps within each behavior group.
  const configCases: { name: string; input: unknown; error?: string }[] = [
    { name: "minimal include/keep configuration", input: config },
    { name: "repository YAML", input: realConfig },
    {
      name: "keep-only policy",
      input: { ...config, policies: [{ ...policy, include_tag_patterns: [] }] },
    },
    {
      name: "no keep patterns",
      input: { ...config, policies: [{ ...policy, keep_tag_patterns: [] }] },
    },
    {
      name: "minimum age",
      input: { ...config, policies: [{ ...policy, older_than_days: 30 }] },
    },
    {
      name: "maximum age",
      input: { ...config, policies: [{ ...policy, older_than_days: 3660 }] },
    },
    {
      name: "unsupported schema",
      input: { ...config, schema_version: 3 },
      error: "unsupported schema",
    },
    { name: "execution mode", input: executeConfig },
    {
      name: "bad mode",
      input: { ...config, mode: "other" },
      error: "invalid mode: expected dry_run or execute",
    },
    {
      name: "boolean mode",
      input: { ...config, mode: false },
      error: "invalid mode: expected dry_run or execute",
    },
    {
      name: "missing mode",
      input: { ...config, mode: undefined },
      error: "invalid mode: expected dry_run or execute",
    },
    {
      name: "invalid project",
      input: { ...config, project: "project/path" },
      error: "invalid GAR project",
    },
    {
      name: "missing location",
      input: { ...config, location: undefined },
      error: "invalid GAR location",
    },
    {
      name: "location with repository prefix",
      input: { ...config, location: "us/hub" },
      error: "invalid GAR location",
    },
    {
      name: "repository object instead of name",
      input: {
        ...config,
        policies: [{
          ...policy,
          repositories: [{ location: "us", name: "hub" }],
        }],
      },
      error: "invalid policy repository name",
    },
    {
      name: "empty policies",
      input: { ...config, policies: [] },
      error: "invalid policies",
    },
    {
      name: "missing policy repositories",
      input: { ...config, policies: [{ ...policy, repositories: undefined }] },
      error: "invalid policy repositories",
    },
    {
      name: "empty policy repositories",
      input: { ...config, policies: [{ ...policy, repositories: [] }] },
      error: "invalid policy repositories",
    },
    {
      name: "prefixed policy repository",
      input: { ...config, policies: [{ ...policy, repositories: ["us/hub"] }] },
      error: "invalid policy repository name",
    },
    {
      name: "regex policy repository",
      input: { ...config, policies: [{ ...policy, repositories: ["^hub$"] }] },
      error: "invalid policy repository name",
    },
    {
      name: "duplicate policy repositories",
      input: {
        ...config,
        policies: [{ ...policy, repositories: ["hub", "hub"] }],
      },
      error: "duplicate policy repositories",
    },
    {
      name: "maximum unique repositories across policies",
      input: {
        ...config,
        policies: [
          {
            ...policy,
            repositories: Array.from({ length: 30 }, (_, i) => `repo-${i}`),
          },
          { ...policy, name: "overlap", repositories: ["repo-0"] },
        ],
      },
    },
    {
      name: "too many unique repositories across policies",
      input: {
        ...config,
        policies: [
          {
            ...policy,
            repositories: Array.from({ length: 30 }, (_, i) => `repo-${i}`),
          },
          { ...policy, name: "extra", repositories: ["extra"] },
        ],
      },
      error: "too many scan repositories",
    },
    {
      name: "invalid package regex",
      input: { ...config, policies: [{ ...policy, package_patterns: ["["] }] },
      error: "invalid package pattern",
    },
    {
      name: "invalid include regex",
      input: {
        ...config,
        policies: [{ ...policy, include_tag_patterns: ["["] }],
      },
      error: "invalid include tag pattern",
    },
    {
      name: "invalid keep regex",
      input: { ...config, policies: [{ ...policy, keep_tag_patterns: ["["] }] },
      error: "invalid keep tag pattern",
    },
    {
      name: "missing include patterns",
      input: {
        ...config,
        policies: [{ ...policy, include_tag_patterns: undefined }],
      },
      error: "include tag must be an array",
    },
    {
      name: "age below minimum",
      input: { ...config, policies: [{ ...policy, older_than_days: 29 }] },
      error: "invalid age",
    },
    {
      name: "age above maximum",
      input: { ...config, policies: [{ ...policy, older_than_days: 3661 }] },
      error: "invalid age",
    },
  ];

  for (const { name, input, error } of configCases) {
    await t.step(`configuration: ${name}`, () => {
      if (error) {
        const cause = assertThrows(() => validateConfig(input), Error);
        assertEquals(cause.message, error, "validation error");
      } else {
        validateConfig(input);
      }
    });
  }
});

Deno.test("scan repositories are derived from policies", async (t) => {
  const cases = [
    {
      name: "single policy without a top-level list",
      input: config,
      expected: ["hub"],
    },
    {
      name: "overlapping policies scan each repository once",
      input: {
        ...config,
        policies: [
          { ...policy, repositories: ["hub", "tidbx"] },
          {
            ...policy,
            name: "second",
            repositories: ["tidbx", "hub-enterprise"],
          },
        ],
      },
      expected: ["hub", "tidbx", "hub-enterprise"],
    },
    {
      name: "keep-only policy contributes its repositories",
      input: {
        ...config,
        policies: [policy, {
          ...policy,
          name: "keep",
          repositories: ["tidbx"],
          include_tag_patterns: [],
        }],
      },
      expected: ["hub", "tidbx"],
    },
    {
      name: "real policies exclude repositories without rules",
      input: realConfig,
      expected: ["hub", "hub-enterprise", "tidbx"],
    },
  ];
  for (const { name, input, expected } of cases) {
    await t.step(
      name,
      () => assertEquals(scanRepositories(validateConfig(input)), expected),
    );
  }
});

Deno.test("repository and package scope", async (t) => {
  const scopeCases = [
    { repository: "hub", packageName: pkg, candidates: 1 },
    { repository: "gcr.io", packageName: pkg, candidates: 1 },
    { repository: "hub-enterprise", packageName: pkg, candidates: 0 },
    { repository: "gcrxio", packageName: pkg, candidates: 0 },
    { repository: "gcr.io-extra", packageName: pkg, candidates: 0 },
    { repository: "us/hub", packageName: pkg, candidates: 0 },
    { repository: "hub", packageName: "other/package", candidates: 0 },
    { repository: "hub", packageName: `${pkg}-extra`, candidates: 0 },
  ];

  for (const { repository, packageName, candidates } of scopeCases) {
    await t.step(`scope: ${repository}/${packageName}`, () => {
      const scoped = {
        ...config,
        policies: [{ ...policy, repositories: ["hub", "gcr.io"] }],
      };
      const report = planPackage(
        scoped,
        repository,
        packageName,
        oldVersions,
        new Map([["feature-fts-abcdef1", digest(1)]]),
        now,
      );
      assertEquals(report.candidate_tags, candidates, "candidate tags");
      assertEquals(
        report.skipped.no_matching_policy ?? 0,
        1 - candidates,
        "unmatched tags",
      );
    });
  }
});

Deno.test("real policy tag classification", async (t) => {
  // "protected" must remain protected even if an include rule becomes broader.
  // "unmatched" survives only because the configured includes do not select it.
  const tagCases: {
    name: string;
    tag: string;
    expected: "delete" | "protected" | "unmatched";
  }[] = [
    { name: "main build", tag: "main-abcdef1", expected: "delete" },
    { name: "master build", tag: "master-abcdef1", expected: "delete" },
    {
      name: "release branch build",
      tag: "release-8.5-abcdef1",
      expected: "delete",
    },
    {
      name: "beta release branch build",
      tag: "release-9.0-beta.2-abcdef1",
      expected: "delete",
    },
    {
      name: "feature branch build",
      tag: "feature-fts-abcdef1",
      expected: "delete",
    },
    {
      name: "dedicated branch build",
      tag: "dedicated-tenant-abcdef1",
      expected: "delete",
    },
    {
      name: "arbitrary branch build",
      tag: "custom-branch-abcdef1",
      expected: "delete",
    },
    {
      name: "enterprise build",
      tag: "master-abcdef1-enterprise_linux_amd64",
      expected: "delete",
    },
    {
      name: "failpoint build",
      tag: "release-8.5-abcdef1-failpoint_linux_arm64",
      expected: "delete",
    },
    {
      name: "darwin amd64 build",
      tag: "master-abcdef1_darwin_amd64",
      expected: "delete",
    },
    {
      name: "darwin arm64 build",
      tag: "main-abcdef1_darwin_arm64",
      expected: "delete",
    },
    { name: "six-digit build SHA", tag: "master-abcdef", expected: "delete" },
    {
      name: "ten-digit build SHA",
      tag: "master-abcdef1234",
      expected: "delete",
    },
    {
      name: "five-digit build SHA",
      tag: "master-abcde",
      expected: "unmatched",
    },
    {
      name: "eleven-digit build SHA",
      tag: "master-abcdef12345",
      expected: "unmatched",
    },
    { name: "non-hex build SHA", tag: "master-abcdeg1", expected: "unmatched" },
    {
      name: "uppercase build SHA",
      tag: "master-ABCDEF1",
      expected: "unmatched",
    },
    {
      name: "unsupported nextgen profile",
      tag: "master-abcdef1-nextgen",
      expected: "unmatched",
    },
    {
      name: "unsupported next-gen profile",
      tag: "master-abcdef1-next-gen",
      expected: "unmatched",
    },
    {
      name: "unsupported rust profile",
      tag: "master-abcdef1-rust_linux_amd64",
      expected: "unmatched",
    },
    {
      name: "unsupported OS",
      tag: "master-abcdef1_windows_amd64",
      expected: "unmatched",
    },
    {
      name: "unsupported architecture",
      tag: "master-abcdef1_linux_riscv64",
      expected: "unmatched",
    },
    {
      name: "trailing junk",
      tag: "master-abcdef1_linux_amd64-extra",
      expected: "unmatched",
    },
    {
      name: "stable describe build",
      tag: "v8.5.4-11-gabcdef1",
      expected: "delete",
    },
    {
      name: "pre describe build",
      tag: "v9.0.0-pre-11-gabcdef1",
      expected: "delete",
    },
    {
      name: "beta describe build",
      tag: "v9.0.0-beta.2.pre-11-gabcdef1234_linux_amd64",
      expected: "delete",
    },
    {
      name: "rc describe build",
      tag: "v9.0.0-rc.1.pre-11-gabcdef1",
      expected: "delete",
    },
    {
      name: "enterprise describe build",
      tag: "v8.5.4-11-gabcdef1-enterprise_linux_arm64",
      expected: "delete",
    },
    {
      name: "failpoint describe build",
      tag: "v8.5.4-11-gabcdef1-failpoint_linux_amd64",
      expected: "delete",
    },
    {
      name: "zero-distance describe build",
      tag: "v8.5.4-0-gabcdef1",
      expected: "delete",
    },
    {
      name: "six-digit describe SHA",
      tag: "v8.5.4-11-gabcdef",
      expected: "delete",
    },
    {
      name: "full describe SHA",
      tag: `v8.5.4-11-g${"a".repeat(40)}`,
      expected: "delete",
    },
    {
      name: "oversized describe SHA",
      tag: `v8.5.4-11-g${"a".repeat(41)}`,
      expected: "unmatched",
    },
    {
      name: "non-semver describe prefix",
      tag: "nightly-11-gabcdef1",
      expected: "unmatched",
    },
    {
      name: "unsupported describe profile",
      tag: "v8.5.4-11-gabcdef1-next-gen",
      expected: "unmatched",
    },
    { name: "floating main", tag: "main", expected: "protected" },
    { name: "floating master", tag: "master", expected: "protected" },
    { name: "floating release", tag: "release-8.5", expected: "protected" },
    {
      name: "floating beta release",
      tag: "release-9.0-beta.2-enterprise_linux_arm64",
      expected: "protected",
    },
    {
      name: "floating failpoint branch",
      tag: "master-failpoint_linux_amd64",
      expected: "protected",
    },
    { name: "formal version", tag: "v8.5.4", expected: "protected" },
    {
      name: "pre version",
      tag: "v9.0.0-pre-failpoint_linux_amd64",
      expected: "protected",
    },
    { name: "alpha version", tag: "v9.0.0-alpha.1", expected: "protected" },
    { name: "beta version", tag: "v9.0.0-beta.2", expected: "protected" },
    {
      name: "rc version",
      tag: "v9.0.0-rc.1-enterprise",
      expected: "protected",
    },
    {
      name: "formal ref plus SHA",
      tag: "v8.5.4-abcdef1_linux_amd64",
      expected: "protected",
    },
    {
      name: "prerelease ref plus SHA",
      tag: "v9.0.0-beta.2-abcdef1-enterprise_linux_arm64",
      expected: "protected",
    },
    {
      name: "dated release ref",
      tag: "v8.5.4-20261210-abcdef1",
      expected: "protected",
    },
    {
      name: "build metadata ref",
      tag: "v8.5.4+build.1",
      expected: "protected",
    },
    { name: "floating feature", tag: "feature-fts", expected: "unmatched" },
    { name: "custom pin", tag: "custom-pin", expected: "unmatched" },
  ];
  const broadIncludeConfig = {
    ...realConfig,
    policies: realConfig.policies.map((rule) => ({
      ...rule,
      include_tag_patterns: ["^.*$"],
    })),
  };

  for (const { name, tag, expected } of tagCases) {
    await t.step(`real policy tag: ${name} (${tag})`, () => {
      const tags = new Map([[tag, digest(1)]]);
      for (const repository of ["hub", "hub-enterprise"]) {
        const report = planPackage(
          realConfig,
          repository,
          pkg,
          realVersions,
          tags,
          now,
        );
        assertEquals(
          report.delete_tags.map((item) => item.tag),
          expected === "delete" ? [tag] : [],
          `${repository} candidates`,
        );
        assertEquals(
          report.versions_losing_all_tags,
          expected === "delete" ? 1 : 0,
          `${repository} untagged versions`,
        );
      }
      const broadReport = planPackage(
        broadIncludeConfig,
        "hub",
        pkg,
        realVersions,
        tags,
        now,
      );
      assertEquals(
        broadReport.candidate_tags,
        expected === "protected" ? 0 : 1,
        "keep protection with broad include",
      );
      assertEquals(
        broadReport.skipped.protected_tag ?? 0,
        expected === "protected" ? 1 : 0,
        "protected tags",
      );
    });
  }
});
Deno.test("real policy repository scope", async (t) => {
  for (
    const repository of ["dev", "hotfix", "internal", "serverless"]
  ) {
    await t.step(`real policy scope: ${repository} has no rule`, () => {
      const report = planPackage(
        realConfig,
        repository,
        pkg,
        realVersions,
        new Map([["master-abcdef1", digest(1)]]),
        now,
      );
      assertEquals(report.candidate_tags, 0, "candidate tags");
      assertEquals(report.skipped.no_matching_policy, 1, "unmatched tags");
    });
  }
});

Deno.test("version age", async (t) => {
  const ageCases = [
    { name: "old build", ageMs: 90 * day, candidate: true },
    {
      name: "one millisecond over threshold",
      ageMs: 30 * day + 1,
      candidate: true,
    },
    { name: "exact threshold", ageMs: 30 * day, candidate: true },
    {
      name: "one millisecond under threshold",
      ageMs: 30 * day - 1,
      candidate: false,
    },
    { name: "recent build", ageMs: day, candidate: false },
    { name: "just created", ageMs: 0, candidate: false },
    { name: "future timestamp", ageMs: -day, candidate: false },
  ];

  for (const { name, ageMs, candidate } of ageCases) {
    await t.step(`age: ${name}`, () => {
      const createdAt = new Date(now - ageMs).toISOString();
      const report = planPackage(
        config,
        "hub",
        pkg,
        new Map([[digest(1), { createTime: createdAt }]]),
        new Map([["build", digest(1)]]),
        now,
      );
      assertEquals(report.candidate_tags, candidate ? 1 : 0, "candidate tags");
      assertEquals(report.kept_tags, candidate ? 0 : 1, "kept tags");
      assertEquals(
        report.skipped.too_new ?? 0,
        candidate ? 0 : 1,
        "too-new tags",
      );
      assertEquals(
        report.delete_tags,
        candidate
          ? [{
            package: pkg,
            tag: "build",
            version: digest(1),
            rule: "history",
            created_at: createdAt,
            action: "would_delete_tag",
          }]
          : [],
        "delete action",
      );
    });
  }
});

Deno.test("version metadata", async (t) => {
  const metadataCases: {
    name: string;
    target: string;
    version?: { createTime?: string; metadata?: { buildTime?: string } };
    reason: string;
  }[] = [
    {
      name: "missing version",
      target: digest(1),
      reason: "incomplete_snapshot",
    },
    {
      name: "invalid digest",
      target: "invalid-digest",
      version: { createTime: daysAgo(90) },
      reason: "incomplete_snapshot",
    },
    {
      name: "short digest",
      target: "sha256:abc",
      version: { createTime: daysAgo(90) },
      reason: "incomplete_snapshot",
    },
    {
      name: "missing createTime",
      target: digest(1),
      version: {},
      reason: "missing_create_time",
    },
    {
      name: "empty createTime",
      target: digest(1),
      version: { createTime: "" },
      reason: "missing_create_time",
    },
    {
      name: "invalid createTime",
      target: digest(1),
      version: { createTime: "invalid" },
      reason: "missing_create_time",
    },
    {
      name: "buildTime cannot replace createTime",
      target: digest(1),
      version: { metadata: { buildTime: daysAgo(90) } },
      reason: "missing_create_time",
    },
  ];

  for (const { name, target, version, reason } of metadataCases) {
    await t.step(`metadata: ${name}`, () => {
      const versions = new Map(version ? [[target, version]] : []);
      const report = planPackage(
        config,
        "hub",
        pkg,
        versions,
        new Map([["build", target]]),
        now,
      );
      assertEquals(report.delete_tags, [], "delete actions");
      assertEquals(report.skipped, { [reason]: 1 }, "skip reason");
      assertEquals(report.versions_losing_all_tags, 0, "untagged versions");
    });
  }
});

Deno.test("policy precedence", async (t) => {
  const deleteRule = {
    ...policy,
    name: "delete",
    include_tag_patterns: ["^master.*$"],
    keep_tag_patterns: [],
  };
  const keepRule = {
    ...policy,
    name: "protect",
    include_tag_patterns: [],
    keep_tag_patterns: ["^master$"],
  };
  const policyCases = [
    {
      name: "keep in the matching include rule",
      rules: [{ ...deleteRule, keep_tag_patterns: ["^master$"] }],
      candidates: 0,
      reason: "protected_tag",
    },
    {
      name: "later keep-only rule wins",
      rules: [deleteRule, keepRule],
      candidates: 0,
      reason: "protected_tag",
    },
    {
      name: "earlier keep-only rule wins",
      rules: [keepRule, deleteRule],
      candidates: 0,
      reason: "protected_tag",
    },
    {
      name: "keep from another package does not leak",
      rules: [deleteRule, {
        ...keepRule,
        package_patterns: ["^other/package$"],
      }],
      candidates: 1,
    },
    {
      name: "keep from another repository does not leak",
      rules: [deleteRule, { ...keepRule, repositories: ["other"] }],
      candidates: 1,
    },
    {
      name: "first matching include sets longer age",
      rules: [
        { ...deleteRule, name: "longer", older_than_days: 360 },
        deleteRule,
      ],
      candidates: 0,
      reason: "too_new",
    },
    {
      name: "later longer age does not override first include",
      rules: [deleteRule, {
        ...deleteRule,
        name: "longer",
        older_than_days: 360,
      }],
      candidates: 1,
    },
    {
      name: "nonmatching include does not set age",
      rules: [{
        ...deleteRule,
        name: "other",
        include_tag_patterns: ["^other$"],
        older_than_days: 360,
      }, deleteRule],
      candidates: 1,
    },
    {
      name: "keep-only rule does not select deletion",
      rules: [keepRule],
      candidates: 0,
      reason: "no_matching_policy",
    },
  ];

  for (const { name, rules, candidates, reason } of policyCases) {
    await t.step(`policy precedence: ${name}`, () => {
      const report = planPackage(
        { ...config, policies: rules },
        "hub",
        pkg,
        oldVersions,
        new Map([["master", digest(1)]]),
        now,
      );
      assertEquals(report.candidate_tags, candidates, "candidate tags");
      assertEquals(
        report.skipped,
        reason ? { [reason]: 1 } : {},
        "skip reasons",
      );
      assertEquals(
        report.delete_tags.map((item) => item.rule),
        candidates ? ["delete"] : [],
        "selected rule",
      );
    });
  }
});

Deno.test("digest protection and independent unprotected aliases", async (t) => {
  const aliasCases: {
    name: string;
    tags: [string, number][];
    include?: string[];
    deleted: string[];
    losing: number;
    retaining: number;
    kept: number;
    unmatched: number;
  }[] = [
    {
      name: "empty tags",
      tags: [],
      deleted: [],
      losing: 0,
      retaining: 0,
      kept: 0,
      unmatched: 0,
    },
    {
      name: "single orphan tag needs no describe pair",
      tags: [["feature-fts-abcdef1", 1]],
      deleted: ["feature-fts-abcdef1"],
      losing: 1,
      retaining: 0,
      kept: 0,
      unmatched: 0,
    },
    {
      name: "multiple candidate aliases count one version",
      tags: [["branch-sha", 1], ["describe-sha", 1], [
        "custom-rust_linux_amd64",
        1,
      ]],
      deleted: ["branch-sha", "custom-rust_linux_amd64", "describe-sha"],
      losing: 1,
      retaining: 0,
      kept: 0,
      unmatched: 0,
    },
    {
      name: "protected alias protects all siblings",
      tags: [["master", 1], ["master-abcdef1", 1], ["v9.0.0", 1]],
      deleted: [],
      losing: 0,
      retaining: 0,
      kept: 3,
      unmatched: 0,
    },
    {
      name: "keep alias outside include protects its digest",
      tags: [["master-abcdef1", 1], ["master", 1]],
      include: ["^master-[0-9a-f]+$"],
      deleted: [],
      losing: 0,
      retaining: 0,
      kept: 1,
      unmatched: 1,
    },
    {
      name: "later-sorting release alias protects earlier candidate",
      tags: [["a-build", 1], ["v9.0.0", 1]],
      deleted: [],
      losing: 0,
      retaining: 0,
      kept: 2,
      unmatched: 0,
    },
    {
      name: "keep digest does not protect another build of the same branch",
      tags: [["master-aaaaaaa", 1], ["master-bbbbbbb", 2], ["master", 2]],
      deleted: ["master-aaaaaaa"],
      losing: 1,
      retaining: 0,
      kept: 2,
      unmatched: 0,
    },
    {
      name: "unmatched alias remains",
      tags: [["master-abcdef1", 1], ["custom-pin", 1]],
      include: ["^master-[0-9a-f]+$"],
      deleted: ["master-abcdef1"],
      losing: 0,
      retaining: 1,
      kept: 0,
      unmatched: 1,
    },
    {
      name: "fully untagged and retained versions coexist",
      tags: [["a-build", 1], ["b-build", 2], ["master", 2]],
      deleted: ["a-build"],
      losing: 1,
      retaining: 0,
      kept: 2,
      unmatched: 0,
    },
    {
      name: "newest old version is also selected",
      tags: [["older-build", 1], ["newest-build", 2]],
      deleted: ["newest-build", "older-build"],
      losing: 2,
      retaining: 0,
      kept: 0,
      unmatched: 0,
    },
  ];

  for (
    const { name, tags, include, deleted, losing, retaining, kept, unmatched }
      of aliasCases
  ) {
    await t.step(`alias independence: ${name}`, () => {
      const scoped = {
        ...config,
        policies: [{
          ...policy,
          include_tag_patterns: include ?? policy.include_tag_patterns,
        }],
      };
      const versions = new Map([[digest(1), { createTime: daysAgo(90) }], [
        digest(2),
        { createTime: daysAgo(60) },
      ]]);
      const report = planPackage(
        scoped,
        "hub",
        pkg,
        versions,
        new Map(tags.map(([tag, version]) => [tag, digest(version)])),
        now,
      );
      assertEquals(
        report.delete_tags.map((item) => item.tag),
        deleted,
        "candidate aliases",
      );
      assertEquals(
        report.candidate_tags,
        deleted.length,
        "candidate tag count",
      );
      assertEquals(
        report.versions_losing_all_tags,
        losing,
        "versions losing all tags",
      );
      assertEquals(
        report.candidate_versions_retaining_tags,
        retaining,
        "versions retaining aliases",
      );
      assertEquals(report.kept_tags, kept, "kept tags");
      assertEquals(
        report.skipped.no_matching_policy ?? 0,
        unmatched,
        "unmatched tags",
      );
    });
  }
});

Deno.test("summary details", async (t) => {
  const summaryCases = [
    { name: "no details", limit: 0, shown: 0, omitted: 3 },
    { name: "partial first package", limit: 1, shown: 1, omitted: 2 },
    { name: "global limit across packages", limit: 2, shown: 2, omitted: 1 },
    { name: "all details", limit: 3, shown: 3, omitted: 0 },
    { name: "limit larger than report", limit: 10, shown: 3, omitted: 0 },
    { name: "default limit", limit: undefined, shown: 3, omitted: 0 },
  ];

  for (const { name, limit, shown, omitted } of summaryCases) {
    await t.step(`summary: ${name}`, () => {
      const first = planPackage(
        config,
        "hub",
        pkg,
        oldVersions,
        new Map([["a-build", digest(1)]]),
        now,
      );
      const second = planPackage(
        config,
        "hub",
        pkg,
        oldVersions,
        new Map([["b-build", digest(1)], ["c-build", digest(1)]]),
        now,
      );
      const output = markdown({
        totals: {
          repositories: 2,
          packages: 2,
          candidate_tags: 3,
          delete_requests_sent: 0,
        },
        summary_max_tag_details: limit,
        repositories: {
          "us/hub": { packages: { [pkg]: first } },
          "us/hub-enterprise": { packages: { [pkg]: second } },
        },
      });
      for (
        const text of [
          "Decision summary",
          "Package summary",
          "Candidate tag details",
          "Versions losing last tag",
          "Candidate versions keeping another tag",
          "Delete requests sent:",
          `${shown} tag details are shown here; ${omitted} additional details`,
        ]
      ) {
        assertEquals(output.includes(text), true, `summary contains ${text}`);
      }
      const visibleTags = ["a-build", "b-build", "c-build"].filter((tag) =>
        output.includes(`\`${tag}\``)
      ).length;
      assertEquals(visibleTags, shown, "global detail limit");
    });
  }
});

Deno.test("summary: empty inventory renders without undefined metrics", () => {
  const empty = planPackage(config, "hub", pkg, new Map(), new Map(), now);
  const output = markdown({
    totals: { candidate_tags: 0, delete_requests_sent: 0 },
    repositories: { "us/hub": { packages: { [pkg]: empty } } },
  });
  assertEquals(
    output.includes(
      "0 tag details are shown here; 0 additional details",
    ),
    true,
    "empty summary",
  );
  assertEquals(output.includes("undefined"), false, "defined metrics");
});

Deno.test("tidbx nextgen and TiProxy tag classification", async (t) => {
  const cases: {
    name: string;
    tag: string;
    tiproxy?: boolean;
    expected: "delete" | "protected" | "unmatched";
  }[] = [
    {
      name: "main nextgen build",
      tag: "main-abcdef1-nextgen",
      expected: "delete",
    },
    {
      name: "master legacy profile build",
      tag: "master-abcdef1-next-gen",
      expected: "delete",
    },
    {
      name: "nextgen release branch with appended profile",
      tag: "release-nextgen-202611-abcdef1-nextgen_linux_amd64",
      expected: "delete",
    },
    {
      name: "feature branch build",
      tag: "feature-fts-abcdef1-next-gen_linux_arm64",
      expected: "delete",
    },
    {
      name: "dedicated branch build",
      tag: "dedicated-tenant-abcdef1-nextgen_darwin_amd64",
      expected: "delete",
    },
    {
      name: "cloud-engine branch build",
      tag: "cloud-engine-abcdef1-next-gen_darwin_arm64",
      expected: "delete",
    },
    {
      name: "embedded profile branch",
      tag: "release-nextgen-abcdef1",
      expected: "delete",
    },
    {
      name: "dated nextgen branch build",
      tag: "release-nextgen-202611-abcdef1_linux_amd64",
      expected: "delete",
    },
    {
      name: "dated legacy branch build",
      tag: "release-next-gen-202611-abcdef1_linux_arm64",
      expected: "delete",
    },
    {
      name: "embedded profile in arbitrary ref",
      tag: "feature-nextgen-fts-abcdef1",
      expected: "delete",
    },
    {
      name: "ref already contains profile",
      tag: "nextgen-abcdef1",
      expected: "delete",
    },
    {
      name: "producer adds profile to legacy branch spelling",
      tag: "release-next-gen-202611-abcdef1-nextgen",
      expected: "delete",
    },
    { name: "six-digit SHA", tag: "master-abcdef-nextgen", expected: "delete" },
    {
      name: "ten-digit SHA",
      tag: "master-abcdef1234-next-gen",
      expected: "delete",
    },
    {
      name: "five-digit SHA",
      tag: "master-abcde-nextgen",
      expected: "unmatched",
    },
    {
      name: "eleven-digit SHA",
      tag: "master-abcdef12345-nextgen",
      expected: "unmatched",
    },
    {
      name: "non-hex SHA",
      tag: "master-abcdeg1-nextgen",
      expected: "unmatched",
    },
    {
      name: "classic profile absent",
      tag: "master-abcdef1",
      expected: "unmatched",
    },
    {
      name: "enterprise profile",
      tag: "master-abcdef1-enterprise",
      expected: "unmatched",
    },
    {
      name: "unsupported platform",
      tag: "master-abcdef1-nextgen_linux_riscv64",
      expected: "unmatched",
    },
    {
      name: "trailing junk",
      tag: "master-abcdef1-nextgen_linux_amd64-extra",
      expected: "unmatched",
    },
    {
      name: "calendar describe nextgen",
      tag: "v26.3.1-2-gabcdef1-nextgen",
      expected: "delete",
    },
    {
      name: "calendar describe legacy profile",
      tag: "v26.3.1-2-gabcdef1-next-gen_linux_arm64",
      expected: "delete",
    },
    {
      name: "prerelease describe with profile suffix",
      tag: "v9.0.0-beta.2.pre-11-gabcdef1-nextgen",
      expected: "delete",
    },
    {
      name: "describe from nextgen ref",
      tag: "v8.5.4-nextgen-2-gabcdef1",
      expected: "delete",
    },
    {
      name: "describe from dated nextgen ref",
      tag: "v8.5.4-nextgen.202611.1-2-gabcdef1_linux_amd64",
      expected: "delete",
    },
    {
      name: "describe from dated legacy ref",
      tag: "v8.5.4-next-gen.202611.1-2-gabcdef1_linux_arm64",
      expected: "delete",
    },
    {
      name: "full describe SHA",
      tag: `v26.3.1-2-g${"a".repeat(40)}-nextgen`,
      expected: "delete",
    },
    {
      name: "full embedded-profile describe SHA",
      tag: `v8.5.4-nextgen.202611.1-2-g${"a".repeat(40)}`,
      expected: "delete",
    },
    {
      name: "oversized describe SHA",
      tag: `v26.3.1-2-g${"a".repeat(41)}-nextgen`,
      expected: "unmatched",
    },
    {
      name: "non-semver describe",
      tag: "nightly-2-gabcdef1-nextgen",
      expected: "unmatched",
    },
    {
      name: "profile-less calendar describe",
      tag: "v26.3.1-2-gabcdef1",
      expected: "unmatched",
    },
    { name: "floating main", tag: "main-nextgen", expected: "protected" },
    {
      name: "floating master",
      tag: "master-next-gen_linux_amd64",
      expected: "protected",
    },
    {
      name: "classic release branch is not a nextgen floating ref",
      tag: "release-8.5-nextgen",
      expected: "unmatched",
    },
    {
      name: "classic beta release branch is not a nextgen floating ref",
      tag: "release-9.0-beta.2-nextgen",
      expected: "unmatched",
    },
    {
      name: "floating dedicated branch",
      tag: "dedicated-nextgen",
      expected: "protected",
    },
    {
      name: "floating cloud-engine branch",
      tag: "cloud-engine-next-gen",
      expected: "protected",
    },
    {
      name: "floating feature branch",
      tag: "feature-fts-nextgen",
      expected: "protected",
    },
    {
      name: "floating nextgen release",
      tag: "release-nextgen",
      expected: "protected",
    },
    {
      name: "branch month is not a SHA",
      tag: "release-nextgen-202611_linux_amd64",
      expected: "protected",
    },
    {
      name: "legacy branch month is not a SHA",
      tag: "release-next-gen-202611_linux_arm64",
      expected: "protected",
    },
    {
      name: "legacy branch with appended profile",
      tag: "release-next-gen-202611-nextgen",
      expected: "protected",
    },
    { name: "calendar release", tag: "v26.3.1-nextgen", expected: "protected" },
    {
      name: "legacy calendar release",
      tag: "v26.3.1-next-gen_linux_amd64",
      expected: "protected",
    },
    {
      name: "calendar release ref plus SHA",
      tag: "v26.3.1-abcdef1-nextgen_linux_arm64",
      expected: "protected",
    },
    {
      name: "nextgen dated release",
      tag: "v8.5.4-nextgen.202611.1",
      expected: "protected",
    },
    {
      name: "nextgen dated release ref plus SHA",
      tag: "v8.5.4-nextgen.202611.1-abcdef1",
      expected: "protected",
    },
    { name: "classic release in tidbx", tag: "v8.5.4", expected: "protected" },
    { name: "unclassified pin", tag: "custom-pin", expected: "unmatched" },
    {
      name: "TiProxy main build without profile",
      tiproxy: true,
      tag: "main-abcdef1",
      expected: "delete",
    },
    {
      name: "TiProxy dated branch build",
      tiproxy: true,
      tag: "release-nextgen-202611-abcdef1_linux_amd64",
      expected: "delete",
    },
    {
      name: "TiProxy legacy branch build",
      tiproxy: true,
      tag: "release-next-gen-202611-abcdef1_linux_arm64",
      expected: "delete",
    },
    {
      name: "TiProxy calendar describe without profile",
      tiproxy: true,
      tag: "v26.3.1-2-gabcdef1",
      expected: "delete",
    },
    {
      name: "TiProxy nextgen describe without extra suffix",
      tiproxy: true,
      tag: "v8.5.4-nextgen.202611.1-2-gabcdef1_linux_amd64",
      expected: "delete",
    },
    {
      name: "TiProxy legacy describe without extra suffix",
      tiproxy: true,
      tag: "v8.5.4-next-gen.202611.1-2-gabcdef1",
      expected: "delete",
    },
    {
      name: "TiProxy full describe SHA",
      tiproxy: true,
      tag: `v26.3.1-2-g${"a".repeat(40)}`,
      expected: "delete",
    },
    {
      name: "TiProxy floating main",
      tiproxy: true,
      tag: "main",
      expected: "protected",
    },
    {
      name: "TiProxy does not protect a classic release branch in tidbx",
      tiproxy: true,
      tag: "release-8.5",
      expected: "unmatched",
    },
    {
      name: "TiProxy branch month is not a SHA",
      tiproxy: true,
      tag: "release-nextgen-202611_linux_amd64",
      expected: "protected",
    },
    {
      name: "TiProxy legacy branch month",
      tiproxy: true,
      tag: "release-next-gen-202611",
      expected: "protected",
    },
    {
      name: "TiProxy calendar release without profile",
      tiproxy: true,
      tag: "v26.3.1",
      expected: "protected",
    },
    {
      name: "TiProxy calendar release ref plus SHA",
      tiproxy: true,
      tag: "v26.3.1-abcdef1_linux_amd64",
      expected: "protected",
    },
    {
      name: "TiProxy nextgen release",
      tiproxy: true,
      tag: "v8.5.4-nextgen.202611.1",
      expected: "protected",
    },
    {
      name: "TiProxy nextgen release ref plus SHA",
      tiproxy: true,
      tag: "v8.5.4-nextgen.202611.1-abcdef1",
      expected: "protected",
    },
    {
      name: "TiProxy does not use appended nextgen profile",
      tiproxy: true,
      tag: "main-abcdef1-nextgen",
      expected: "unmatched",
    },
    {
      name: "TiProxy appended legacy profile",
      tiproxy: true,
      tag: "v26.3.1-2-gabcdef1-next-gen",
      expected: "unmatched",
    },
    {
      name: "TiProxy enterprise profile",
      tiproxy: true,
      tag: "main-abcdef1-enterprise",
      expected: "unmatched",
    },
  ];
  const broadIncludeConfig = {
    ...realConfig,
    policies: realConfig.policies.map((rule) => ({
      ...rule,
      include_tag_patterns: ["^.*$"],
    })),
  };
  for (const { name, tag, tiproxy, expected } of cases) {
    await t.step(name, () => {
      const packageNames = tiproxy
        ? ["pingcap/tiproxy/image", "pingcap/tiproxy/package"]
        : [pkg];
      for (const packageName of packageNames) {
        const tags = new Map([[tag, digest(1)]]);
        const report = planPackage(
          realConfig,
          "tidbx",
          packageName,
          realVersions,
          tags,
          now,
        );
        const rule = tiproxy ? "tidbx-tiproxy-builds" : "tidbx-nextgen-builds";
        assertEquals(
          report.delete_tags.map((item) => ({
            tag: item.tag,
            rule: item.rule,
          })),
          expected === "delete" ? [{ tag, rule }] : [],
          `${packageName} candidates`,
        );
        const broad = planPackage(
          broadIncludeConfig,
          "tidbx",
          packageName,
          realVersions,
          tags,
          now,
        );
        assertEquals(
          broad.skipped.protected_tag ?? 0,
          expected === "protected" ? 1 : 0,
          `${packageName} keep protection`,
        );
        assertEquals(
          broad.candidate_tags,
          expected === "protected" ? 0 : 1,
          `${packageName} broad include`,
        );
      }
    });
  }
});

Deno.test("tidbx package and repository boundaries", async (t) => {
  const cases = [
    {
      repository: "tidbx",
      packageName: "pingcap/ticdc/image",
      tag: "master-abcdef1-nextgen",
      rule: "tidbx-nextgen-builds",
    },
    {
      repository: "tidbx",
      packageName: "pingcap/tiflow/images/dm",
      tag: "master-abcdef1-next-gen",
      rule: "tidbx-nextgen-builds",
    },
    {
      repository: "tidbx",
      packageName: "tikv/pd/image",
      tag: "master-abcdef1-nextgen",
      rule: "tidbx-nextgen-builds",
    },
    {
      repository: "tidbx",
      packageName: "tikv/tikv/image",
      tag: "master-abcdef1-nextgen",
      rule: "tidbx-nextgen-builds",
    },
    {
      repository: "tidbx",
      packageName: "pingcap/tidb/images/tidb-server",
      tag: "master-abcdef1-nextgen",
      rule: "tidbx-nextgen-builds",
    },
    {
      repository: "tidbx",
      packageName: "pingcap/tidb/images/tidb-lightning",
      tag: "master-abcdef1-nextgen",
      rule: "tidbx-nextgen-builds",
    },
    {
      repository: "tidbx",
      packageName: "pingcap/tidb/images/dumpling",
      tag: "master-abcdef1-nextgen",
      rule: "tidbx-nextgen-builds",
    },
    {
      repository: "tidbx",
      packageName: "pingcap/tiflash/image",
      tag: "master-abcdef1-nextgen",
      rule: "tidbx-nextgen-builds",
    },
    {
      repository: "tidbx",
      packageName: "pingcap/tidb/package",
      tag: "release-nextgen-202611-abcdef1_darwin_arm64",
      rule: "tidbx-nextgen-builds",
    },
    {
      repository: "tidbx",
      packageName: "pingcap/tiproxy/image",
      tag: "main-abcdef1",
      rule: "tidbx-tiproxy-builds",
    },
    {
      repository: "tidbx",
      packageName: "pingcap/tiproxy/package",
      tag: "main-abcdef1_linux_amd64",
      rule: "tidbx-tiproxy-builds",
    },
    {
      repository: "tidbx",
      packageName: "pingcap/tiproxy/image",
      tag: "main-abcdef1-nextgen",
      rule: null,
    },
    {
      repository: "tidbx",
      packageName: "pingcap/tiproxy/custom",
      tag: "main-abcdef1-nextgen",
      rule: null,
    },
    {
      repository: "hub",
      packageName: pkg,
      tag: "main-abcdef1-nextgen",
      rule: null,
    },
    {
      repository: "hub-enterprise",
      packageName: pkg,
      tag: "main-abcdef1-next-gen",
      rule: null,
    },
    {
      repository: "serverless",
      packageName: pkg,
      tag: "main-abcdef1-nextgen",
      rule: null,
    },
  ];
  for (const { repository, packageName, tag, rule } of cases) {
    await t.step(`${repository}/${packageName}:${tag}`, () => {
      const report = planPackage(
        realConfig,
        repository,
        packageName,
        realVersions,
        new Map([[tag, digest(1)]]),
        now,
      );
      assertEquals(
        report.delete_tags.map((item) => item.rule),
        rule ? [rule] : [],
        "selected policy",
      );
    });
  }
});

Deno.test("tidbx generated alias sets and retention age", async (t) => {
  // These sets come from rendering build-package-images.sh.tmpl; no images are pushed.
  const cases = [
    {
      name: "nextgen and legacy aliases coexist with floating branch tags",
      packageName: pkg,
      tags: [
        "master-abcdef1-nextgen_linux_amd64",
        "master-abcdef1-next-gen_linux_amd64",
        "master-nextgen_linux_amd64",
        "master-next-gen_linux_amd64",
        "v26.3.1-2-gabcdef1-nextgen_linux_amd64",
        "v26.3.1-2-gabcdef1-next-gen_linux_amd64",
      ],
      age: 31,
      candidates: 0,
      losing: 0,
    },
    {
      name: "old nextgen alias set loses all tags",
      packageName: pkg,
      tags: [
        "master-abcdef1-nextgen_linux_amd64",
        "master-abcdef1-next-gen_linux_amd64",
        "v26.3.1-2-gabcdef1-nextgen_linux_amd64",
        "v26.3.1-2-gabcdef1-next-gen_linux_amd64",
      ],
      age: 31,
      candidates: 4,
      losing: 1,
    },
    {
      name: "embedded profile branch protects its entire digest",
      packageName: pkg,
      tags: [
        "release-nextgen-202611-abcdef1_linux_amd64",
        "release-nextgen-202611_linux_amd64",
        "v8.5.4-nextgen.202611.1-2-gabcdef1_linux_amd64",
      ],
      age: 31,
      candidates: 0,
      losing: 0,
    },
    {
      name: "TiProxy dated branch protects its entire digest",
      packageName: "pingcap/tiproxy/image",
      tags: [
        "release-nextgen-202611-abcdef1_linux_amd64",
        "release-nextgen-202611_linux_amd64",
        "v26.3.1-2-gabcdef1_linux_amd64",
      ],
      age: 31,
      candidates: 0,
      losing: 0,
    },
    {
      name: "nextgen exact age threshold",
      packageName: pkg,
      tags: ["master-abcdef1-nextgen"],
      age: 30,
      candidates: 1,
      losing: 1,
    },
    {
      name: "recent nextgen build",
      packageName: pkg,
      tags: ["master-abcdef1-nextgen"],
      age: 29,
      candidates: 0,
      losing: 0,
    },
    {
      name: "TiProxy exact age threshold",
      packageName: "pingcap/tiproxy/image",
      tags: ["main-abcdef1"],
      age: 30,
      candidates: 1,
      losing: 1,
    },
    {
      name: "recent TiProxy build",
      packageName: "pingcap/tiproxy/image",
      tags: ["main-abcdef1"],
      age: 29,
      candidates: 0,
      losing: 0,
    },
  ];
  for (const { name, packageName, tags, age, candidates, losing } of cases) {
    await t.step(name, () => {
      const versions = new Map([[digest(1), { createTime: daysAgo(age) }]]);
      const report = planPackage(
        realConfig,
        "tidbx",
        packageName,
        versions,
        new Map(tags.map((tag) => [tag, digest(1)])),
        now,
      );
      assertEquals(report.candidate_tags, candidates, "candidate aliases");
      assertEquals(
        report.versions_losing_all_tags,
        losing,
        "versions losing all aliases",
      );
      assertEquals(
        report.candidate_versions_retaining_tags,
        candidates > 0 && losing === 0 ? 1 : 0,
        "versions retaining aliases",
      );
    });
  }
});

Deno.test("tidbx floating release dates and hotfix branches", async (t) => {
  const cases = [
    { name: "new six-digit month", branch: "release-nextgen-202611" },
    { name: "legacy eight-digit date", branch: "release-nextgen-20251023" },
    {
      name: "observed hotfix branch",
      branch: "release-nextgen-26.3.9-20261207",
    },
    {
      name: "legacy profile spelling with month",
      branch: "release-next-gen-202611",
    },
    {
      name: "legacy profile spelling with date",
      branch: "release-next-gen-20251023",
    },
    {
      name: "legacy profile spelling with hotfix",
      branch: "release-next-gen-26.3.9-20261207",
    },
  ];
  const ages = [
    { name: "old", days: 31, eligible: true },
    { name: "exact threshold", days: 30, eligible: true },
    { name: "recent", days: 3, eligible: false },
  ];
  const packageNames = [
    "pingcap/tidb/images/tidb-server",
    "pingcap/tiproxy/image",
    "pingcap/tiproxy/package",
  ];
  const broadIncludeConfig = {
    ...realConfig,
    policies: realConfig.policies.map((rule) => ({
      ...rule,
      include_tag_patterns: ["^.*$"],
    })),
  };
  for (const { name, branch } of cases) {
    for (const age of ages) {
      await t.step(`${name}: ${age.name}`, () => {
        const floating = [
          branch,
          `${branch}_linux_amd64`,
          `${branch}_linux_arm64`,
        ];
        const historical = [
          `${branch}-029f8b6`,
          `${branch}-029f8b6_linux_amd64`,
          `${branch}-029f8b6_linux_arm64`,
        ].sort();
        const versions = new Map([[digest(1), {
          createTime: daysAgo(age.days),
        }]]);
        const tags = new Map(
          [...floating, ...historical].map((tag) => [tag, digest(1)]),
        );
        for (const packageName of packageNames) {
          const report = planPackage(
            realConfig,
            "tidbx",
            packageName,
            versions,
            tags,
            now,
          );
          assertEquals(
            report.delete_tags.map((item) => item.tag),
            [],
            `${packageName} protects all aliases on a kept digest`,
          );
          assertEquals(
            report.kept_tags,
            6,
            `${packageName} protects floating refs and their exact aliases`,
          );
          assertEquals(
            report.skipped.protected_tag,
            3,
            `${packageName} explicitly protects all floating refs`,
          );
          assertEquals(
            report.skipped.protected_digest,
            3,
            `${packageName} protects historical aliases via their digest`,
          );
          assertEquals(
            report.versions_losing_all_tags,
            0,
            `${packageName} remains tagged`,
          );
          assertEquals(
            report.candidate_versions_retaining_tags,
            0,
            `${packageName} has no candidates on protected digests`,
          );
          const broad = planPackage(
            broadIncludeConfig,
            "tidbx",
            packageName,
            versions,
            tags,
            now,
          );
          assertEquals(
            broad.skipped.protected_tag,
            3,
            `${packageName} keeps refs even with broad includes`,
          );
          const historyOnly = planPackage(
            realConfig,
            "tidbx",
            packageName,
            versions,
            new Map(historical.map((tag) => [tag, digest(1)])),
            now,
          );
          assertEquals(
            historyOnly.versions_losing_all_tags,
            age.eligible ? 1 : 0,
            `${packageName} historical aliases are not protected by a prefix match`,
          );
        }
      });
    }
  }
});

Deno.test("tidbx dated floating branches with appended profile aliases", async (t) => {
  const cases = [
    { branch: "release-nextgen-202611", profile: "nextgen" },
    { branch: "release-nextgen-20251023", profile: "next-gen" },
    { branch: "release-next-gen-20251023", profile: "nextgen" },
    { branch: "release-nextgen-26.3.9-20261207", profile: "next-gen" },
    { branch: "release-next-gen-26.3.9-20261207", profile: "nextgen" },
  ];
  for (const { branch, profile } of cases) {
    await t.step(`${branch}-${profile}`, () => {
      const floating = `${branch}-${profile}_linux_amd64`;
      const historical = `${branch}-029f8b6-${profile}_linux_amd64`;
      const report = planPackage(
        realConfig,
        "tidbx",
        pkg,
        realVersions,
        new Map([[floating, digest(1)], [historical, digest(1)]]),
        now,
      );
      assertEquals(
        report.delete_tags.map((item) => item.tag),
        [],
        "floating ref protects its ref-plus-SHA alias",
      );
      assertEquals(
        report.skipped.protected_tag,
        1,
        "dated floating ref remains protected",
      );
      assertEquals(
        report.skipped.protected_digest,
        1,
        "exact alias inherits digest protection",
      );
      assertEquals(
        report.versions_losing_all_tags,
        0,
        "floating alias keeps the version tagged",
      );
    });
  }
});

Deno.test("nextgen exact deployment tags follow their kept digest", async (t) => {
  const branch = "release-nextgen-26.3.9-20261207";
  const exact = `${branch}-029f8b6`;
  const describe = "v26.3.9-1-g029f8b66fb-nextgen";
  const oldExact = `${branch}-aaaaaaa`;
  const oldDescribe = "v26.3.9-1-gaaaaaaa123-nextgen";
  const cases: {
    name: string;
    tags: [string, number][];
    deleted: string[];
    losing: number;
    protectedAliases: number;
  }[] = [
    {
      name:
        "latest multi-arch build keeps all three tags beyond the age threshold",
      tags: [[branch, 1], [exact, 1], [describe, 1]],
      deleted: [],
      losing: 0,
      protectedAliases: 2,
    },
    {
      name: "keep works when the branch tag is read after the exact tags",
      tags: [[describe, 1], [exact, 1], [branch, 1]],
      deleted: [],
      losing: 0,
      protectedAliases: 2,
    },
    {
      name: "moving the branch tag permits cleanup only on the previous digest",
      tags: [[oldExact, 1], [oldDescribe, 1], [branch, 2], [exact, 2], [
        describe,
        2,
      ]],
      deleted: [oldExact, oldDescribe].sort(),
      losing: 1,
      protectedAliases: 2,
    },
    {
      name:
        "each platform and the multi-arch index retain their own exact aliases",
      tags: [
        [branch, 1],
        [exact, 1],
        [describe, 1],
        [`${branch}_linux_amd64`, 2],
        [`${exact}_linux_amd64`, 2],
        [`${describe}_linux_amd64`, 2],
        [`${branch}_linux_arm64`, 3],
        [`${exact}_linux_arm64`, 3],
        [`${describe}_linux_arm64`, 3],
      ],
      deleted: [],
      losing: 0,
      protectedAliases: 6,
    },
    {
      name: "without a keep alias the exact tags become age-based candidates",
      tags: [[exact, 1], [describe, 1]],
      deleted: [exact, describe].sort(),
      losing: 1,
      protectedAliases: 0,
    },
  ];
  const versions = new Map(
    [1, 2, 3].map((n) => [digest(n), { createTime: daysAgo(361) }]),
  );
  for (const { name, tags, deleted, losing, protectedAliases } of cases) {
    await t.step(name, () => {
      const report = planPackage(
        realConfig,
        "tidbx",
        "pingcap/tidb/images/tidb-server",
        versions,
        new Map(tags.map(([tag, n]) => [tag, digest(n)])),
        now,
      );
      assertEquals(
        report.delete_tags.map((item) => item.tag),
        deleted,
        "only unprotected digest aliases can be candidates",
      );
      assertEquals(
        report.skipped.protected_digest ?? 0,
        protectedAliases,
        "exact deployment aliases inherit keep protection",
      );
      assertEquals(
        report.versions_losing_all_tags,
        losing,
        "only old unprotected versions lose all tags",
      );
    });
  }
});

Deno.test("keep-only policy protects sibling aliases only within its scope", async (t) => {
  const deleteRule = {
    ...policy,
    name: "delete",
    include_tag_patterns: ["^build$"],
    keep_tag_patterns: [],
  };
  const keepRule = {
    ...policy,
    name: "keep",
    include_tag_patterns: [],
    keep_tag_patterns: ["^pin$"],
  };
  const cases = [
    {
      name: "keep in later rule",
      rules: [deleteRule, keepRule],
      pinDigest: 1,
      deleted: [],
    },
    {
      name: "keep in earlier rule",
      rules: [keepRule, deleteRule],
      pinDigest: 1,
      deleted: [],
    },
    {
      name: "different package keep cannot protect this digest",
      rules: [deleteRule, {
        ...keepRule,
        package_patterns: ["^other/package$"],
      }],
      pinDigest: 1,
      deleted: ["build"],
    },
    {
      name: "different repository keep cannot protect this digest",
      rules: [deleteRule, { ...keepRule, repositories: ["other"] }],
      pinDigest: 1,
      deleted: ["build"],
    },
    {
      name: "different digest keep cannot protect this build",
      rules: [deleteRule, keepRule],
      pinDigest: 2,
      deleted: ["build"],
    },
  ];
  const versions = new Map(
    [1, 2].map((n) => [digest(n), { createTime: daysAgo(90) }]),
  );
  for (const { name, rules, pinDigest, deleted } of cases) {
    await t.step(name, () => {
      const report = planPackage(
        { ...config, policies: rules },
        "hub",
        pkg,
        versions,
        new Map([["build", digest(1)], ["pin", digest(pinDigest)]]),
        now,
      );
      assertEquals(
        report.delete_tags.map((item) => item.tag),
        deleted,
        "digest protection scope",
      );
      assertEquals(
        report.skipped.protected_digest ?? 0,
        deleted.length ? 0 : 1,
        "keep alias outside include still protects siblings",
      );
    });
  }
});

Deno.test("automation follows policy and local runs default to preview", () => {
  for (const c of [config, executeConfig]) {
    assertEquals(executionMode(c, ["--use-config-mode", "--summary"]), c.mode);
    assertEquals(executionMode(c, []), "dry_run");
    assertEquals(executionMode(c, ["--dry-run"]), "dry_run");
    assertThrows(() => executionMode(c, ["--execute", "--dry-run"]), Error);
    assertThrows(
      () => executionMode(c, ["--use-config-mode", "--execute"]),
      Error,
    );
    assertThrows(
      () => executionMode(c, ["--use-config-mode", "--dry-run"]),
      Error,
    );
  }
  assertEquals(executionMode(executeConfig, ["--execute"]), "execute");
  assertThrows(() => executionMode(config, ["--execute"]), Error);
});

Deno.test("dry_run blocks direct execution before any GAR request", async () => {
  const runtime = { workers: 1, summaryMaxTagDetails: 1000 };
  await assertRejects(
    () => scan(config, runtime, "execute", "fixture"),
    Error,
    "execution disabled",
  );
  await assertRejects(
    () => executePlans(config, [], 1),
    Error,
    "execution disabled",
  );
  await assertRejects(
    () => new GAR(config, "fixture", "hub").deleteTag("pkg", "tag"),
    Error,
    "execution disabled",
  );
});

Deno.test("execution revalidates each candidate before deleting", async (t) => {
  const cases = [
    {
      name: "old unprotected tag",
      expected: "deleted_tag",
      requests: 1,
      deleted: 1,
    },
    {
      name: "target moved",
      target: digest(2),
      expected: "skipped_changed_or_missing_tag",
    },
    {
      name: "target missing",
      target: null,
      expected: "skipped_changed_or_missing_tag",
    },
    {
      name: "alias missing",
      missingAlias: true,
      expected: "skipped_changed_or_missing_tag",
    },
    {
      name: "new protected alias",
      keep: true,
      expected: "skipped_revalidation",
    },
    { name: "recent metadata", age: 1, expected: "skipped_revalidation" },
    {
      name: "missing metadata",
      missingVersion: true,
      expected: "skipped_revalidation",
    },
    {
      name: "deleted concurrently",
      deleteMissing: true,
      expected: "skipped_missing_at_delete",
      requests: 1,
    },
    {
      name: "read error",
      readError: true,
      expected: "revalidation_failed",
      failed: 1,
    },
    {
      name: "delete error",
      deleteError: true,
      expected: "delete_failed",
      requests: 1,
      failed: 1,
    },
  ];
  for (const item of cases) {
    await t.step(item.name, async () => {
      const calls: string[] = [];
      const client = {
        version: async () => {
          calls.push("version");
          if (item.readError) throw new Error("read failed");
          return item.missingVersion
            ? null
            : { createTime: daysAgo(item.age ?? 90) };
        },
        tags: async () => {
          calls.push("aliases");
          const aliases = new Map(
            item.missingAlias ? [] : [["build", digest(1)]],
          );
          if (item.keep) aliases.set("master", digest(1));
          return aliases;
        },
        tag: async () => {
          calls.push("target");
          return "target" in item ? item.target! : digest(1);
        },
        deleteTag: async () => {
          calls.push("DELETE");
          if (item.deleteError) throw new Error("delete failed");
          return !item.deleteMissing;
        },
      };
      const report = await executePackage(
        executeConfig,
        "hub",
        pkg,
        client,
        planPackage(
          config,
          "hub",
          pkg,
          oldVersions,
          new Map([["build", digest(1)]]),
          now,
        ),
        () => now,
      );
      assertEquals(report.delete_tags[0].action, item.expected);
      assertEquals(report.delete_requests_sent, item.requests ?? 0);
      assertEquals(report.deleted_tags, item.deleted ?? 0);
      assertEquals(report.failed_tags, item.failed ?? 0);
      if (item.requests) {
        assertEquals(calls, ["version", "aliases", "target", "DELETE"]);
      }
    });
  }
});

Deno.test("execution stops a package after an error and rechecks protection for every alias", async (t) => {
  for (const fail of [false, true]) {
    await t.step(
      fail
        ? "failed DELETE stops subsequent candidates"
        : "keep alias added between deletions protects remaining tags",
      async () => {
        let deletes = 0;
        const report = await executePackage(
          executeConfig,
          "hub",
          pkg,
          {
            version: async () => ({ createTime: daysAgo(90) }),
            tags: async () =>
              new Map(
                deletes
                  ? [["b-build", digest(1)], ["master", digest(1)]]
                  : [["a-build", digest(1)], ["b-build", digest(1)]],
              ),
            tag: async () => digest(1),
            deleteTag: async () => {
              deletes++;
              if (fail) throw new Error("forbidden");
              return true;
            },
          },
          planPackage(
            config,
            "hub",
            pkg,
            oldVersions,
            new Map([["a-build", digest(1)], ["b-build", digest(1)]]),
            now,
          ),
          () => now,
        );
        assertEquals(deletes, 1);
        assertEquals(
          report.delete_tags.map((item) => item.action),
          fail
            ? ["delete_failed", "not_attempted_after_error"]
            : ["deleted_tag", "skipped_revalidation"],
        );
      },
    );
  }
});

// Exercise the real HTTP adapter with synthetic GAR responses; no network permission.
Deno.test("GAR scan uses only tag DELETE in execution and publishes partial failures", async (t) => {
  for (const mode of ["dry_run", "execute"] as const) {
    for (
      const failure of [
        "none",
        "delete",
        "inventory",
        "revalidation",
        "protected_on_next_page",
        "version_missing",
        "tag_missing",
        "delete_missing",
      ] as const
    ) {
      await t.step(`${mode}: ${failure}`, async () => {
        const savedFetch = globalThis.fetch;
        const calls: { method: string; url: URL }[] = [];
        const base =
          "https://artifactregistry.googleapis.com/v1/projects/example-builds/locations/us/repositories/hub";
        const packagePath = `${base}/packages/${encodeURIComponent(pkg)}`;
        const versionName = `${packagePath}/versions/${digest(1)}`;
        const tagName = `${packagePath}/tags/build`;
        globalThis.fetch = (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          calls.push({ method, url });
          assertEquals(
            new Headers(init?.headers).get("Authorization"),
            "Bearer fixture-token",
          );
          let body: unknown;
          let status = 200;
          if (method === "DELETE") {
            assertEquals(url.href, tagName);
            status = failure === "delete"
              ? 403
              : failure === "delete_missing"
              ? 404
              : 200;
            body = {};
          } else if (url.href === base) {
            body = { format: "DOCKER", mode: "STANDARD_REPOSITORY" };
          } else if (url.pathname === new URL(`${base}/packages`).pathname) {
            body = { packages: [{ name: packagePath }] };
            if (failure === "inventory") status = 503;
          } else if (
            url.pathname === new URL(`${packagePath}/versions`).pathname
          ) {
            body = {
              versions: [{
                name: versionName,
                createTime: "2020-01-01T00:00:00Z",
              }],
            };
          } else if (url.pathname === new URL(`${packagePath}/tags`).pathname) {
            const filter = url.searchParams.get("filter");
            if (filter) {
              assertEquals(filter, `version="${versionName.split("/v1/")[1]}"`);
            }
            body = filter && failure === "protected_on_next_page"
              ? url.searchParams.get("pageToken") === "second"
                ? {
                  tags: [{
                    name: `${packagePath}/tags/master`,
                    version: versionName,
                  }],
                }
                : {
                  tags: [{ name: tagName, version: versionName }],
                  nextPageToken: "second",
                }
              : { tags: [{ name: tagName, version: versionName }] };
          } else if (
            decodeURIComponent(url.pathname) ===
              decodeURIComponent(new URL(versionName).pathname)
          ) {
            body = { createTime: "2020-01-01T00:00:00Z" };
            if (failure === "revalidation") status = 503;
            if (failure === "version_missing") status = 404;
          } else if (url.href === tagName) {
            body = { name: tagName, version: versionName };
            if (failure === "tag_missing") status = 404;
          } else throw new Error(`Unexpected request: ${url}`);
          return Promise.resolve(
            new Response(JSON.stringify(body), { status }),
          );
        };
        try {
          const policyConfig = { ...config, mode };
          const report = await scan(
            policyConfig,
            { workers: 1, summaryMaxTagDetails: 1000 },
            executionMode(policyConfig, ["--use-config-mode", "--summary"]),
            "fixture-token",
          );
          assertEquals(report.mode, mode);
          const totals = report.totals as Record<string, number>;
          const shouldDelete = mode === "execute" &&
            (failure === "none" || failure === "delete" ||
              failure === "delete_missing");
          assertEquals(
            calls.filter((call) => call.method === "DELETE").length,
            shouldDelete ? 1 : 0,
          );
          assertEquals(totals.delete_requests_sent, shouldDelete ? 1 : 0);
          assertEquals(
            totals.deleted_tags,
            mode === "execute" && failure === "none" ? 1 : 0,
          );
          assertEquals(
            totals.failed_tags,
            mode === "execute" &&
              (failure === "delete" || failure === "revalidation")
              ? 1
              : 0,
          );
          assertEquals(
            (report.errors as string[]).length,
            failure === "inventory" ? 1 : 0,
          );
          const output = markdown(report);
          assertEquals(
            output.includes(
              mode === "execute"
                ? "GAR tag cleanup execution"
                : "GAR tag cleanup dry-run",
            ),
            true,
          );
          if (mode === "execute") {
            assertEquals(output.includes("no tags were deleted"), false);
          }
        } finally {
          globalThis.fetch = savedFetch;
        }
      });
    }
  }
});

Deno.test("GAR refuses to delete tags outside discovered packages", async () => {
  const client = new GAR(executeConfig, "fixture-token", "hub");
  let failed = false;
  try {
    await client.deleteTag("not-discovered", "build");
  } catch {
    failed = true;
  }
  assertEquals(failed, true);
});

Deno.test("execution time budget defers remaining tags without DELETE requests", async () => {
  const unexpected = () => {
    throw new Error("no GAR call is expected after the deadline");
  };
  const report = await executePackage(
    executeConfig,
    "hub",
    pkg,
    {
      version: unexpected,
      tags: unexpected,
      tag: unexpected,
      deleteTag: unexpected,
    },
    planPackage(
      config,
      "hub",
      pkg,
      oldVersions,
      new Map([["build", digest(1)]]),
      now,
    ),
    () => now,
    now,
  );
  assertEquals(report.delete_tags[0].action, "deferred_execution_deadline");
  assertEquals(report.delete_requests_sent, 0);
  assertEquals(report.deferred_tags, 1);
  assertEquals(report.failed_tags, 0);
});

Deno.test("delete worker configuration is bounded independently of inventory workers", () => {
  const args = [
    "--workers",
    "1",
    "--summary-max-tag-details",
    "100",
    "--execution-seconds",
    "1",
  ];
  for (const value of ["1", "32", "64"]) {
    assertEquals(
      runtimeOptions([...args, "--delete-workers", value]).deleteWorkers,
      Number(value),
    );
  }
  for (const value of ["0", "65", "1.5", "NaN"]) {
    assertThrows(
      () => runtimeOptions([...args, "--delete-workers", value]),
      Error,
      "invalid delete worker count",
    );
  }
});

Deno.test("version and alias reads overlap but the target read waits for both", async () => {
  const versionGate = Promise.withResolvers<void>();
  const aliasesGate = Promise.withResolvers<void>();
  const calls: string[] = [];
  const execution = executePackage(
    executeConfig,
    "hub",
    pkg,
    {
      version: async () => {
        calls.push("version");
        await versionGate.promise;
        return { createTime: daysAgo(90) };
      },
      tags: async () => {
        calls.push("aliases");
        await aliasesGate.promise;
        return new Map([["build", digest(1)]]);
      },
      tag: async () => {
        calls.push("target");
        return digest(1);
      },
      deleteTag: async () => {
        calls.push("DELETE");
        return true;
      },
    },
    planPackage(
      config,
      "hub",
      pkg,
      oldVersions,
      new Map([["build", digest(1)]]),
      now,
    ),
    () => now,
  );
  assertEquals(calls, ["version", "aliases"]);
  aliasesGate.resolve();
  await Promise.resolve();
  assertEquals(calls, ["version", "aliases"]);
  versionGate.resolve();
  await execution;
  assertEquals(calls, ["version", "aliases", "target", "DELETE"]);
});

const parallelConfig = {
  ...executeConfig,
  policies: [{
    ...policy,
    repositories: ["hub", "tidbx"],
    package_patterns: ["^.*$"],
  }],
};
const parallelReport = (
  repository: string,
  packageName: string,
  count: number,
) =>
  planPackage(
    parallelConfig,
    repository,
    packageName,
    oldVersions,
    new Map(
      Array.from(
        { length: count },
        (_, index) => [`build-${index.toString().padStart(3, "0")}`, digest(1)],
      ),
    ),
    now,
  );

Deno.test("one global worker pool shares capacity fairly across packages and repositories", async () => {
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];
  let active = 0;
  let peak = 0;
  const plans = [["hub", "large", 20], ["hub", "small", 2], [
    "tidbx",
    "other",
    6,
  ]].map(([repo, name, size]) => {
    const repository = String(repo);
    const packageName = String(name);
    const report = parallelReport(repository, packageName, Number(size));
    return {
      repository,
      packageName,
      report,
      client: {
        version: async () => {
          started.push(`${repository}/${packageName}`);
          active++;
          peak = Math.max(peak, active);
          await gate.promise;
          return { createTime: daysAgo(90) };
        },
        tags: async () =>
          new Map(report.delete_tags.map((item) => [item.tag, item.version])),
        tag: async () => digest(1),
        deleteTag: async () => {
          active--;
          return true;
        },
      },
    };
  });
  const execution = executePlans(parallelConfig, plans, 4, () => now);
  assertEquals(started, ["hub/large", "hub/small", "tidbx/other", "hub/large"]);
  assertEquals(active, 4);
  gate.resolve();
  await execution;
  assertEquals(peak, 4);
  assertEquals(active, 0);
  for (const plan of plans) {
    assertEquals(
      plan.report.delete_tags.every((item) => item.action === "deleted_tag"),
      true,
    );
  }
  for (const workers of [0, 65]) {
    await assertRejects(
      () => executePlans(parallelConfig, [], workers),
      Error,
      "invalid delete worker count",
    );
  }
  await executePlans(parallelConfig, [], 4);
});

Deno.test("a package error prevents another worker from deleting after its final read", async () => {
  const targetGate = Promise.withResolvers<string>();
  const failureStarted = Promise.withResolvers<void>();
  const failed = parallelReport("hub", "failed", 6);
  const healthy = parallelReport("tidbx", "healthy", 3);
  const deleted: string[] = [];
  const client = {
    version: async () => ({ createTime: daysAgo(90) }),
    tags: async (name: string) =>
      new Map(
        (name === "failed" ? failed : healthy).delete_tags.map((
          item,
        ) => [item.tag, item.version]),
      ),
    tag: async (name: string, tag: string) =>
      name === "failed" && tag === "build-001"
        ? await targetGate.promise
        : digest(1),
    deleteTag: async (name: string, tag: string) => {
      deleted.push(`${name}/${tag}`);
      if (name === "failed") {
        failureStarted.resolve();
        throw new Error("forbidden");
      }
      return true;
    },
  };
  const execution = executePlans(
    parallelConfig,
    [
      { repository: "hub", packageName: "failed", report: failed, client },
      { repository: "tidbx", packageName: "healthy", report: healthy, client },
    ],
    3,
    () => now,
  );
  await failureStarted.promise;
  targetGate.resolve(digest(1));
  await execution;
  assertEquals(deleted.filter((tag) => tag.startsWith("failed/")), [
    "failed/build-000",
  ]);
  assertEquals(failed.delete_tags.map((item) => item.action), [
    "delete_failed",
    ...Array(5).fill("not_attempted_after_error"),
  ]);
  assertEquals(
    healthy.delete_tags.every((item) => item.action === "deleted_tag"),
    true,
  );
});

Deno.test("a failed parallel read waits for its sibling before the worker is reused", async () => {
  const aliasGate = Promise.withResolvers<void>();
  const first = parallelReport("hub", "first", 1);
  const second = parallelReport("tidbx", "second", 1);
  const reads: string[] = [];
  const client = {
    version: async (name: string) => {
      reads.push(name);
      if (name === "first") throw new Error("read failed");
      return { createTime: daysAgo(90) };
    },
    tags: async (name: string) => {
      if (name === "first") await aliasGate.promise;
      return new Map([["build-000", digest(1)]]);
    },
    tag: async () => digest(1),
    deleteTag: async () => true,
  };
  const execution = executePlans(
    parallelConfig,
    [
      { repository: "hub", packageName: "first", report: first, client },
      { repository: "tidbx", packageName: "second", report: second, client },
    ],
    1,
    () => now,
  );
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(reads, ["first"]);
  aliasGate.resolve();
  await execution;
  assertEquals(reads, ["first", "second"]);
  assertEquals(first.delete_tags[0].action, "revalidation_failed");
  assertEquals(second.delete_tags[0].action, "deleted_tag");
});

Deno.test("deadline reached during a final target read blocks new DELETE requests", async () => {
  let time = now;
  let deletes = 0;
  const report = parallelReport("hub", "deadline", 4);
  await executePlans(
    parallelConfig,
    [{
      repository: "hub",
      packageName: "deadline",
      report,
      client: {
        version: async () => ({ createTime: daysAgo(90) }),
        tags: async () =>
          new Map(report.delete_tags.map((item) => [item.tag, item.version])),
        tag: async () => {
          time = now + 1;
          return digest(1);
        },
        deleteTag: async () => {
          deletes++;
          return true;
        },
      },
    }],
    2,
    () => time,
    now + 1,
  );
  assertEquals(deletes, 0);
  assertEquals(
    report.delete_tags.every((item) =>
      item.action === "deferred_execution_deadline"
    ),
    true,
  );
});

Deno.test("scan applies the configured deletion cap once across all repositories", async () => {
  const savedFetch = globalThis.fetch;
  const gate = Promise.withResolvers<void>();
  const firstBatch = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  const startedRepositories: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname);
    const repository = /repositories\/([^/]+)/.exec(path)![1];
    const base =
      `https://artifactregistry.googleapis.com/v1/projects/example-builds/locations/us/repositories/${repository}`;
    const packageName = /packages\/([^/]+)/.exec(path)?.[1];
    const root = `${base}/packages/${packageName}`;
    const version = `${root}/versions/${digest(1)}`;
    let body: unknown;
    if (init?.method === "DELETE") {
      active--;
      body = {};
    } else if (url.href === base) {
      body = { format: "DOCKER", mode: "STANDARD_REPOSITORY" };
    } else if (path.endsWith("/packages")) {
      body = {
        packages: ["a", "b"].map((name) => ({
          name: `${base}/packages/${name}`,
        })),
      };
    } else if (path.endsWith("/versions")) {
      body = { versions: [{ name: version, createTime: daysAgo(90) }] };
    } else if (path.endsWith(`/versions/${digest(1)}`)) {
      active++;
      peak = Math.max(peak, active);
      startedRepositories.push(repository);
      if (active === 3) firstBatch.resolve();
      await gate.promise;
      body = { createTime: daysAgo(90) };
    } else if (path.endsWith("/tags")) {
      body = {
        tags: ["build-000", "build-001"].map((tag) => ({
          name: `${root}/tags/${tag}`,
          version,
        })),
      };
    } else if (path.includes("/tags/")) body = { version };
    else throw new Error("Unexpected fixture request");
    return new Response(JSON.stringify(body));
  };
  try {
    const execution = scan(
      parallelConfig,
      { workers: 2, deleteWorkers: 3, summaryMaxTagDetails: 1000 },
      "execute",
      "fixture-token",
    );
    await firstBatch.promise;
    assertEquals(active, 3);
    assertEquals(new Set(startedRepositories).size, 2);
    gate.resolve();
    const report = await execution;
    assertEquals(peak, 3);
    assertEquals(active, 0);
    assertEquals((report.totals as Record<string, number>).deleted_tags, 8);
    assertEquals(
      (report.performance as Record<string, number>).delete_workers,
      3,
    );
  } finally {
    gate.resolve();
    globalThis.fetch = savedFetch;
  }
});

Deno.test("already-issued DELETE requests complete and remain counted after a sibling fails", async () => {
  const requestsStarted = Promise.withResolvers<void>();
  const badDelete = Promise.withResolvers<boolean>();
  const goodDelete = Promise.withResolvers<boolean>();
  const report = parallelReport("hub", "in-flight", 5);
  const requests: string[] = [];
  const execution = executePlans(
    parallelConfig,
    [{
      repository: "hub",
      packageName: "in-flight",
      report,
      client: {
        version: async () => ({ createTime: daysAgo(90) }),
        tags: async () =>
          new Map(report.delete_tags.map((item) => [item.tag, item.version])),
        tag: async () => digest(1),
        deleteTag: async (_name: string, tag: string) => {
          requests.push(tag);
          if (requests.length === 2) requestsStarted.resolve();
          return await (tag === "build-000"
            ? badDelete.promise
            : goodDelete.promise);
        },
      },
    }],
    2,
    () => now,
  );
  await requestsStarted.promise;
  badDelete.reject(new Error("forbidden"));
  await Promise.resolve();
  await Promise.resolve();
  goodDelete.resolve(true);
  await execution;
  assertEquals(requests, ["build-000", "build-001"]);
  assertEquals(report.delete_tags.map((item) => item.action), [
    "delete_failed",
    "deleted_tag",
    ...Array(3).fill("not_attempted_after_error"),
  ]);
});
