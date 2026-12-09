import { readFileSync } from "fs";
import { resolve } from "path";
import { GitHubClient, GitHubApiError } from "./github-client.js";
import {
  printResults,
  initProgress,
  updateRepoStatus,
  completeRepo,
  clearProgress,
  setQuietMode,
} from "./output.js";
import {
  formatUserStatsAsJson,
  formatUserStatsAsCsv,
  formatUserStatsAsMarkdown,
  formatUserStatsAsTable,
  formatComparisonAsJson,
  formatComparisonAsTable,
  formatEngineerMonthAsJson,
  formatEngineerMonthAsCsv,
  formatEngineerMonthAsMarkdown,
  formatEngineerMonthAsTable,
  writeOutput,
} from "./formatters.js";
import type {
  Config,
  TotalStats,
  RepoStats,
  RepoInfo,
  OutputFormat,
  OutputOptions,
  UserStats,
  ComparisonStats,
  PRData,
  EngineerMonthStats,
} from "./types.js";

interface CliOptions {
  configPath?: string;
  startDate?: string;
  endDate?: string;
  format: OutputFormat;
  outputFile?: string;
  dryRun: boolean;
  byUser: boolean;
  prMetrics: boolean;
  skipReviewCycles: boolean;
  resolveInstallation: boolean;
  compare?: { start1: string; end1: string; start2: string; end2: string };
}

function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  const options: CliOptions = {
    format: "table",
    dryRun: false,
    byUser: false,
    prMetrics: false,
    skipReviewCycles: false,
    resolveInstallation: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case "--config":
        options.configPath = args[++i];
        break;
      case "--start":
        options.startDate = args[++i];
        break;
      case "--end":
        options.endDate = args[++i];
        break;
      case "--format":
        const format = args[++i];
        if (["table", "json", "csv", "markdown"].includes(format)) {
          options.format = format as OutputFormat;
        } else {
          console.error(`Error: Invalid format "${format}". Valid options: table, json, csv, markdown`);
          process.exit(1);
        }
        break;
      case "--output":
      case "-o":
        options.outputFile = args[++i];
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--by-user":
        options.byUser = true;
        break;
      case "--pr-metrics":
        options.prMetrics = true;
        break;
      case "--skip-review-cycles":
        options.skipReviewCycles = true;
        break;
      case "--resolve-installation":
        options.resolveInstallation = true;
        break;
      case "--compare":
        // Expects format: --compare start1 end1 start2 end2
        const start1 = args[++i];
        const end1 = args[++i];
        const start2 = args[++i];
        const end2 = args[++i];
        if (!start1 || !end1 || !start2 || !end2) {
          console.error("Error: --compare requires 4 dates: start1 end1 start2 end2");
          process.exit(1);
        }
        options.compare = { start1, end1, start2, end2 };
        break;
      case "--help":
        printUsage();
        process.exit(0);
    }
  }

  return options;
}

function loadConfig(configPath?: string): Config {
  const path = configPath ?? resolve(process.cwd(), "config.json");

  try {
    const content = readFileSync(path, "utf-8");
    return JSON.parse(content) as Config;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      console.error(`Error: Configuration file not found at ${path}`);
      console.error("Please create a config.json file based on the template.");
      process.exit(1);
    }
    throw error;
  }
}

function validateConfig(config: Config): void {
  const hasToken = config.github.token && config.github.token !== "YOUR_GITHUB_PERSONAL_ACCESS_TOKEN";
  const hasApp = !!config.github.app;

  if (!hasToken && !hasApp) {
    console.error("Error: configure either github.token (PAT) or github.app in config.json");
    process.exit(1);
  }
  if (hasToken && hasApp) {
    console.error("Error: set github.token or github.app — not both");
    process.exit(1);
  }
  if (hasApp) {
    const app = config.github.app!;
    if (!app.appId) {
      console.error("Error: github.app.appId is required");
      process.exit(1);
    }
    if (!app.privateKey && !app.privateKeyPath) {
      console.error("Error: github.app.privateKey or github.app.privateKeyPath is required");
      process.exit(1);
    }
  }

  if (!config.github.organization || config.github.organization === "YOUR_ORG_NAME") {
    console.error("Error: GitHub organization not configured in config.json");
    process.exit(1);
  }

  const startDate = new Date(config.dateRange.startDate);
  const endDate = new Date(config.dateRange.endDate);

  if (isNaN(startDate.getTime())) {
    console.error("Error: Invalid start date format. Use YYYY-MM-DD");
    process.exit(1);
  }

  if (isNaN(endDate.getTime())) {
    console.error("Error: Invalid end date format. Use YYYY-MM-DD");
    process.exit(1);
  }

  if (startDate > endDate) {
    console.error("Error: Start date must be before end date");
    process.exit(1);
  }
}

