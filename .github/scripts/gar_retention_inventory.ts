/** Full, read-only GAR tag-retention dry-run. */

import { parse as parseYaml } from "npm:yaml@2.9.1";

type Repository = { location: string; name: string };
type Policy = {
  name: string;
  repository_patterns: string[];
  package_patterns: string[];
  include_tag_patterns: string[];
  exclude_tag_patterns: string[];
  keep_tag_patterns: string[];
  older_than_days: number;
  keep_latest_per_stream: number;
  delete_aliases: "group";
};
type Config = {
  schema_version: number;
  mode: "dry_run";
  project: string;
  repositories: Repository[];
  policies: Policy[];
};
type RuntimeOptions = { workers: number; summaryMaxTagDetails: number };
type Version = { createTime?: string; metadata?: { buildTime?: string } };
type Tag = { version: string };
type Build = { branch: string; sha: string; profile: string; platform: string };
type Entry = { digest: string; platform: string; tags: string[]; createdAt: Date; build: Build };
type Group = { rule: Policy; package: string; branch: string; profile: string; build: string; entries: Entry[]; tags: string[]; createdAt: Date };
type CompiledPolicy = { repository: RegExp[]; package: RegExp[]; include: RegExp[]; exclude: RegExp[]; keep: RegExp[] };

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const IDENTIFIER = /^[a-z0-9][a-z0-9-]*$/;
const REPOSITORY = /^[a-z0-9][a-z0-9.-]*$/;
const PACKAGE = /^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/;
const VERSION = "v[0-9]+\\.[0-9]+\\.[0-9]+";
const TAIL = "(?:-(?<profile>enterprise|failpoint|next-gen|nextgen))?(?:_(?<platform>(?:linux|darwin)_(?:amd64|arm64)))?";
const BUILD = new RegExp(`^(?<branch>main|master|release-[0-9]+\\.[0-9]+(?:-beta\\.[0-9]+)?)-(?<sha>[0-9a-f]{7,12})${TAIL}$`);
const DESCRIBE = new RegExp(`^${VERSION}(?:-(?:pre|(?:beta|rc)\\.[0-9]+\\.pre))?-[0-9]+-g(?<sha>[0-9a-f]{7,40})${TAIL}$`);
const policyRegexCache = new WeakMap<Policy, CompiledPolicy>();

function requireValue(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

function regexes(patterns: string[], field: string): RegExp[] {
  requireValue(Array.isArray(patterns) && patterns.length <= 30, `${field} must be an array`);
  return patterns.map((pattern) => {
    requireValue(typeof pattern === "string" && pattern.length <= 300, `invalid ${field} pattern`);
    try { return new RegExp(pattern); } catch { throw new Error(`invalid ${field} pattern`); }
  });
}

function validateConfig(raw: unknown): Config {
  const c = raw as Partial<Config>;
  requireValue(c.schema_version === 3, "unsupported schema");
  requireValue(c.mode === "dry_run", "only dry_run mode is supported");
  requireValue(typeof c.project === "string" && IDENTIFIER.test(c.project), "invalid GAR project");
  requireValue(Array.isArray(c.repositories) && c.repositories.length > 0 && c.repositories.length <= 30, "invalid repository allowlist");
  const coordinates = c.repositories!.map((repo) => {
    requireValue(repo && IDENTIFIER.test(repo.location) && REPOSITORY.test(repo.name), "invalid repository coordinates");
    return `${repo.location}/${repo.name}`;
  });
  requireValue(new Set(coordinates).size === coordinates.length, "duplicate repository coordinates");
  requireValue(Array.isArray(c.policies) && c.policies.length > 0 && c.policies.length <= 30, "invalid policies");
  for (const policy of c.policies!) {
    requireValue(typeof policy.name === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(policy.name), "invalid policy name");
    regexes(policy.repository_patterns, "repository");
    regexes(policy.package_patterns, "package");
    regexes(policy.include_tag_patterns, "include tag");
    regexes(policy.exclude_tag_patterns, "exclude tag");
    regexes(policy.keep_tag_patterns, "keep tag");
    requireValue(policy.older_than_days >= 30 && policy.older_than_days <= 3660, "invalid age");
    requireValue(Number.isInteger(policy.keep_latest_per_stream) && policy.keep_latest_per_stream >= 0 && policy.keep_latest_per_stream <= 100, "invalid keep count");
    requireValue(policy.delete_aliases === "group", "only group tag deletion is supported");
  }
  return c as Config;
}

function runtimeOptions(args: string[]): RuntimeOptions {
  const value = (flag: string, env: string, fallback: string) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : Deno.env.get(env) ?? fallback;
  };
  const workers = Number(value("--workers", "GAR_RETENTION_WORKERS", "12"));
  const summaryMaxTagDetails = Number(value("--summary-max-tag-details", "GAR_RETENTION_SUMMARY_MAX_TAG_DETAILS", "1000"));
  requireValue(Number.isInteger(workers) && workers >= 1 && workers <= 24, "invalid worker count");
  requireValue(Number.isInteger(summaryMaxTagDetails) && summaryMaxTagDetails >= 100 && summaryMaxTagDetails <= 10000, "invalid summary tag detail limit");
  return { workers, summaryMaxTagDetails };
}

