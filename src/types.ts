export type OutputFormat = "table" | "json" | "csv" | "markdown";

export interface PRData {
  number: number;
  repo: string;
  author: string;
  createdAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  reviewCycles: number | null; // null = not fetched
}

export interface EngineerMonthStats {
  username: string;
  displayName: string | null; // GitHub profile name, null if not set or fetch failed
  month: string; // "YYYY-MM"
  prsOpened: number;
  prsClosed: number;
  avgTimeToCloseHours: number | null; // null if no closed PRs in month
  avgCycles: number | null; // null if cycles not fetched or no closed PRs
}

export interface GitHubAppConfig {
  appId: number;
  privateKeyPath?: string; // path to .pem file
  privateKey?: string;     // inline PEM string (e.g. from an env var)
  installationId?: number; // auto-discovered from org if omitted
}

export interface Config {
  github: {
    token: string;           // PAT — used when app is absent
    organization: string;
    isEnterprise: boolean;
    enterpriseUrl: string;
    app?: GitHubAppConfig;   // GitHub App auth — overrides token when present
  };
  dateRange: {
    startDate: string;
    endDate: string;
  };
  options: {
    excludeRepos: string[];
    includeRepos: string[];
    maxConcurrentRequests: number;
    skipLineStats: boolean;
    pageSize: number;
  };
}

export interface OutputOptions {
  format: OutputFormat;
  outputFile?: string;
  skipLineStats: boolean;
}

export interface UserStats {
  username: string;
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  pullRequests: number;
  repos: string[];
}

export interface ComparisonStats {
  period1: TotalStats;
  period2: TotalStats;
  period1Range: { start: string; end: string };
  period2Range: { start: string; end: string };
}

export interface RepoInfo {
  name: string;
  isArchived: boolean;
}

export interface RepoStats {
  name: string;
  isArchived: boolean;
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  totalLines: number;
  pullRequests: number;
  contributors: number;
  contributorsList: string[];
  issuesCreated: number;
  issuesClosed: number;
  releases: number;
}

export interface TotalStats {
  repos: RepoStats[];
  totals: {
    commits: number;
    linesAdded: number;
    linesDeleted: number;
    totalLines: number;
    pullRequests: number;
    contributors: number;
    issuesCreated: number;
    issuesClosed: number;
    releases: number;
    repoCount: number;
  };
}