// Runs up to `limit` tasks concurrently; as each finishes the next queued task starts.
// Unlike slice-based batching, this never stalls waiting for the slowest item in a batch.
async function withConcurrency<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: (T | undefined)[] = new Array(tasks.length);
  let next = 0;

  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results as T[];
}

async function processRepos(
  client: GitHubClient,
  repos: RepoInfo[],
  concurrency: number
): Promise<RepoStats[]> {
  const results: RepoStats[] = new Array(repos.length);

  initProgress(repos.length);
  client.setProgressCallback((repoName, task) => {
    updateRepoStatus(repoName, task);
  });

  await withConcurrency(
    repos.map((repo, i) => async () => {
      updateRepoStatus(repo.name, "starting...");
      results[i] = await client.getRepoStats(repo);
      completeRepo(repo.name);
    }),
    concurrency
  );

  clearProgress();
  return results;
}

function calculateTotals(repos: RepoStats[]): TotalStats {
  // Collect unique contributors across all repos (including archived)
  const uniqueContributors = new Set<string>();

  // Count stats from all repos (including archived)
  const totals = repos.reduce(
    (acc, repo) => {
      // Add all contributors from this repo to the unique set
      for (const contributor of repo.contributorsList) {
        uniqueContributors.add(contributor);
      }

      return {
        commits: acc.commits + repo.commits,
        linesAdded: acc.linesAdded + repo.linesAdded,
        linesDeleted: acc.linesDeleted + repo.linesDeleted,
        totalLines: acc.totalLines + repo.totalLines,
        pullRequests: acc.pullRequests + repo.pullRequests,
        contributors: 0, // Will be set below
        issuesCreated: 0,
        issuesClosed: 0,
        releases: acc.releases + repo.releases,
        repoCount: acc.repoCount + 1,
      };
    },
    {
      commits: 0,
      linesAdded: 0,
      linesDeleted: 0,
      totalLines: 0,
      pullRequests: 0,
      contributors: 0,
      issuesCreated: 0,
      issuesClosed: 0,
      releases: 0,
      repoCount: 0,
    }
  );

  // Set unique contributor count across all active repos
  totals.contributors = uniqueContributors.size;

  return { repos, totals };
}

function calculateUserStats(repos: RepoStats[]): UserStats[] {
  const userMap = new Map<string, UserStats>();

  for (const repo of repos) {
    for (const contributor of repo.contributorsList) {
      if (!userMap.has(contributor)) {
        userMap.set(contributor, {
          username: contributor,
          commits: 0,
          linesAdded: 0,
          linesDeleted: 0,
          pullRequests: 0,
          repos: [],
        });
      }
      const user = userMap.get(contributor)!;
      user.repos.push(repo.name);
    }
  }

  // Note: Per-user line stats and PR counts require additional API calls
  // For now, we track which repos each user contributed to
  // Commit counts per user would require iterating through commits

  return Array.from(userMap.values());
}