function parseTime(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const result = new Date(value);
  return Number.isNaN(result.valueOf()) ? null : result;
}

function lastPathPart(value: string): string {
  return decodeURIComponent(value.split("/").at(-1)!);
}

function parseBuild(tag: string): Build | null {
  const match = tag.match(BUILD);
  if (!match?.groups) return null;
  return { branch: match.groups.branch, sha: match.groups.sha, profile: match.groups.profile ?? "community", platform: match.groups.platform ?? "unsuffixed" };
}

function parseDescribe(tag: string): Build | null {
  const match = tag.match(DESCRIBE);
  if (!match?.groups) return null;
  return { branch: "", sha: match.groups.sha, profile: match.groups.profile ?? "community", platform: match.groups.platform ?? "unsuffixed" };
}

function exactAliasPair(buildTag: string, aliases: string[]): boolean {
  if (aliases.length !== 2) return false;
  const build = parseBuild(buildTag);
  const other = aliases.find((tag) => tag !== buildTag);
  const describe = other ? parseDescribe(other) : null;
  return !!build && !!describe && describe.sha.startsWith(build.sha) && describe.profile === build.profile && describe.platform === build.platform;
}

function matchesAny(value: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

function compiledPolicy(policy: Policy): CompiledPolicy {
  const cached = policyRegexCache.get(policy);
  if (cached) return cached;
  const result = {
    repository: regexes(policy.repository_patterns, "repository"),
    package: regexes(policy.package_patterns, "package"),
    include: regexes(policy.include_tag_patterns, "include tag"),
    exclude: regexes(policy.exclude_tag_patterns, "exclude tag"),
    keep: regexes(policy.keep_tag_patterns, "keep tag"),
  };
  policyRegexCache.set(policy, result);
  return result;
}

function policyFor(config: Config, repository: string, packageName: string, buildTag: string): Policy | null {
  return config.policies.find((policy) => {
    const compiled = compiledPolicy(policy);
    return matchesAny(repository, compiled.repository) && matchesAny(packageName, compiled.package) && matchesAny(buildTag, compiled.include);
  }) ?? null;
}

class GAR {
  private readonly api: string;
  private readonly token: string;
  private readonly packages = new Set<string>();
  constructor(private readonly config: Config, token: string, private readonly repository: Repository) {
    validateConfig(config);
    requireValue(token && !/\s/.test(token), "invalid or missing GAR access token");
    this.token = token;
    this.api = `https://artifactregistry.googleapis.com/v1/projects/${config.project}/locations/${repository.location}/repositories/${repository.name}`;
  }
  private async get(url: string): Promise<Uint8Array> {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`GAR read failed: ${response.status}`);
    const body = new Uint8Array(await response.arrayBuffer());
    requireValue(body.byteLength <= 16 * 1024 * 1024, "GAR response exceeds read limit");
    return body;
  }
  private async pages(packageName: string | null, kind: "packages" | "versions" | "tags"): Promise<Record<string, unknown>[]> {
    const base = kind === "packages" ? `${this.api}/packages` : `${this.api}/packages/${encodeURIComponent(packageName!)}/${kind}`;
    const fields = { packages: "name", versions: "name,createTime,metadata", tags: "name,version" }[kind];
    const rows: Record<string, unknown>[] = [];
    let pageToken = "";
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const query = new URLSearchParams({ pageSize: "1000", fields: `nextPageToken,${kind}(${fields})` });
      if (pageToken) query.set("pageToken", pageToken);
      const page = JSON.parse(new TextDecoder().decode(await this.get(`${base}?${query}`))) as Record<string, unknown>;
      rows.push(...((page[kind] as Record<string, unknown>[] | undefined) ?? []));
      pageToken = String(page.nextPageToken ?? "");
      if (!pageToken) return rows;
      requireValue(!seen.has(pageToken), "repeated GAR page token");
      seen.add(pageToken);
    }
    throw new Error("GAR pagination exceeds the inventory limit");
  }
  async discoverPackages(): Promise<string[]> {
    const repository = JSON.parse(new TextDecoder().decode(await this.get(this.api))) as Record<string, string>;
    requireValue(repository.format === "DOCKER" && repository.mode === "STANDARD_REPOSITORY", "configured scope is not a standard Docker repository");
    const packages = (await this.pages(null, "packages")).map((row) => decodeURIComponent(String(row.name).split("/packages/").at(-1)!));
    requireValue(packages.every((pkg) => PACKAGE.test(pkg)) && new Set(packages).size === packages.length, "invalid or duplicate GAR package");
    packages.forEach((pkg) => this.packages.add(pkg));
    return packages.sort();
  }
  async versions(packageName: string): Promise<Map<string, Version>> {
    const result = new Map<string, Version>();
    for (const row of await this.pages(packageName, "versions")) result.set(lastPathPart(String(row.name)), row as Version);
    return result;
  }
  async tags(packageName: string): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    for (const row of await this.pages(packageName, "tags")) result.set(lastPathPart(String(row.name)), lastPathPart(String(row.version)));
    return result;
  }
}

