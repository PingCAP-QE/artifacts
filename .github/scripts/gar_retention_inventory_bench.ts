/** Offline latency simulation; no network access or live tag deletion.
 * git show BASE:.github/scripts/gar_retention_inventory.ts > /tmp/gar-retention-baseline.ts
 * deno run --allow-read .github/scripts/gar_retention_inventory_bench.ts /tmp/gar-retention-baseline.ts
 */
import * as optimized from "./gar_retention_inventory.ts";
if (!Deno.args[0]?.startsWith("/")) {
  throw new Error(
    "Pass an absolute path to a baseline gar_retention_inventory.ts",
  );
}
const baselineUrl = new URL("file:///");
baselineUrl.pathname = Deno.args[0];
const baseline = await import(baselineUrl.href) as typeof optimized;
const config = {
  schema_version: 4,
  mode: "execute" as const,
  project: "fixture",
  location: "us",
  policies: [{
    name: "old-builds",
    repositories: ["hub"],
    package_patterns: ["^.*$"],
    include_tag_patterns: ["^build-"],
    keep_tag_patterns: ["^master$"],
    older_than_days: 30,
  }],
};
// Older baselines only accepted dry_run even for simulated execution.
function baselineConfig() {
  try {
    return baseline.validateConfig(config);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.message !== "only dry_run mode is supported"
    ) throw error;
    return baseline.validateConfig({ ...config, mode: "dry_run" });
  }
}
const beforeConfig = baselineConfig();
const root =
  "https://artifactregistry.googleapis.com/v1/projects/fixture/locations/us/repositories/hub";
const digest = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
const originalFetch = globalThis.fetch;
async function trial(module: typeof optimized, sizes: number[]) {
  const packages = new Map(
    sizes.map((
      size,
      index,
    ) => [
      `package-${index}`,
      new Map(
        Array.from(
          { length: size },
          (
            _,
            tag,
          ) => [
            `build-${tag.toString().padStart(4, "0")}`,
            digest(Math.floor(tag / 2) + 1),
          ],
        ),
      ),
    ]),
  );
  let active = 0, peak = 0, requests = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname);
    const part = path.split("/packages/")[1]?.split("/");
    active++;
    peak = Math.max(peak, active);
    requests++;
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
    let body: unknown;
    if (url.href === root) {
      body = { format: "DOCKER", mode: "STANDARD_REPOSITORY" };
    } else if (path.endsWith("/packages")) {
      body = {
        packages: [...packages.keys()].map((name) => ({
          name: `${root}/packages/${name}`,
        })),
      };
    } else {
      const [pkg, kind, id] = part!;
      const tags = packages.get(pkg)!;
      const name = `${root}/packages/${pkg}`;
      if (kind === "versions" && !id) {
        body = {
          versions: [...new Set(tags.values())].map((version) => ({
            name: `${name}/versions/${version}`,
            createTime: "2020-01-01T00:00:00Z",
          })),
        };
      } else if (kind === "versions") {
        body = { createTime: "2020-01-01T00:00:00Z" };
      } else if (kind === "tags" && !id) {
        const filter = url.searchParams.get("filter");
        body = {
          tags: [...tags].filter(([, version]) =>
            !filter || filter.endsWith(`/versions/${version}"`)
          ).map(([tag, version]) => ({
            name: `${name}/tags/${tag}`,
            version: `${name}/versions/${version}`,
          })),
        };
      } else if (init?.method === "DELETE") {
        tags.delete(id);
        body = {};
      } else body = { version: `${name}/versions/${tags.get(id)}` };
    }
    return new Response(JSON.stringify(body));
  };
  const start = performance.now();
  const report = await module.scan(
    module === baseline ? beforeConfig : config,
    { workers: 12, deleteWorkers: 32, summaryMaxTagDetails: 1000 },
    "execute",
    "fixture-token",
  );
  const milliseconds = performance.now() - start;
  const totals = report.totals as Record<string, number>;
  if (
    totals.deleted_tags !== sizes.reduce((a, b) => a + b, 0) ||
    totals.failed_tags || active
  ) throw new Error("Benchmark correctness failed");
  return {
    milliseconds,
    requests,
    peak_http_requests: peak,
    deleted: totals.deleted_tags,
  };
}
try {
  for (
    const [name, sizes] of [["balanced", Array(12).fill(32)], ["skewed", [
      256,
      ...Array(11).fill(8),
    ]]] as [string, number[]][]
  ) {
    const beforeSamples = [];
    const afterSamples = [];
    for (let iteration = 0; iteration < 3; iteration++) {
      beforeSamples.push(await trial(baseline, sizes));
      afterSamples.push(await trial(optimized, sizes));
    }
    const median = (samples: Awaited<ReturnType<typeof trial>>[]) =>
      samples.sort((a, b) => a.milliseconds - b.milliseconds)[1];
    const before = median(beforeSamples);
    const after = median(afterSamples);
    if (before.requests !== after.requests) {
      throw new Error("Request count changed");
    }
    console.log(
      JSON.stringify({
        fixture: name,
        delay_per_request_ms: 2,
        before,
        after,
        speedup: before.milliseconds / after.milliseconds,
      }),
    );
  }
} finally {
  globalThis.fetch = originalFetch;
}