async function runDryRun(config: Config, client: GitHubClient): Promise<void> {
  console.log("\n  DRY RUN - No API calls will be made to fetch statistics\n");
  console.log(`  Organization: ${config.github.organization}`);
  console.log(`  Date Range: ${config.dateRange.startDate} to ${config.dateRange.endDate}\n`);

  console.log("  Fetching repository list...\n");
  const repos = await client.getOrgRepos();

  if (repos.length === 0) {
    console.log("  No repositories found matching the criteria.");
    return;
  }

  const archivedCount = repos.filter((r) => r.isArchived).length;
  const activeCount = repos.length - archivedCount;

  console.log(`  Found ${repos.length} repositories (${activeCount} active, ${archivedCount} archived):\n`);

  // Sort and display
  const activeRepos = repos.filter((r) => !r.isArchived).sort((a, b) => a.name.localeCompare(b.name));
  const archivedRepos = repos.filter((r) => r.isArchived).sort((a, b) => a.name.localeCompare(b.name));

  if (activeRepos.length > 0) {
    console.log("  Active repositories:");
    for (const repo of activeRepos) {
      console.log(`    - ${repo.name}`);
    }
    console.log();
  }

  if (archivedRepos.length > 0) {
    console.log("  Archived repositories:");
    for (const repo of archivedRepos) {
      console.log(`    - ${repo.name} [archived]`);
    }
    console.log();
  }

  // Show what would be analyzed
  console.log("  Analysis would include:");
  console.log(`    - Commits on default branch within date range`);
  if (!config.options.skipLineStats) {
    console.log(`    - Lines of code added/deleted`);
  }
  console.log(`    - Pull requests created`);
  console.log(`    - Unique contributors`);
  console.log(`    - Releases published`);
  console.log();

  // Show configuration
  console.log("  Configuration:");
  console.log(`    - Max concurrent requests: ${config.options.maxConcurrentRequests}`);
  console.log(`    - Page size: ${config.options.pageSize}`);
  console.log(`    - Skip line stats: ${config.options.skipLineStats}`);
  if (config.options.includeRepos.length > 0) {
    console.log(`    - Include only: ${config.options.includeRepos.join(", ")}`);
  }
  if (config.options.excludeRepos.length > 0) {
    console.log(`    - Exclude: ${config.options.excludeRepos.join(", ")}`);
  }
  console.log();
}

async function runComparison(
  config: Config,
  client: GitHubClient,
  compare: { start1: string; end1: string; start2: string; end2: string },
  cliOptions: CliOptions
): Promise<void> {
  console.log("\n  Running Period Comparison...\n");

  // Period 1
  console.log(`  Analyzing Period 1: ${compare.start1} to ${compare.end1}`);
  config.dateRange.startDate = compare.start1;
  config.dateRange.endDate = compare.end1;

  const repos1 = await client.getOrgRepos();
  const repoStats1 = await processRepos(client, repos1, config.options.maxConcurrentRequests);
  const period1 = calculateTotals(repoStats1);

  // Period 2
  console.log(`\n  Analyzing Period 2: ${compare.start2} to ${compare.end2}`);
  config.dateRange.startDate = compare.start2;
  config.dateRange.endDate = compare.end2;

  // Clear caches for fresh data
  client.clearBranchCache();

  const repos2 = await client.getOrgRepos();
  const repoStats2 = await processRepos(client, repos2, config.options.maxConcurrentRequests);
  const period2 = calculateTotals(repoStats2);

  const comparison: ComparisonStats = {
    period1,
    period2,
    period1Range: { start: compare.start1, end: compare.end1 },
    period2Range: { start: compare.start2, end: compare.end2 },
  };

  // Output comparison
  if (cliOptions.format === "json") {
    writeOutput(formatComparisonAsJson(comparison), cliOptions.outputFile);
  } else {
    formatComparisonAsTable(comparison);
  }

  console.log(`  API Rate Limit: ${client.getRateLimitRemaining()} requests remaining\n`);
}

async function runByUser(
  config: Config,
  repoStats: RepoStats[],
  cliOptions: CliOptions
): Promise<void> {
  const userStats = calculateUserStats(repoStats);

  switch (cliOptions.format) {
    case "json":
      writeOutput(
        formatUserStatsAsJson(userStats, config.dateRange.startDate, config.dateRange.endDate),
        cliOptions.outputFile
      );
      break;
    case "csv":
      writeOutput(formatUserStatsAsCsv(userStats), cliOptions.outputFile);
      break;
    case "markdown":
      writeOutput(
        formatUserStatsAsMarkdown(userStats, config.dateRange.startDate, config.dateRange.endDate),
        cliOptions.outputFile
      );
      break;
    case "table":
    default:
      formatUserStatsAsTable(userStats, config.dateRange.startDate, config.dateRange.endDate);
  }
}