function candidateGroups(config: Config, repository: string, packageName: string, versions: Map<string, Version>, tags: Map<string, string>): { groups: Group[]; skipped: Record<string, number> } {
  const byDigest = new Map<string, string[]>();
  for (const [tag, digest] of tags) byDigest.set(digest, [...(byDigest.get(digest) ?? []), tag]);
  const grouped = new Map<string, Group>();
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => skipped[reason] = (skipped[reason] ?? 0) + 1;
  for (const [digest, aliases] of byDigest) {
    const version = versions.get(digest);
    if (!version || !DIGEST.test(digest)) { skip("incomplete_snapshot"); continue; }
    const createdAt = parseTime(version.createTime);
    if (!createdAt) { skip("missing_create_time"); continue; }
    for (const buildTag of aliases.filter((tag) => parseBuild(tag))) {
      const build = parseBuild(buildTag)!;
      const policy = policyFor(config, repository, packageName, buildTag);
      if (!policy) continue;
      const compiled = compiledPolicy(policy);
      const describeAlias = aliases.find((tag) => {
        const describe = parseDescribe(tag);
        return !!describe && describe.sha.startsWith(build.sha) && describe.profile === build.profile && describe.platform === build.platform;
      });
      const extraAliases = aliases.filter((tag) => tag !== buildTag && tag !== describeAlias);
      if (extraAliases.some((tag) => matchesAny(tag, compiled.keep))) { skip("protected_tag"); continue; }
      if (!exactAliasPair(buildTag, aliases)) { skip("extra_or_unpaired_alias"); continue; }
      // An exact pair contains the build alias and its describe alias. Any
      // formal/protected alias would make the pair non-exact and is rejected
      // above, so keep patterns are applied through that conservative guard.
      if (matchesAny(buildTag, compiled.exclude)) {
        skip("protected_tag"); continue;
      }
      const key = `${policy.name}\0${build.branch}\0${build.profile}\0${build.sha}`;
      const group = grouped.get(key) ?? { rule: policy, package: packageName, branch: build.branch, profile: build.profile, build: build.sha, entries: [], tags: [], createdAt };
      if (!group.entries.some((entry) => entry.digest === digest)) {
        group.entries.push({ digest, platform: build.platform, tags: [...aliases].sort(), createdAt, build });
        group.tags.push(...aliases);
        if (createdAt > group.createdAt) group.createdAt = createdAt;
      }
      grouped.set(key, group);
    }
  }
  const groups = [...grouped.values()].filter((group) => new Set(group.entries.map((entry) => entry.platform)).size === group.entries.length);
  for (const group of grouped.values()) if (!groups.includes(group)) skip("duplicate_platform");
  return { groups, skipped };
}

