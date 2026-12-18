"use client";

import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip as UiTooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { EnterpriseFeatureCard } from "@/components/enterprise-feature-card";
import { useLicenseStatus } from "@/hooks/use-license-status";
import type { LicenseState } from "@/lib/license-state";
import { buildChartData } from "@/lib/usage-chart-data";
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from "recharts";

interface AgentSummary {
  agentId: string;
  agentName: string;
  totalInputTokens: string | null;
  totalOutputTokens: string | null;
  totalCacheReadTokens: string | null;
  totalCacheWriteTokens: string | null;
  totalCost: string | null;
  deleted?: boolean;
}

interface SourceBucket {
  inputTokens: string | null;
  outputTokens: string | null;
  cacheReadTokens: string | null;
  cacheWriteTokens: string | null;
  cost: string | null;
}

interface SourceTotals {
  chat: SourceBucket;
  system: SourceBucket;
  plugin: SourceBucket;
  /** Absent from an API that predates knowledge-base indexing costs. */
  indexing?: SourceBucket;
}

interface SummaryResponse {
  agents: AgentSummary[];
  totals?: SourceTotals;
}

interface TimeseriesPoint {
  date: string;
  inputTokens: string | null;
  outputTokens: string | null;
  cacheReadTokens: string | null;
  cacheWriteTokens: string | null;
  cost: string | null;
}

interface UserSummary {
  userId: string;
  userName: string;
  totalInputTokens: string | null;
  totalOutputTokens: string | null;
  totalCacheReadTokens: string | null;
  totalCacheWriteTokens: string | null;
  totalCost: string | null;
}

interface ByUserResponse {
  users: UserSummary[];
}

interface TimeseriesResponse {
  data: TimeseriesPoint[];
}

