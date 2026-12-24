/** GAR tag retention with read-only preview and revalidated tag-only execution. */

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
  mode: Mode;
  project: string;
  location: string;
  policies: Policy[];
};
type Mode = "dry_run" | "execute";
type RuntimeOptions = { workers: number; summaryMaxTagDetails: number; executionSeconds?: number; deleteWorkers?: number };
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
  requireValue(c.mode === "dry_run" || c.mode === "execute", "invalid mode: expected dry_run or execute");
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
  const executionSeconds = Number(value("--execution-seconds", "GAR_RETENTION_EXECUTION_SECONDS", "2400"));
  requireValue(Number.isInteger(executionSeconds) && executionSeconds >= 1 && executionSeconds <= 3000, "invalid execution time budget");
  const deleteWorkers = Number(value("--delete-workers", "GAR_RETENTION_DELETE_WORKERS", "32"));
  requireValue(Number.isInteger(deleteWorkers) && deleteWorkers >= 1 && deleteWorkers <= 64, "invalid delete worker count");
  return { workers, summaryMaxTagDetails, executionSeconds, deleteWorkers };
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
  private get(url: string): Promise<Uint8Array>;
  private get(url: string, allowMissing: true): Promise<Uint8Array | null>;
  private async get(url: string, allowMissing = false): Promise<Uint8Array | null> {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    if (allowMissing && response.status === 404) { await response.body?.cancel(); return null; }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`GAR read failed: ${response.status}`); }
    const body = new Uint8Array(await response.arrayBuffer());
    requireValue(body.byteLength <= 16 * 1024 * 1024, "GAR response exceeds read limit");
    return body;
  }
  private async pages(packageName: string | null, kind: "packages" | "versions" | "tags", filter?: string): Promise<Record<string, unknown>[]> {
    const base = kind === "packages" ? `${this.api}/packages` : `${this.api}/packages/${encodeURIComponent(packageName!)}/${kind}`;
    const fields = { packages: "name", versions: "name,createTime,metadata", tags: "name,version" }[kind];
    const rows: Record<string, unknown>[] = [];
    let pageToken = "";
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const query = new URLSearchParams({ pageSize: "1000", fields: `nextPageToken,${kind}(${fields})` });
      if (pageToken) query.set("pageToken", pageToken);
      if (filter) query.set("filter", filter);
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
  async tags(packageName: string, digest?: string): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const filter = digest ? `version="${this.api.split("/v1/")[1]}/packages/${encodeURIComponent(packageName)}/versions/${digest}"` : undefined;
    for (const row of await this.pages(packageName, "tags", filter)) result.set(lastPathPart(String(row.name)), lastPathPart(String(row.version)));
    return result;
  }
  private resource(packageName: string, kind: "tags" | "versions", id: string): string {
    requireValue(this.packages.has(packageName), "package was not discovered in this repository");
    requireValue(kind === "versions" ? DIGEST.test(id) : /^[\w][\w.-]{0,127}$/.test(id), "invalid GAR resource ID");
    return `${this.api}/packages/${encodeURIComponent(packageName)}/${kind}/${encodeURIComponent(id)}`;
  }
  async version(packageName: string, digest: string): Promise<Version | null> {
    const body = await this.get(this.resource(packageName, "versions", digest), true);
    return body ? JSON.parse(new TextDecoder().decode(body)) as Version : null;
  }
  async tag(packageName: string, tag: string): Promise<string | null> {
    const body = await this.get(this.resource(packageName, "tags", tag), true);
    return body ? lastPathPart(String(JSON.parse(new TextDecoder().decode(body)).version)) : null;
  }
  async deleteTag(packageName: string, tag: string): Promise<boolean> {
    requireExecution(this.config);
    const response = await fetch(this.resource(packageName, "tags", tag), {
      method: "DELETE", headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(30_000),
    });
    await response.body?.cancel();
    if (response.status === 404) return false;
    if (!response.ok) throw new Error(`GAR tag delete failed: ${response.status}`);
    return true;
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
  const details: { package: string; tag: string; version: string; rule: string; created_at: string; action: string; error?: string }[] = [];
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

function failureReason(error: unknown): string {
  if (error instanceof Error && /^GAR (?:read|tag delete) failed: [0-9]{3}$/.test(error.message)) return error.message;
  return "GAR request or validation failed";
}

function requireExecution(config: Config) {
  requireValue(config.mode === "execute", "execution disabled by config");
}

function executionMode(config: Config, args: string[]): Mode {
  const flags = args.filter((arg) => ["--use-config-mode", "--dry-run", "--execute"].includes(arg));
  requireValue(flags.length <= 1, "choose only one of --use-config-mode, --dry-run or --execute");
  if (flags[0] === "--use-config-mode") return config.mode;
  if (flags[0] === "--execute") {
    requireExecution(config);
    return "execute";
  }
  return "dry_run";
}

type PackageReport = ReturnType<typeof planPackage> & {
  delete_requests_sent?: number; deleted_tags?: number; failed_tags?: number; skipped_execution_tags?: number; deferred_tags?: number;
};
type ExecutionClient = Pick<GAR, "version" | "tags" | "tag" | "deleteTag">;

type ExecutionPlan = { repository: string; packageName: string; client: ExecutionClient; report: PackageReport };

async function executePlans(config: Config, plans: ExecutionPlan[], workers: number, now = () => Date.now(), deadline = Infinity) {
  requireExecution(config);
  requireValue(Number.isInteger(workers) && workers >= 1 && workers <= 64, "invalid delete worker count");
  const states = plans.map(({ report, ...plan }) => ({
    ...plan,
    report: Object.assign(report, { delete_requests_sent: 0, deleted_tags: 0, failed_tags: 0, skipped_execution_tags: 0, deferred_tags: 0 }),
    next: 0, stopped: false,
  })).filter(({ report }) => report.delete_tags.length > 0);
  // Round-robin selection gives every package progress without creating a promise
  // per tag or multiplying execution concurrency by repository/package counts.
  let cursor = 0;
  const take = () => {
    for (let i = 0; i < states.length; i++) {
      const state = states[cursor];
      cursor = (cursor + 1) % states.length;
      if (state.next < state.report.delete_tags.length) return { state, item: state.report.delete_tags[state.next++] };
    }
    return null;
  };
  async function worker() {
    for (let task = take(); task; task = take()) {
      const { state, item } = task;
      const { report, client, repository, packageName } = state;
      const stop = () => {
        const action = state.stopped ? "not_attempted_after_error" : now() >= deadline ? "deferred_execution_deadline" : null;
        if (!action) return false;
        item.action = action;
        report.skipped_execution_tags++;
        if (action === "deferred_execution_deadline") report.deferred_tags++;
        return true;
      };
      if (stop()) continue;
      try {
        // Independent fresh reads overlap. Wait for both even on failure, so an
        // abandoned request cannot outlive its worker or escape the concurrency cap.
        const [versionRead, aliasRead] = await Promise.allSettled([
          client.version(packageName, item.version), client.tags(packageName, item.version),
        ]);
        if (versionRead.status === "rejected") throw versionRead.reason;
        if (aliasRead.status === "rejected") throw aliasRead.reason;
        if (stop()) continue;
        const version = versionRead.value;
        const aliases = aliasRead.value;
        // Keep this final target read after the other reads, immediately before
        // policy evaluation and DELETE. No cached aliases or saved plan is trusted.
        const target = await client.tag(packageName, item.tag);
        if (target !== item.version || aliases.get(item.tag) !== item.version) {
          item.action = "skipped_changed_or_missing_tag"; report.skipped_execution_tags++; continue;
        }
        const fresh = planPackage(config, repository, packageName, new Map(version ? [[item.version, version]] : []), aliases, now());
        if (!fresh.delete_tags.some((candidate) => candidate.tag === item.tag && candidate.version === item.version)) {
          item.action = "skipped_revalidation"; report.skipped_execution_tags++; continue;
        }
        // Another worker may have failed this package while these reads ran.
        if (stop()) continue;
        item.action = "delete_failed";
        report.delete_requests_sent++;
        if (await client.deleteTag(packageName, item.tag)) { item.action = "deleted_tag"; report.deleted_tags++; }
        else { item.action = "skipped_missing_at_delete"; report.skipped_execution_tags++; }
      } catch (error) {
        item.action = item.action === "delete_failed" ? "delete_failed" : "revalidation_failed";
        item.error = failureReason(error);
        report.failed_tags++;
        state.stopped = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(workers, states.reduce((sum, state) => sum + state.report.delete_tags.length, 0)) }, worker));
}

async function executePackage(config: Config, repository: string, packageName: string, client: ExecutionClient, report: PackageReport, now = () => Date.now(), deadline = Infinity) {
  await executePlans(config, [{ repository, packageName, client, report }], 1, now, deadline);
  return report;
}

async function scan(config: Config, runtime: RuntimeOptions, mode: Mode = "dry_run", accessToken = ""): Promise<Record<string, unknown>> {
  if (mode === "execute") requireExecution(config);
  accessToken ||= await token();
  const started = performance.now();
  const deadline = Date.now() + (runtime.executionSeconds ?? 2400) * 1000;
  const plans: ExecutionPlan[] = [];
  const repositoryNames = scanRepositories(config);
  const repositories: Record<string, unknown> = {};
  const errors: string[] = [];
  await mapLimit(repositoryNames, runtime.workers, async (repo) => {
    const key = `${config.location}/${repo}`;
    const packageReports: Record<string, unknown> = {};
    repositories[key] = { packages: packageReports };
    try {
      const client = new GAR(config, accessToken, repo);
      const packages = await client.discoverPackages();
      await mapLimit(packages, runtime.workers, async (packageName) => {
        try {
          const report = planPackage(config, repo, packageName, await client.versions(packageName), await client.tags(packageName));
          packageReports[packageName] = report;
          if (mode === "execute") plans.push({ repository: repo, packageName, client, report });
        } catch (error) { errors.push(`Inventory failed for ${key}/${packageName}: ${failureReason(error)}`); }
      });
    } catch (error) { errors.push(`Inventory failed for ${key}: ${failureReason(error)}`); }
  });
  const inventorySeconds = (performance.now() - started) / 1000;
  if (mode === "execute") await executePlans(config, plans, runtime.deleteWorkers ?? 32, () => Date.now(), deadline);
  const executionSeconds = Math.max(0, (performance.now() - started) / 1000 - inventorySeconds);
  const packageRows = Object.values(repositories).flatMap((repo) => Object.values((repo as { packages: Record<string, Record<string, unknown>> }).packages));
  const fields = ["versions", "tags", "matched_tags", "candidate_tags", "kept_tags", "versions_losing_all_tags", "candidate_versions_retaining_tags", "delete_requests_sent", "deleted_tags", "failed_tags", "skipped_execution_tags", "deferred_tags"];
  const totals = Object.fromEntries(fields.map((field) => [field, packageRows.reduce((sum, row) => sum + Number(row[field] ?? 0), 0)]));
  return {
    mode, observed_at: new Date().toISOString(), summary_max_tag_details: runtime.summaryMaxTagDetails,
    totals: { repositories: repositoryNames.length, packages: packageRows.length, ...totals }, repositories, errors,
    performance: { inventory_seconds: inventorySeconds, execution_seconds: executionSeconds, delete_workers: mode === "execute" ? runtime.deleteWorkers ?? 32 : 0, deleted_tags_per_second: executionSeconds > 0 ? totals.deleted_tags / executionSeconds : 0 },
    limitations: ["full_tag_metadata_scan", mode === "execute" ? "tag_only_execution" : "tag_only_dry_run", "no_reclaimable_bytes_estimate", "age_based_on_version_create_time", "non_atomic_inventory"],
  };
}

function markdown(report: Record<string, unknown>): string {
  const execute = report.mode === "execute";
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
    execute ? "### GAR tag cleanup execution" : "### GAR tag cleanup dry-run",
    "",
    execute ? `**Decision:** ${number(totals.deleted_tags)} tags deleted from ${candidateTags} initial candidates; ${number(totals.skipped_execution_tags)} skipped, ${number(totals.failed_tags)} failed.` : `**Decision:** ${candidateTags} tags are candidates for removal; no tags were deleted.`,
    `**Delete requests sent:** ${number(totals.delete_requests_sent)}${execute ? "." : " (must remain 0 in dry-run mode)."}`,
    ...(execute && report.performance ? [`**Execution performance:** ${Number((report.performance as Record<string, unknown>).deleted_tags_per_second).toFixed(1)} tags/s with ${(report.performance as Record<string, unknown>).delete_workers} global delete workers.`] : []),
    ...(execute ? [`**Deferred to a later run:** ${number(totals.deferred_tags)} tags reached the execution time budget (included in skipped).`] : []),
    `**Inventory errors:** ${(report.errors as string[] | undefined)?.length ?? 0}.`,
    `**Scope:** ${number(totals.repositories)} repositories, ${number(totals.packages)} packages, ${number(totals.versions)} versions and ${scannedTags} tags.`,
    `**${execute ? "Planned version impact" : "Version impact"}:** ${losingAllTags} versions would lose their last tag; ${retainingTags} candidate versions would keep at least one other tag.`,
    "",
    ...((report.errors as string[] | undefined)?.map((error) => `- ${error}`) ?? []),
    "",
    "#### How to read this report",
    "",
    "A **candidate tag** is an individual tag that matches an include rule, belongs to a version older than the configured age, and is not protected by a keep tag on the same digest. " + (execute ? "Candidates are revalidated before deletion; per-tag actions below record the outcome. Version impact is based on the initial scan." : "A candidate is only a dry-run result; the workflow sends no DELETE request."),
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
    `| ${execute ? "Initial candidates" : "Would remove"} | ${candidateTags} | Old, unprotected tags${execute ? "; revalidated before removal" : "; dry-run only"} |`,
    ...(execute ? [`| Deleted | ${number(totals.deleted_tags)} | Successful tag DELETE requests |`, `| Skipped at execution | ${number(totals.skipped_execution_tags)} | Changed, protected, missing, deferred or not attempted after an error |`, `| Failed | ${number(totals.failed_tags)} | Revalidation or DELETE failed; run fails |`] : []),
    `| Kept | ${keptTags} | Too new or protected directly/by another alias |`,
    "",
    "#### Package summary",
    "",
    `The table lists the ${candidateRows.length} packages with candidates. ${emptyRows.length} packages have zero candidate tags and are collapsed below.`,
    "",
    `| Package | Scanned versions | Scanned tags | Rule-matched tags | ${execute ? "Initial candidate tags" : "Would remove tags"} | Versions losing last tag | Candidate versions keeping another tag |`,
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
    lines.push(`<details><summary>${repository}/${pkg}: ${tags.length} tags</summary>`, "", "| Tag | Version | Rule | Created | Action |", "|---|---|---|---|---|");
    for (const item of visible) lines.push(`| \`${item.tag}\` | \`${item.version}\` | ${item.rule} | ${item.created_at} | ${item.action} |`);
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
  if (args.includes("--check-config")) {
    console.log(`Valid GAR configuration, mode=${config.mode} (validation only)`);
    return;
  }
  const report = await scan(config, runtimeOptions(args), executionMode(config, args));
  console.log(JSON.stringify(report, null, 2));
  if ((report.errors as string[]).length || Number((report.totals as Record<string, unknown>).failed_tags)) Deno.exitCode = 1;
}

if (import.meta.main) main().catch((error) => { console.error(error instanceof Error ? error.message : "GAR retention failed"); Deno.exit(2); });

export { GAR, executePackage, executePlans, executionMode, markdown, planPackage, runtimeOptions, scan, scanRepositories, validateConfig };