function aggregateByEngineerMonth(prs: PRData[]): EngineerMonthStats[] {
  type Bucket = {
    prsOpened: number;
    prsClosed: number;
    closeTimes: number[];
    cycles: number[];
  };

  const map = new Map<string, Bucket>();
  const getOrCreate = (username: string, month: string): Bucket => {
    const k = `${username}\0${month}`;
    if (!map.has(k)) {
      map.set(k, { prsOpened: 0, prsClosed: 0, closeTimes: [], cycles: [] });
    }
    return map.get(k)!;
  };

  const monthOf = (iso: string) => iso.substring(0, 7);
  const avg = (arr: number[]): number | null =>
    arr.length === 0 ? null : Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10;

  for (const pr of prs) {
    getOrCreate(pr.author, monthOf(pr.createdAt)).prsOpened++;

    if (pr.closedAt) {
      const bucket = getOrCreate(pr.author, monthOf(pr.closedAt));
      bucket.prsClosed++;
      const hours =
        (new Date(pr.closedAt).getTime() - new Date(pr.createdAt).getTime()) / 3_600_000;
      bucket.closeTimes.push(hours);
      if (pr.reviewCycles !== null) {
        bucket.cycles.push(pr.reviewCycles);
      }
    }
  }

  const result: EngineerMonthStats[] = [];
  for (const [k, v] of map.entries()) {
    const sep = k.indexOf("\0");
    result.push({
      username: k.substring(0, sep),
      displayName: null,
      month: k.substring(sep + 1),
      prsOpened: v.prsOpened,
      prsClosed: v.prsClosed,
      avgTimeToCloseHours: avg(v.closeTimes),
      avgCycles: avg(v.cycles),
    });
  }

  result.sort((a, b) => {
    const u = a.username.localeCompare(b.username);
    return u !== 0 ? u : a.month.localeCompare(b.month);
  });

  return result;
}

async function runPRMetrics(
  config: Config,
  client: GitHubClient,
  repos: RepoInfo[],
  fetchCycles: boolean,
  cliOptions: CliOptions
): Promise<void> {
  const { startDate, endDate } = config.dateRange;
  const concurrency = config.options.maxConcurrentRequests;
  const isQuiet = cliOptions.format !== "table";

  const statusLine = (msg: string): void => {
    if (isQuiet) process.stderr.write(`  ${msg}\n`);
  };

  // ── Phase 1: fetch PR lists for all repos ────────────────────────────────
  const allPRs: PRData[] = [];
  let reposProcessed = 0;

  initProgress(repos.length);
  client.setProgressCallback((repoName, task) => updateRepoStatus(repoName, task));

  await withConcurrency(
    repos.map((repo) => async () => {
      const prs = await client.getPRsInRange(repo.name, startDate, endDate);
      // Array.push from concurrent async tasks is safe — JS is single-threaded
      allPRs.push(...prs);
      reposProcessed++;
      const summary = `${prs.length} PR${prs.length !== 1 ? "s" : ""}`;
      updateRepoStatus(repo.name, `complete (${summary})`);
      statusLine(`[${reposProcessed}/${repos.length}] ${repo.name}: ${summary}`);
      completeRepo(repo.name);
    }),
    concurrency
  );

  clearProgress();

  // ── Phase 2: fetch review cycles for every PR ────────────────────────────
  if (fetchCycles && allPRs.length > 0) {
    const actual = Math.min(allPRs.length, concurrency);

    if (!isQuiet) {
      console.log(`\n  Fetching review cycles for ${allPRs.length} PRs (${actual} concurrent)...\n`);
    }
    statusLine(`Fetching review cycles for ${allPRs.length} PRs...`);

    initProgress(allPRs.length, "PRs");

    let cyclesSkipped = 0;
    await withConcurrency(
      allPRs.map((pr) => async () => {
        pr.reviewCycles = await client.getPRReviewCycles(pr.repo, pr.number);
        if (pr.reviewCycles === null) cyclesSkipped++;
        completeRepo(`PR #${pr.number}`);
      }),
      actual
    );

    clearProgress();

    if (cyclesSkipped > 0) {
      const pct = Math.round((cyclesSkipped / allPRs.length) * 100);
      const hint =
        pct >= 20
          ? "\n  Tip: run with --skip-review-cycles to bypass this entirely."
          : "";
      process.stderr.write(
        `  Warning: ${cyclesSkipped}/${allPRs.length} review cycle fetches failed (${pct}%).\n` +
          `  Affected PRs still count toward opened/closed/time metrics; avg cycles shows — for those months.${hint}\n\n`
      );
    } else {
      statusLine("Review cycles complete.");
    }
  }

  // ── Output ────────────────────────────────────────────────────────────────
  const stats = aggregateByEngineerMonth(allPRs);

  // ── Fetch display names ───────────────────────────────────────────────────
  const uniqueLogins = [...new Set(stats.map((s) => s.username))];
  statusLine(`Fetching display names for ${uniqueLogins.length} engineers...`);
  if (!isQuiet) {
    process.stdout.write(`  Fetching display names for ${uniqueLogins.length} engineers...\n`);
  }
  const nameMap = new Map<string, string | null>();
  await withConcurrency(
    uniqueLogins.map((login) => async () => {
      nameMap.set(login, await client.getUserDisplayName(login));
    }),
    concurrency
  );
  for (const s of stats) {
    s.displayName = nameMap.get(s.username) ?? null;
  }

  switch (cliOptions.format) {
    case "json":
      writeOutput(formatEngineerMonthAsJson(stats, startDate, endDate), cliOptions.outputFile);
      break;
    case "csv":
      writeOutput(formatEngineerMonthAsCsv(stats), cliOptions.outputFile);
      break;
    case "markdown":
      writeOutput(formatEngineerMonthAsMarkdown(stats, startDate, endDate), cliOptions.outputFile);
      break;
    case "table":
    default:
      formatEngineerMonthAsTable(stats, startDate, endDate);
  }
}