interface UsageDashboardProps {
  isEnterprise?: boolean;
  licenseState?: LicenseState;
  licensePeriodEnd?: string | null;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

const NO_PRICING_HINT = "No pricing data available for this model";

function FormattedCost({ value }: { value: number | null }) {
  if (value === null) return <span title={NO_PRICING_HINT}>{"\u2014"}</span>;
  // A real cost under half a cent would round to "$0.00", which reads as free.
  if (value > 0 && value < 0.005) {
    // numeric(10,6) in usage_records: six decimals is the stored precision.
    const exact = `$${String(Number(value.toFixed(6)))}`;
    return (
      <span title={exact} aria-label={`less than one cent, ${exact}`}>
        {"<$0.01"}
      </span>
    );
  }
  return <>{`$${value.toFixed(2)}`}</>;
}

type DaysOption = 7 | 30 | 90 | "all";

const PERIOD_OPTIONS: { label: string; value: DaysOption }[] = [
  { label: "7d", value: 7 },
  { label: "30d", value: 30 },
  { label: "90d", value: 90 },
  { label: "All", value: "all" },
];

/** Show dots on chart lines when there is at most one data point (otherwise the single point is invisible). */
export function shouldShowDots(dataLength: number): boolean {
  return dataLength <= 1;
}

function StatCard({
  label,
  value,
  subtitle,
}: {
  label: string;
  value: React.ReactNode;
  subtitle?: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="p-3 pb-1 sm:p-4 sm:pb-1">
        <CardTitle className="text-[10px] sm:text-xs font-medium text-muted-foreground">
          {label}
        </CardTitle>
      </CardHeader>
      <CardContent className="p-3 pt-0 sm:p-4 sm:pt-0">
        <p className="text-base sm:text-xl font-bold truncate">{value}</p>
        {subtitle && <p className="text-[10px] sm:text-xs text-muted-foreground">{subtitle}</p>}
      </CardContent>
    </Card>
  );
}

export function UsageDashboard({
  isEnterprise: initialEnterprise = false,
  licenseState = "community",
  licensePeriodEnd = null,
}: UsageDashboardProps) {
  // The server-rendered value stands until a fresh status arrives (it may be
  // stale after a dev toggle). A failed refetch changes nothing.
  const enterprise = useLicenseStatus().license?.enterprise ?? initialEnterprise;
  const [days, setDays] = useState<DaysOption>(30);
  const [selectedAgent, setSelectedAgent] = useState("all");
  const [summary, setSummary] = useState<SummaryResponse | null>(null);
  const [timeseries, setTimeseries] = useState<TimeseriesResponse | null>(null);
  const [knownAgents, setKnownAgents] = useState<AgentSummary[]>([]);
  const [byUser, setByUser] = useState<ByUserResponse | null>(null);
  const [activeTab, setActiveTab] = useState("by-agent");
  const [error, setError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [byUserError, setByUserError] = useState<string | null>(null);
  const [byUserRetryKey, setByUserRetryKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams();
    params.set("days", days === "all" ? "0" : String(days));
    if (selectedAgent !== "all") params.set("agentId", selectedAgent);
    const qs = params.toString() ? `?${params.toString()}` : "";

    const tsParams = new URLSearchParams(params);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) tsParams.set("tz", tz);
    const tsQs = tsParams.toString() ? `?${tsParams.toString()}` : "";

    Promise.all([
      fetch(`/api/usage/summary${qs}`).then((r) => {
        if (!r.ok) throw new Error(`Summary API error: ${r.status}`);
        return r.json();
      }),
      fetch(`/api/usage/timeseries${tsQs}`).then((r) => {
        if (!r.ok) throw new Error(`Timeseries API error: ${r.status}`);
        return r.json();
      }),
    ])
      .then(([summaryData, timeseriesData]) => {
        if (!cancelled) {
          setError(null);
          setSummary(summaryData);
          setTimeseries(timeseriesData);
          // Only update agent list when not filtering by agent (to keep full list)
          if (selectedAgent === "all" && summaryData.agents?.length > 0) {
            setKnownAgents(summaryData.agents);
          }
        }
      })
      .catch((err) => {
        console.error("[usage] Failed to fetch usage data:", err);
        if (!cancelled) {
          setError("Failed to load usage data.");
          setSummary(null);
          setTimeseries(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [days, selectedAgent, retryKey]);

  useEffect(() => {
    if (!enterprise || activeTab !== "by-user") return;
    let cancelled = false;
    const params = new URLSearchParams();
    params.set("days", days === "all" ? "0" : String(days));
    if (selectedAgent !== "all") params.set("agentId", selectedAgent);
    const qs = params.toString() ? `?${params.toString()}` : "";

    fetch(`/api/usage/by-user${qs}`)
      .then((r) => {
        if (!r.ok) throw new Error(`By-user API error: ${r.status}`);
        return r.json();
      })
      .then((data) => {
        if (!cancelled) {
          setByUserError(null);
          setByUser(data);
        }
      })
      .catch((err) => {
        console.error("[usage] Failed to fetch by-user data:", err);
        if (!cancelled) {
          setByUserError("Failed to load user data.");
          setByUser(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [enterprise, activeTab, days, selectedAgent, byUserRetryKey]);

  function handleByUserRetry() {
    setByUserError(null);
    setByUser(null);
    setByUserRetryKey((k) => k + 1);
  }

  function handleDaysChange(value: DaysOption) {
    setError(null);
    setByUserError(null);
    setSummary(null);
    setTimeseries(null);
    setByUser(null);
    setDays(value);
  }

  function handleAgentChange(value: string) {
    setError(null);
    setByUserError(null);
    setSummary(null);
    setTimeseries(null);
    setByUser(null);
    setSelectedAgent(value);
  }

  function handleTabChange(value: string) {
    setActiveTab(value);
  }

  const loading = summary === null || timeseries === null;

  const totalTokens = (summary?.agents ?? []).reduce(
    (acc, a) => acc + Number(a.totalInputTokens ?? 0) + Number(a.totalOutputTokens ?? 0),
    0
  );
  const totalCost = (() => {
    const agents = summary?.agents ?? [];
    if (agents.length === 0) return null;
    const allNull = agents.every((a) => a.totalCost === null);
    if (allNull) return null;
    return agents.reduce((acc, a) => acc + Number(a.totalCost ?? 0), 0);
  })();
  const totalCacheTokens = (summary?.agents ?? []).reduce(
    (acc, a) => acc + Number(a.totalCacheReadTokens ?? 0) + Number(a.totalCacheWriteTokens ?? 0),
    0
  );

  function bucketTotals(b: SourceBucket | undefined): { tokens: number; cost: number | null } {
    if (!b) return { tokens: 0, cost: null };
    return {
      tokens: Number(b.inputTokens ?? 0) + Number(b.outputTokens ?? 0),
      cost: b.cost !== null ? Number(b.cost) : null,
    };
  }

  const chatBucket = bucketTotals(summary?.totals?.chat);
  const systemBucket = bucketTotals(summary?.totals?.system);
  const pluginBucket = bucketTotals(summary?.totals?.plugin);
  const indexingBucket = bucketTotals(summary?.totals?.indexing);

  const chartData = buildChartData(timeseries?.data);

  const hasData = (summary?.agents?.length ?? 0) > 0;

  // Headline KPI cards plus an optional per-source breakdown. Following the
  // pattern established by the Anthropic/OpenAI usage dashboards, the breakdown
  // only appears once it distinguishes >= 2 sources — a lone source card would
  // just duplicate "Total Tokens" (e.g. Chat == Total when system/plugin are
  // zero). The grid then lays every visible card out in a single row
  // (--stat-cols) so the chart below is never pushed off-screen.
  const sourceCards = [
    { label: "Chat Tokens", bucket: chatBucket },
    { label: "System Tokens", bucket: systemBucket },
    { label: "Plugin Tokens", bucket: pluginBucket },
    { label: "Indexing / OCR", bucket: indexingBucket },
  ].filter((s) => s.bucket.tokens > 0);
  const showBreakdown = Boolean(summary?.totals) && sourceCards.length >= 2;

  const statCards: { label: string; value: React.ReactNode; subtitle?: React.ReactNode }[] = [
    {
      label: "Total Tokens",
      value: formatTokens(totalTokens),
      subtitle: <FormattedCost value={totalCost} />,
    },
    { label: "Estimated Cost", value: <FormattedCost value={totalCost} /> },
  ];
  if (totalCacheTokens > 0) {
    statCards.push({ label: "Cache Tokens", value: formatTokens(totalCacheTokens) });
  }
  if (showBreakdown) {
    for (const { label, bucket } of sourceCards) {
      statCards.push({
        label,
        value: formatTokens(bucket.tokens),
        subtitle: <FormattedCost value={bucket.cost} />,
      });
    }
  }

  function handleRetry() {
    setError(null);
    setSummary(null);
    setTimeseries(null);
    setRetryKey((k) => k + 1);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <h2 className="text-2xl font-bold">Usage & Costs</h2>
        <div className="flex flex-wrap items-center gap-2 lg:gap-3">
          <select
            aria-label="Select time period"
            value={String(days)}
            onChange={(e) => {
              const v = e.target.value;
              handleDaysChange(v === "all" ? "all" : (Number(v) as 7 | 30 | 90));
            }}
            className="border-input bg-transparent text-sm rounded-md border px-3 py-1.5 h-8 lg:hidden"
          >
            {PERIOD_OPTIONS.map((opt) => (
              <option key={opt.label} value={String(opt.value)}>
                {opt.label}
              </option>
            ))}
          </select>
          <div className="hidden lg:flex gap-1">
            {PERIOD_OPTIONS.map((opt) => (
              <Button
                key={opt.label}
                variant={days === opt.value ? "default" : "outline"}
                size="sm"
                onClick={() => handleDaysChange(opt.value)}
              >
                {opt.label}
              </Button>
            ))}
          </div>
          {knownAgents.length > 0 && (
            <select
              aria-label="Filter by agent"
              value={selectedAgent}
              onChange={(e) => handleAgentChange(e.target.value)}
              className="border-input bg-transparent text-sm rounded-md border px-3 py-1.5 h-8"
            >
              <option value="all">All Agents</option>
              {knownAgents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  {a.agentName}
                  {a.deleted ? " (deleted)" : ""}
                </option>
              ))}
            </select>
          )}
          {hasData && (
            <TooltipProvider>
              <UiTooltip>
                <TooltipTrigger asChild>
                  <span tabIndex={!enterprise ? 0 : undefined}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!enterprise}
                      onClick={() => {
                        if (!enterprise) return;
                        const params = new URLSearchParams();
                        params.set("format", "csv");
                        params.set("days", days === "all" ? "0" : String(days));
                        if (selectedAgent !== "all") params.set("agentId", selectedAgent);
                        window.open(`/api/usage/export?${params.toString()}`);
                      }}
                    >
                      Export CSV
                    </Button>
                  </span>
                </TooltipTrigger>
                {!enterprise && (
                  <TooltipContent>
                    <p>Enterprise feature</p>
                  </TooltipContent>
                )}
              </UiTooltip>
            </TooltipProvider>
          )}
        </div>
      </div>

      {error ? (
        <div className="text-center py-8">
          <p className="text-muted-foreground mb-3">{error}</p>
          <Button variant="outline" onClick={handleRetry}>
            Retry
          </Button>
        </div>
      ) : loading ? (
        <p>Loading...</p>
      ) : !hasData ? (
        <p>No usage data available.</p>
      ) : (
        <>
          <div
            data-testid="usage-stat-grid"
            className="grid grid-cols-3 gap-2 sm:gap-3 sm:[grid-template-columns:repeat(var(--stat-cols),minmax(0,1fr))]"
            style={{ "--stat-cols": statCards.length } as React.CSSProperties}
          >
            {statCards.map((c) => (
              <StatCard key={c.label} label={c.label} value={c.value} subtitle={c.subtitle} />
            ))}
          </div>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle>Daily Token Usage</CardTitle>
            </CardHeader>
            <CardContent className="px-2 pb-2 sm:px-6 sm:pb-3">
              <ResponsiveContainer width="100%" height={220}>
                {/* No negative left margin: it pulled the y-axis labels past the
                    card edge and clipped "50.0k" to "0.0k" on a phone (#1300). */}
                <LineChart data={chartData} margin={{ left: 0, right: 5, top: 5, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="oklch(0.9 0 0)" />
                  <XAxis
                    dataKey="date"
                    tickFormatter={(d) => {
                      const date = new Date(d);
                      return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
                    }}
                    interval="preserveStartEnd"
                    tick={{ fontSize: 11 }}
                    tickMargin={4}
                  />
                  <YAxis tickFormatter={formatTokens} tick={{ fontSize: 11 }} width={45} />
                  <Tooltip
                    content={({ active, payload, label }) => {
                      if (!active || !payload?.length) return null;
                      const date = new Date(label as string);
                      return (
                        <div className="rounded-md border bg-background p-2 shadow-sm text-sm">
                          <p className="font-medium mb-1">
                            {date.toLocaleDateString("en-US", {
                              weekday: "short",
                              month: "short",
                              day: "numeric",
                            })}
                          </p>
                          {payload.map((entry) => (
                            <p key={entry.name} style={{ color: entry.color }}>
                              {entry.name}: {formatTokens(Number(entry.value ?? 0))}
                            </p>
                          ))}
                        </div>
                      );
                    }}
                  />
                  <Line
                    type="monotone"
                    dataKey="inputTokens"
                    stroke="oklch(0.65 0.195 50)"
                    strokeWidth={2}
                    dot={shouldShowDots(chartData.length)}
                    name="Input Tokens"
                  />
                  <Line
                    type="monotone"
                    dataKey="outputTokens"
                    stroke="oklch(0.62 0.1 230)"
                    strokeWidth={2}
                    dot={shouldShowDots(chartData.length)}
                    name="Output Tokens"
                  />
                  <Line
                    type="monotone"
                    dataKey="cachedTokens"
                    stroke="oklch(0.6 0.12 140)"
                    strokeWidth={2}
                    strokeDasharray="4 3"
                    dot={shouldShowDots(chartData.length)}
                    name="Cached Input"
                  />
                </LineChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>

          <Tabs value={activeTab} onValueChange={handleTabChange}>
            <TabsList>
              <TabsTrigger value="by-agent">By Agent</TabsTrigger>
              <TabsTrigger value="by-user">By User</TabsTrigger>
            </TabsList>
            <TabsContent value="by-agent" forceMount className="data-[state=inactive]:hidden">
              <Card>
                <CardHeader>
                  <CardTitle>Per-Agent Breakdown</CardTitle>
                </CardHeader>
                <CardContent>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Agent</TableHead>
                        <TableHead className="text-right">Input Tokens</TableHead>
                        <TableHead className="text-right">Output Tokens</TableHead>
                        {totalCacheTokens > 0 && (
                          <TableHead className="text-right">Cache Tokens</TableHead>
                        )}
                        <TableHead className="text-right">Cost</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {[...summary!.agents]
                        .sort((a, b) => {
                          const costDiff = Number(b.totalCost ?? 0) - Number(a.totalCost ?? 0);
                          if (costDiff !== 0) return costDiff;
                          return (
                            Number(b.totalInputTokens ?? 0) +
                            Number(b.totalOutputTokens ?? 0) -
                            Number(a.totalInputTokens ?? 0) -
                            Number(a.totalOutputTokens ?? 0)
                          );
                        })
                        .map((agent) => (
                          <TableRow key={agent.agentId}>
                            <TableCell className={agent.deleted ? "text-muted-foreground" : ""}>
                              {agent.agentName}
                              {agent.deleted ? " (deleted)" : ""}
                            </TableCell>
                            <TableCell className="text-right">
                              {formatTokens(Number(agent.totalInputTokens ?? 0))}
                            </TableCell>
                            <TableCell className="text-right">
                              {formatTokens(Number(agent.totalOutputTokens ?? 0))}
                            </TableCell>
                            {totalCacheTokens > 0 && (
                              <TableCell className="text-right">
                                {formatTokens(
                                  Number(agent.totalCacheReadTokens ?? 0) +
                                    Number(agent.totalCacheWriteTokens ?? 0)
                                )}
                              </TableCell>
                            )}
                            <TableCell className="text-right">
                              <FormattedCost
                                value={agent.totalCost !== null ? Number(agent.totalCost) : null}
                              />
                            </TableCell>
                          </TableRow>
                        ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </TabsContent>
            <TabsContent value="by-user" forceMount className="data-[state=inactive]:hidden">
              {enterprise ? (
                <Card>
                  <CardHeader>
                    <CardTitle>Per-User Breakdown</CardTitle>
                  </CardHeader>
                  <CardContent>
                    {byUserError ? (
                      <div className="text-center py-8">
                        <p className="text-muted-foreground mb-3">{byUserError}</p>
                        <Button variant="outline" onClick={handleByUserRetry}>
                          Retry
                        </Button>
                      </div>
                    ) : byUser === null ? (
                      <p>Loading...</p>
                    ) : (
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>User</TableHead>
                            <TableHead className="text-right">Input Tokens</TableHead>
                            <TableHead className="text-right">Output Tokens</TableHead>
                            {totalCacheTokens > 0 && (
                              <TableHead className="text-right">Cache Tokens</TableHead>
                            )}
                            <TableHead className="text-right">Cost</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {[...byUser.users]
                            .sort((a, b) => {
                              const costDiff = Number(b.totalCost ?? 0) - Number(a.totalCost ?? 0);
                              if (costDiff !== 0) return costDiff;
                              return (
                                Number(b.totalInputTokens ?? 0) +
                                Number(b.totalOutputTokens ?? 0) -
                                Number(a.totalInputTokens ?? 0) -
                                Number(a.totalOutputTokens ?? 0)
                              );
                            })
                            .map((user) => (
                              <TableRow key={user.userId}>
                                <TableCell>{user.userName}</TableCell>
                                <TableCell className="text-right">
                                  {formatTokens(Number(user.totalInputTokens ?? 0))}
                                </TableCell>
                                <TableCell className="text-right">
                                  {formatTokens(Number(user.totalOutputTokens ?? 0))}
                                </TableCell>
                                {totalCacheTokens > 0 && (
                                  <TableCell className="text-right">
                                    {formatTokens(
                                      Number(user.totalCacheReadTokens ?? 0) +
                                        Number(user.totalCacheWriteTokens ?? 0)
                                    )}
                                  </TableCell>
                                )}
                                <TableCell className="text-right">
                                  <FormattedCost
                                    value={user.totalCost !== null ? Number(user.totalCost) : null}
                                  />
                                </TableCell>
                              </TableRow>
                            ))}
                        </TableBody>
                      </Table>
                    )}
                  </CardContent>
                </Card>
              ) : (
                <EnterpriseFeatureCard
                  feature="Per-User Breakdown"
                  description="See which team members use the most tokens and which agents they prefer. Identify power users and optimize costs per person."
                  campaign="analytics"
                  isAdmin
                  licenseState={licenseState}
                  periodEnd={licensePeriodEnd}
                />
              )}
            </TabsContent>
          </Tabs>
        </>
      )}
    </div>
  );
}