function planPackage(config: Config, repository: string, packageName: string, versions: Map<string, Version>, tags: Map<string, string>) {
  const { groups, skipped } = candidateGroups(config, repository, packageName, versions, tags);
  const keep = new Set<string>();
  const streams = new Map<string, Group[]>();
  for (const group of groups) for (const entry of group.entries) {
    const key = `${group.rule.name}\0${group.branch}\0${group.profile}\0${entry.platform}`;
    streams.set(key, [...(streams.get(key) ?? []), group]);
  }
  for (const [key, streamGroups] of streams) {
    const n = streamGroups[0].rule.keep_latest_per_stream;
    streamGroups.sort((a, b) => b.createdAt.valueOf() - a.createdAt.valueOf() || a.build.localeCompare(b.build));
    streamGroups.slice(0, n).forEach((group) => keep.add(`${key}\0${group.build}`));
  }
  const now = Date.now();
  const details: Record<string, unknown>[] = [];
  let candidateGroupCount = 0;
  let candidateTags = 0;
  let keptGroups = 0;
  for (const group of groups) {
    const ageDays = (now - group.createdAt.valueOf()) / 86_400_000;
    const latest = group.entries.some((entry: Entry) => keep.has(`${group.rule.name}\0${group.branch}\0${group.profile}\0${entry.platform}\0${group.build}`));
    if (ageDays < group.rule.older_than_days) { keptGroups++; skipped.too_new = (skipped.too_new ?? 0) + 1; continue; }
    if (latest) { keptGroups++; skipped.latest_keep = (skipped.latest_keep ?? 0) + 1; continue; }
    const uniqueTags = [...new Set(group.tags)].sort();
    candidateGroupCount++;
    candidateTags += uniqueTags.length;
    for (const tag of uniqueTags) details.push({ package: packageName, tag, version: group.entries.find((entry: Entry) => entry.tags.includes(tag))!.digest, rule: group.rule.name, build: group.build, created_at: group.createdAt.toISOString(), action: "would_delete_tag" });
  }
  return { versions: versions.size, tags: tags.size, matched_groups: groups.length, candidate_groups: candidateGroupCount, candidate_tags: candidateTags, kept_groups: keptGroups, skipped, delete_tags: details };
}

async function token(): Promise<string> {
  const configured = Deno.env.get("GAR_RETENTION_ACCESS_TOKEN");
  if (configured) return configured;
  const command = new Deno.Command("gcloud", { args: ["auth", "print-access-token", "--quiet"], stdout: "piped", stderr: "piped" });
  const output = await command.output();
  requireValue(output.code === 0, "could not obtain a gcloud access token");
  return new TextDecoder().decode(output.stdout).trim();
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const result: R[] = new Array(items.length);
  let next = 0;
  async function worker() { while (true) { const index = next++; if (index >= items.length) return; result[index] = await fn(items[index]); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length || 1) }, worker));
  return result;
}

async function scan(config: Config, runtime: RuntimeOptions): Promise<Record<string, unknown>> {
  const accessToken = await token();
  const repositories: Record<string, unknown> = {};
  const allRepoReports = await mapLimit(config.repositories, runtime.workers, async (repo) => {
    const key = `${repo.location}/${repo.name}`;
    const client = new GAR(config, accessToken, repo);
    const packages = await client.discoverPackages();
    const packageReports: Record<string, unknown> = {};
    const reports = await mapLimit(packages, runtime.workers, async (packageName) => [
      packageName,
      planPackage(config, key, packageName, await client.versions(packageName), await client.tags(packageName)),
    ] as const);
    for (const [packageName, report] of reports) packageReports[packageName] = report;
    return [key, { packages: packageReports }] as const;
  });
  for (const [key, report] of allRepoReports) repositories[key] = report;
  const packageRows: Record<string, unknown>[] = Object.values(repositories).flatMap((repo) => Object.entries((repo as { packages: Record<string, unknown> }).packages).map(([pkg, row]) => ({ package: pkg, ...(row as Record<string, unknown>) } as Record<string, unknown>)));
  const totals = packageRows.reduce((sum, row) => {
    for (const field of ["versions", "tags", "matched_groups", "candidate_groups", "candidate_tags", "kept_groups"]) sum[field] = Number(sum[field] ?? 0) + Number(row[field] ?? 0);
    return sum;
  }, {} as Record<string, number>);
  return { mode: "dry_run", observed_at: new Date().toISOString(), summary_max_tag_details: runtime.summaryMaxTagDetails, totals: { repositories: config.repositories.length, packages: packageRows.length, ...totals, delete_requests_sent: 0 }, repositories, limitations: ["full_tag_metadata_scan", "tag_only_dry_run", "no_tag_delete_requests", "no_reclaimable_bytes_estimate"] };
}