async function main(): Promise<void> {
  console.log("\n  GitHub Activity Metric Extractor");
  console.log("  ================================\n");

  const cliOptions = parseArgs();

  // Set quiet mode for non-table formats
  if (cliOptions.format !== "table") {
    setQuietMode(true);
  }

  // Load and validate configuration
  const config = loadConfig(cliOptions.configPath);

  // Apply command line date overrides
  if (cliOptions.startDate) {
    config.dateRange.startDate = cliOptions.startDate;
  }
  if (cliOptions.endDate) {
    config.dateRange.endDate = cliOptions.endDate;
  }

  validateConfig(config);

  // --resolve-installation: look up the GitHub App installation ID for this org and exit
  if (cliOptions.resolveInstallation) {
    if (!config.github.app) {
      console.error("Error: --resolve-installation requires github.app to be configured");
      process.exit(1);
    }
    console.log(`\n  Looking up GitHub App installation for org "${config.github.organization}"...\n`);
    const installationId = await GitHubClient.resolveInstallationId(config);
    console.log(`  Installation ID: ${installationId}`);
    console.log(`\n  Add this to your config.json:\n`);
    console.log(`    "app": {`);
    console.log(`      "appId": ${config.github.app.appId},`);
    console.log(`      "privateKeyPath": "...",`);
    console.log(`      "installationId": ${installationId}`);
    console.log(`    }\n`);
    return;
  }

  // Initialize GitHub client
  const client = new GitHubClient(config);

  // Wire up a fallback progress handler before any API calls so retry/rate-limit
  // messages are always visible even before a mode-specific handler is set
  client.setProgressCallback((repoName, task) => {
    process.stderr.write(`  [${repoName}] ${task}\n`);
  });

  // Handle dry run
  if (cliOptions.dryRun) {
    await runDryRun(config, client);
    return;
  }

  // Handle comparison mode
  if (cliOptions.compare) {
    await runComparison(config, client, cliOptions.compare, cliOptions);
    return;
  }

  // Standard run
  if (cliOptions.format === "table") {
    console.log(`  Organization: ${config.github.organization}`);
    console.log(`  Date Range: ${config.dateRange.startDate} to ${config.dateRange.endDate}\n`);
    console.log("  Fetching repositories...");
  }

  const repos = await client.getOrgRepos();

  if (repos.length === 0) {
    console.log("  No repositories found matching the criteria.");
    process.exit(0);
  }

  if (cliOptions.format === "table") {
    console.log(`  Found ${repos.length} repositories\n`);
  }

  // Handle PR metrics mode
  if (cliOptions.prMetrics) {
    if (cliOptions.format === "table") {
      const cyclesNote = cliOptions.skipReviewCycles ? " (review cycles skipped)" : "";
      console.log(`  Analyzing PR metrics by engineer & month${cyclesNote}...\n`);
    }
    await runPRMetrics(config, client, repos, !cliOptions.skipReviewCycles, cliOptions);
    if (cliOptions.format === "table") {
      console.log(`  API Rate Limit: ${client.getRateLimitRemaining()} requests remaining\n`);
    }
    return;
  }

  if (cliOptions.format === "table") {
    console.log("  Analyzing repositories...\n");
  }

  // Process repositories with configured concurrency
  const repoStats = await processRepos(client, repos, config.options.maxConcurrentRequests);

  // Handle by-user mode
  if (cliOptions.byUser) {
    await runByUser(config, repoStats, cliOptions);
    if (cliOptions.format === "table") {
      console.log(`  API Rate Limit: ${client.getRateLimitRemaining()} requests remaining\n`);
    }
    return;
  }

  // Calculate and display results
  const totalStats = calculateTotals(repoStats);

  const outputOptions: OutputOptions = {
    format: cliOptions.format,
    outputFile: cliOptions.outputFile,
    skipLineStats: config.options.skipLineStats,
  };

  printResults(
    totalStats,
    config.dateRange.startDate,
    config.dateRange.endDate,
    config.options.skipLineStats,
    outputOptions
  );

  // Show rate limit status for table format
  if (cliOptions.format === "table") {
    console.log(`  API Rate Limit: ${client.getRateLimitRemaining()} requests remaining\n`);
  }
}

