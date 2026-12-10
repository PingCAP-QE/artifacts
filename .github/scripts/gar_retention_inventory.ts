/** Full, read-only GAR tag-retention dry-run. */

import { parse as parseYaml } from "npm:yaml@2.9.1";

type Policy = {
  name: string;
  repositories: string[];
  package_patterns: string[];
  include_tag_patterns: string[];
  keep_tag_patterns: string[];
  older_than_days: number;
};
type Config = {
  schema_version: number;
  mode: "dry_run";
  project: string;
  location: string;
  policies: Policy[];
};
type RuntimeOptions = { workers: number; summaryMaxTagDetails: number };
type Version = { createTime?: string; metadata?: { buildTime?: string } };
type CompiledPolicy = { package: RegExp[]; include: RegExp[]; keep: RegExp[] };

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const IDENTIFIER = /^[a-z0-9][a-z0-9-]*$/;
const REPOSITORY = /^[a-z0-9][a-z0-9.-]*$/;
const PACKAGE = /^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/;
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
  requireValue(c.schema_version === 4, "unsupported schema");
  requireValue(c.mode === "dry_run", "only dry_run mode is supported");
  requireValue(typeof c.project === "string" && IDENTIFIER.test(c.project), "invalid GAR project");
  requireValue(typeof c.location === "string" && IDENTIFIER.test(c.location), "invalid GAR location");
  requireValue(Array.isArray(c.policies) && c.policies.length > 0 && c.policies.length <= 30, "invalid policies");
  for (const policy of c.policies!) {
    requireValue(typeof policy.name === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(policy.name), "invalid policy name");
    requireValue(Array.isArray(policy.repositories) && policy.repositories.length > 0 && policy.repositories.length <= 30, "invalid policy repositories");
    requireValue(policy.repositories.every((repo) => typeof repo === "string" && REPOSITORY.test(repo)), "invalid policy repository name");
    requireValue(new Set(policy.repositories).size === policy.repositories.length, "duplicate policy repositories");
    regexes(policy.package_patterns, "package");
    regexes(policy.include_tag_patterns, "include tag");
    regexes(policy.keep_tag_patterns, "keep tag");
    requireValue(policy.older_than_days >= 30 && policy.older_than_days <= 3660, "invalid age");
  }
  requireValue(scanRepositories(c as Config).length <= 30, "too many scan repositories");
  return c as Config;
}