function markdown(report: Record<string, unknown>): string {
  const totals = report.totals as Record<string, unknown>;
  const lines = ["### GAR tag cleanup dry-run", "", "No GAR tag DELETE requests were sent.", "", "#### Total summary", "", "| Metric | Count |", "|---|---:|"];
  for (const [key, value] of Object.entries(totals)) lines.push(`| ${key} | ${String(value)} |`);
  lines.push("", "#### Package summary", "", "| Package | Versions | Tags | Matched groups | Candidate groups | Candidate tags | Kept groups | Skip reasons |", "|---|---:|---:|---:|---:|---:|---:|---|");
  for (const [repository, value] of Object.entries(report.repositories as Record<string, { packages: Record<string, Record<string, unknown>> }>)) for (const [pkg, row] of Object.entries(value.packages)) lines.push(`| ${repository}/${pkg} | ${row.versions} | ${row.tags} | ${row.matched_groups} | ${row.candidate_groups} | ${row.candidate_tags} | ${row.kept_groups} | \`${JSON.stringify(row.skipped)}\` |`);
  lines.push("", "#### Tags that would be deleted", "");
  const maxDetails = Number(report.summary_max_tag_details ?? 1000);
  let shownDetails = 0;
  let omittedDetails = 0;
  for (const [repository, value] of Object.entries(report.repositories as Record<string, { packages: Record<string, Record<string, unknown>> }>)) for (const [pkg, row] of Object.entries(value.packages)) {
    const tags = row.delete_tags as Record<string, unknown>[];
    if (!tags.length) continue;
    const remaining = Math.max(0, maxDetails - shownDetails);
    const visible = tags.slice(0, remaining);
    omittedDetails += tags.length - visible.length;
    shownDetails += visible.length;
    lines.push(`<details><summary>${repository}/${pkg}: ${tags.length} tags</summary>`, "", "| Tag | Version | Rule | Created |", "|---|---|---|---|");
    for (const item of visible) lines.push(`| \`${item.tag}\` | \`${item.version}\` | ${item.rule} | ${item.created_at} |`);
    if (visible.length < tags.length) lines.push("", `Summary detail limit reached; ${tags.length - visible.length} more tags are in the uploaded JSON artifact.`);
    lines.push("", "</details>", "");
  }
  lines.splice(3, 0, `Summary shows ${shownDetails} tag details; ${omittedDetails} additional details are preserved in the uploaded JSON artifact.`);
  return `${lines.join("\n")}\n`;
}

async function main() {
  const args = [...Deno.args];
  const configIndex = args.indexOf("--config");
  const renderIndex = args.indexOf("--render-summary");
  const configPath = configIndex >= 0 ? args[configIndex + 1] : new URL("../../packages/gar-retention.yaml", import.meta.url).pathname;
  const renderPath = renderIndex >= 0 ? args[renderIndex + 1] : undefined;
  if (renderPath) { console.log(markdown(JSON.parse(await Deno.readTextFile(renderPath)))); return; }
  const config = validateConfig(parseYaml(await Deno.readTextFile(configPath)));
  if (args.includes("--check-config")) { console.log("Full GAR dry-run configuration is valid (no tag deletion)."); return; }
  const report = await scan(config, runtimeOptions(args));
  console.log(JSON.stringify(report, null, 2));
}

if (import.meta.main) main().catch((error) => { console.error(error instanceof Error ? error.message : "GAR dry-run failed"); Deno.exit(2); });

export { BUILD, DESCRIBE, exactAliasPair, markdown, parseBuild, planPackage, validateConfig };