function printUsage(): void {
  console.log(`
  Usage: yarn start [options]

  Options:
    --config <path>         Path to configuration file (default: ./config.json)
    --start <date>          Override start date (YYYY-MM-DD)
    --end <date>            Override end date (YYYY-MM-DD)
    --format <format>       Output format: table, json, csv, markdown (default: table)
    --output, -o <file>     Write output to a file in ./output (name only; directories ignored)
    --dry-run                Show what would be analyzed without making API calls
    --by-user                Show metrics broken down by contributor
    --pr-metrics             Show PR metrics by engineer & month (opened, closed,
                             avg time to close, avg review cycles)
    --skip-review-cycles     Skip per-PR review API calls when using --pr-metrics
                             (faster, omits avg cycles column)
    --resolve-installation   Look up and print the GitHub App installation ID for
                             the configured org (GitHub App auth only)
    --compare <dates>        Compare two periods (start1 end1 start2 end2)
    --help                   Show this help message

  Authentication:
    PAT (Personal Access Token) — set github.token in config.json
    GitHub App                 — set github.app.{appId, privateKeyPath, installationId}
                                 Run --resolve-installation to look up installationId

  Examples:
    yarn start
    yarn start --config /path/to/config.json
    yarn start --start 2024-01-01 --end 2024-06-30
    yarn start --format json --output report.json
    yarn start --format csv -o metrics.csv
    yarn start --format markdown -o report.md
    yarn start --dry-run
    yarn start --by-user
    yarn start --by-user --format json -o users.json
    yarn start --pr-metrics
    yarn start --pr-metrics --skip-review-cycles
    yarn start --pr-metrics --format csv -o pr-metrics.csv
    yarn start --compare 2024-01-01 2024-06-30 2024-07-01 2024-12-31
    yarn start --resolve-installation
  `);
}

main().catch((error) => {
  clearProgress();
  if (error instanceof GitHubApiError) {
    console.error(`\n  Error in repository "${error.repoName}" during "${error.operation}":`);
    console.error(`    ${error.originalError.message}`);
    if ("status" in error.originalError) {
      console.error(`    HTTP Status: ${(error.originalError as { status: number }).status}`);
    }
  } else {
    console.error("\n  Error:", error instanceof Error ? error.message : error);
  }
  process.exit(1);
});