function scanRepositories(config: Config): string[] {
  return [...new Set(config.policies.flatMap((policy) => policy.repositories))];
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

function matchesAny(value: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

function compiledPolicy(policy: Policy): CompiledPolicy {
  const cached = policyRegexCache.get(policy);
  if (cached) return cached;
  const result = {
    package: regexes(policy.package_patterns, "package"),
    include: regexes(policy.include_tag_patterns, "include tag"),
    keep: regexes(policy.keep_tag_patterns, "keep tag"),
  };
  policyRegexCache.set(policy, result);
  return result;
}

function policiesFor(config: Config, repository: string, packageName: string): Policy[] {
  return config.policies.filter((policy) => policy.repositories.includes(repository) && matchesAny(packageName, compiledPolicy(policy).package));
}

class GAR {
  private readonly api: string;
  private readonly token: string;
  private readonly packages = new Set<string>();
  constructor(private readonly config: Config, token: string, private readonly repository: string) {
    validateConfig(config);
    requireValue(token && !/\s/.test(token), "invalid or missing GAR access token");
    this.token = token;
    this.api = `https://artifactregistry.googleapis.com/v1/projects/${config.project}/locations/${config.location}/repositories/${repository}`;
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

function planPackage(config: Config, repository: string, packageName: string, versions: Map<string, Version>, tags: Map<string, string>, now = Date.now()) {
  const policies = policiesFor(config, repository, packageName);
  const protectedTags = new Set<string>();
  const protectedDigests = new Set<string>();
  // A keep alias protects every tag on its digest, even when that alias does
  // not match an include rule. Scope stays within this repository and package.
  for (const [tag, digest] of tags) {
    if (policies.some((policy) => matchesAny(tag, compiledPolicy(policy).keep))) {
      protectedTags.add(tag);
      protectedDigests.add(digest);
    }
  }
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => skipped[reason] = (skipped[reason] ?? 0) + 1;
  const details: { package: string; tag: string; version: string; rule: string; created_at: string; action: string }[] = [];
  let matchedTags = 0;
  let keptTags = 0;
  for (const [tag, digest] of [...tags].sort(([a], [b]) => a.localeCompare(b))) {
    const policy = policies.find((policy) => matchesAny(tag, compiledPolicy(policy).include));
    if (!policy) { skip("no_matching_policy"); continue; }
    matchedTags++;
    if (protectedDigests.has(digest)) {
      keptTags++; skip(protectedTags.has(tag) ? "protected_tag" : "protected_digest"); continue;
    }
    const version = versions.get(digest);
    if (!version || !DIGEST.test(digest)) { skip("incomplete_snapshot"); continue; }
    const createdAt = parseTime(version.createTime);
    if (!createdAt) { skip("missing_create_time"); continue; }
    if ((now - createdAt.valueOf()) / 86_400_000 < policy.older_than_days) {
      keptTags++; skip("too_new"); continue;
    }
    details.push({ package: packageName, tag, version: digest, rule: policy.name, created_at: createdAt.toISOString(), action: "would_delete_tag" });
  }
  const tagCounts = new Map<string, number>();
  const candidateCounts = new Map<string, number>();
  for (const digest of tags.values()) tagCounts.set(digest, (tagCounts.get(digest) ?? 0) + 1);
  for (const item of details) candidateCounts.set(item.version, (candidateCounts.get(item.version) ?? 0) + 1);
  const versionsLosingAllTags = [...candidateCounts].filter(([digest, count]) => count === tagCounts.get(digest)).length;
  return {
    versions: versions.size, tags: tags.size, matched_tags: matchedTags,
    candidate_tags: details.length, kept_tags: keptTags,
    versions_losing_all_tags: versionsLosingAllTags,
    candidate_versions_retaining_tags: candidateCounts.size - versionsLosingAllTags,
    skipped, delete_tags: details,
  };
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
  const repositoryNames = scanRepositories(config);
  const repositories: Record<string, unknown> = {};
  const allRepoReports = await mapLimit(repositoryNames, runtime.workers, async (repo) => {
    const key = `${config.location}/${repo}`;
    const client = new GAR(config, accessToken, repo);
    const packages = await client.discoverPackages();
    const packageReports: Record<string, unknown> = {};
    const reports = await mapLimit(packages, runtime.workers, async (packageName) => [
      packageName,
      planPackage(config, repo, packageName, await client.versions(packageName), await client.tags(packageName)),
    ] as const);
    for (const [packageName, report] of reports) packageReports[packageName] = report;
    return [key, { packages: packageReports }] as const;
  });
  for (const [key, report] of allRepoReports) repositories[key] = report;
  const packageRows: Record<string, unknown>[] = Object.values(repositories).flatMap((repo) => Object.entries((repo as { packages: Record<string, unknown> }).packages).map(([pkg, row]) => ({ package: pkg, ...(row as Record<string, unknown>) } as Record<string, unknown>)));
  const totals = packageRows.reduce((sum, row) => {
    for (const field of ["versions", "tags", "matched_tags", "candidate_tags", "kept_tags", "versions_losing_all_tags", "candidate_versions_retaining_tags"]) sum[field] = Number(sum[field] ?? 0) + Number(row[field] ?? 0);
    return sum;
  }, {} as Record<string, number>);
  return { mode: "dry_run", observed_at: new Date().toISOString(), summary_max_tag_details: runtime.summaryMaxTagDetails, totals: { repositories: repositoryNames.length, packages: packageRows.length, ...totals, delete_requests_sent: 0 }, repositories, limitations: ["full_tag_metadata_scan", "tag_only_dry_run", "no_tag_delete_requests", "no_reclaimable_bytes_estimate", "age_based_on_version_create_time", "non_atomic_inventory"] };
}

function markdown(report: Record<string, unknown>): string {
  const totals = report.totals as Record<string, unknown>;
  const repositories = report.repositories as Record<string, { packages: Record<string, Record<string, unknown>> }>;
  const number = (value: unknown) => Number(value ?? 0);
  const packageRows = Object.entries(repositories).flatMap(([repository, value]) => Object.entries(value.packages).map(([pkg, row]) => ({ repository, pkg, row })));
  const candidateRows = packageRows.filter(({ row }) => number(row.candidate_tags) > 0).sort((a, b) => number(b.row.candidate_tags) - number(a.row.candidate_tags) || `${a.repository}/${a.pkg}`.localeCompare(`${b.repository}/${b.pkg}`));
  const emptyRows = packageRows.filter(({ row }) => number(row.candidate_tags) === 0).sort((a, b) => `${a.repository}/${a.pkg}`.localeCompare(`${b.repository}/${b.pkg}`));
  const scannedTags = number(totals.tags);
  const matchedTags = number(totals.matched_tags);
  const unmatchedTags = Math.max(0, scannedTags - matchedTags);
  const candidateTags = number(totals.candidate_tags);
  const keptTags = number(totals.kept_tags);
  const losingAllTags = number(totals.versions_losing_all_tags);
  const retainingTags = number(totals.candidate_versions_retaining_tags);
  const lines = [
    "### GAR tag cleanup dry-run",
    "",
    `**Decision:** ${candidateTags} tags are candidates for removal; no tags were deleted.`,
    `**Delete requests sent:** ${number(totals.delete_requests_sent)} (must remain 0 in dry-run mode).`,
    `**Scope:** ${number(totals.repositories)} repositories, ${number(totals.packages)} packages, ${number(totals.versions)} versions and ${scannedTags} tags.`,
    `**Version impact:** ${losingAllTags} versions would lose their last tag; ${retainingTags} candidate versions would keep at least one other tag.`,
    "",
    "#### How to read this report",
    "",
    "A **candidate tag** is an individual tag that matches an include rule, belongs to a version older than the configured age, and is not protected by a keep tag on the same digest. A candidate is only a dry-run result; the workflow sends no DELETE request.",
    "",
    "Counts are tag counts unless they explicitly say **versions**. Multiple tags can point to the same version. Removing a tag does not remove the version; a version with another remaining tag stays tagged.",
    "",
    "#### Decision summary",
    "",
    "| Stage | Tags | Meaning |",
    "|---|---:|---|",
    `| Scanned | ${scannedTags} | All tags returned by GAR |`,
    `| Outside configured rules | ${unmatchedTags} | No include rule matched; untouched |`,
    `| Matched by include rules | ${matchedTags} | Eligible for age/protection evaluation |`,
    `| Would remove | ${candidateTags} | Old, unprotected tags; dry-run only |`,
    `| Kept | ${keptTags} | Too new or protected directly/by another alias |`,
    "",
    "#### Package summary",
    "",
    `The table lists the ${candidateRows.length} packages with candidates. ${emptyRows.length} packages have zero candidate tags and are collapsed below.`,
    "",
    "| Package | Scanned versions | Scanned tags | Rule-matched tags | Would remove tags | Versions losing last tag | Candidate versions keeping another tag |",
    "|---|---:|---:|---:|---:|---:|---:|",
  ];
  for (const { repository, pkg, row } of candidateRows) lines.push(`| ${repository}/${pkg} | ${number(row.versions)} | ${number(row.tags)} | ${number(row.matched_tags)} | ${number(row.candidate_tags)} | ${number(row.versions_losing_all_tags)} | ${number(row.candidate_versions_retaining_tags)} |`);
  if (emptyRows.length) {
    lines.push("", `<details><summary>${emptyRows.length} packages with zero candidate tags</summary>`, "");
    for (const { repository, pkg } of emptyRows) lines.push(`- ${repository}/${pkg}`);
    lines.push("", "</details>");
  }
  lines.push("", "#### Candidate tag details", "", "Each row below is one tag. The list is limited to the configured Summary detail limit; the complete list is in the uploaded JSON artifact.", "");
  const maxDetails = Number(report.summary_max_tag_details ?? 1000);
  let shownDetails = 0;
  let omittedDetails = 0;
  for (const { repository, pkg, row } of candidateRows) {
    const tags = row.delete_tags as Record<string, unknown>[];
    if (!tags.length) continue;
    const remaining = Math.max(0, maxDetails - shownDetails);
    const visible = tags.slice(0, remaining);
    omittedDetails += tags.length - visible.length;
    shownDetails += visible.length;
    if (!visible.length) continue;
    lines.push(`<details><summary>${repository}/${pkg}: ${tags.length} tags</summary>`, "", "| Tag | Version | Rule | Created |", "|---|---|---|---|");
    for (const item of visible) lines.push(`| \`${item.tag}\` | \`${item.version}\` | ${item.rule} | ${item.created_at} |`);
    if (visible.length < tags.length) lines.push("", `Summary detail limit reached; ${tags.length - visible.length} more tags are in the uploaded JSON artifact.`);
    lines.push("", "</details>", "");
  }
  const decisionIndex = lines.indexOf("#### Decision summary");
  lines.splice(decisionIndex, 0, `**Detail coverage:** ${shownDetails} tag details are shown here; ${omittedDetails} additional details are preserved in the uploaded JSON artifact.`, "");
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

export { markdown, planPackage, scanRepositories, validateConfig };
