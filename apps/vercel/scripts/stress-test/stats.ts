export interface LatencySummary {
  readonly count: number;
  readonly minMs: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

export type CheckStatus = "pass" | "fail" | "skip";

export interface CheckResult {
  readonly phase: string;
  readonly group: string;
  readonly name: string;
  readonly status: CheckStatus;
  readonly durationMs: number;
  readonly detail?: string;
  readonly error?: string;
}

export interface BrowserUnderLoadMetrics {
  readonly consoleErrors: number;
  readonly pageErrors: number;
  readonly maxFrameGapMs: number;
  readonly p95FrameGapMs: number;
  readonly frameSamples: number;
  readonly liveSendReceiveMs: number;
  readonly browserDirectUploadMs: number;
  readonly burstTailRendered: boolean;
}

export interface LoadMetrics {
  readonly scale: "light" | "medium" | "heavy";
  readonly users: number;
  readonly concurrentSockets: number;
  readonly socketOpenLatency: LatencySummary | null;
  readonly fanout: {
    readonly rooms: number;
    readonly messagesSent: number;
    readonly expectedDeliveries: number;
    readonly receivedDeliveries: number;
    readonly lost: number;
    readonly outOfOrder: number;
    readonly ackLatency: LatencySummary | null;
    readonly deliveryLatency: LatencySummary | null;
    readonly completionLatency: LatencySummary | null;
    readonly deliveriesPerSec: number;
  };
  readonly uploads: {
    readonly count: number;
    readonly totalBytes: number;
    readonly uploadLatency: LatencySummary | null;
    readonly range206Count: number;
    readonly range206Latency: LatencySummary | null;
  };
  readonly search: {
    readonly queries: number;
    readonly queryLatency: LatencySummary | null;
    readonly catchUpMs: number | null;
  };
  readonly reconnectStorm: {
    readonly sockets: number;
    readonly missedMessages: number;
    readonly duplicateMessages: number;
    readonly resumeLatency: LatencySummary | null;
  };
  readonly soak: {
    readonly durationMs: number;
    readonly messagesSent: number;
    readonly searchesRun: number;
    readonly errors: number;
    readonly unexpected5xx: number;
  };
  readonly browserUnderLoad?: BrowserUnderLoadMetrics | null;
}

export interface StressReport {
  readonly targetUrl: string;
  readonly tag: string;
  readonly scale: "light" | "medium" | "heavy";
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly totalDurationMs: number;
  readonly host: { readonly name: string; readonly dashboardUrl?: string } | null;
  readonly summary: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
  };
  readonly httpStats: {
    readonly totalRequests: number;
    readonly statusCounts: Record<string, number>;
    readonly unexpected5xx: number;
    readonly retryAfter503: number;
    readonly latency: LatencySummary | null;
  };
  readonly checks: readonly CheckResult[];
  readonly load: LoadMetrics | null;
}

export function summarizeLatency(samples: readonly number[]): LatencySummary | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return roundMs(sorted[idx]!);
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: roundMs(sorted[0]!),
    meanMs: roundMs(sum / sorted.length),
    p50Ms: pick(50),
    p95Ms: pick(95),
    p99Ms: pick(99),
    maxMs: roundMs(sorted[sorted.length - 1]!),
  };
}

export function roundMs(ms: number): number {
  return Math.round(ms * 10) / 10;
}

export class CheckRunner {
  readonly #results: CheckResult[] = [];
  readonly #verbose: boolean;

  constructor(options?: { readonly verbose?: boolean }) {
    this.#verbose = options?.verbose ?? true;
  }

  get results(): readonly CheckResult[] {
    return this.#results;
  }

  async check(
    phase: string,
    group: string,
    name: string,
    fn: () => Promise<string | void>,
  ): Promise<boolean> {
    const started = performance.now();
    try {
      const detail = await fn();
      const durationMs = roundMs(performance.now() - started);
      this.#results.push({
        phase,
        group,
        name,
        status: "pass",
        durationMs,
        ...(detail ? { detail } : {}),
      });
      if (this.#verbose) {
        const suffix = detail ? ` — ${detail}` : "";
        console.log(`  [PASS] ${group} :: ${name} (${durationMs}ms)${suffix}`);
      }
      return true;
    } catch (err) {
      const durationMs = roundMs(performance.now() - started);
      let message = err instanceof Error ? err.message : String(err);
      if (err instanceof Error && err.cause && typeof err.cause === "object") {
        const cause = err.cause as { code?: unknown; message?: unknown };
        const parts = [
          typeof cause.code === "string" ? cause.code : null,
          typeof cause.message === "string" ? cause.message : null,
        ].filter(Boolean);
        if (parts.length > 0) {
          message = `${message} (${parts.join(": ")})`;
        }
      }
      this.#results.push({
        phase,
        group,
        name,
        status: "fail",
        durationMs,
        error: message,
      });
      if (this.#verbose) {
        console.error(`  [FAIL] ${group} :: ${name} (${durationMs}ms) — ${message}`);
      }
      return false;
    }
  }

  skip(phase: string, group: string, name: string, reason: string): void {
    this.#results.push({
      phase,
      group,
      name,
      status: "skip",
      durationMs: 0,
      detail: reason,
    });
    if (this.#verbose) {
      console.log(`  [SKIP] ${group} :: ${name} — ${reason}`);
    }
  }
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function fmtLatencyRow(label: string, summary: LatencySummary | null): string {
  if (!summary) return `| ${label} | 0 | — | — | — | — |`;
  return `| ${label} | ${summary.count} | ${summary.p50Ms}ms | ${summary.p95Ms}ms | ${summary.p99Ms}ms | ${summary.maxMs}ms |`;
}

export function renderMarkdownReport(report: StressReport): string {
  const lines: string[] = [];
  const verdict = report.summary.failed === 0 ? "PASS" : "FAIL";
  lines.push(`# Ember on Vercel — Stress Test Scorecard (${verdict})`);
  lines.push("");
  lines.push(`- **Target:** ${report.targetUrl}`);
  lines.push(`- **Host Metadata:** ${report.host ? report.host.name : "not reported"}`);
  lines.push(`- **Scale:** \`${report.scale}\` | **Tag:** \`${report.tag}\``);
  lines.push(`- **Started:** ${report.startedAt} | **Duration:** ${(report.totalDurationMs / 1000).toFixed(1)}s`);
  lines.push(
    `- **Checks:** **${report.summary.passed} passed**, **${report.summary.failed} failed**, ${report.summary.skipped} skipped (${report.summary.total} total)`,
  );
  lines.push(
    `- **HTTP Requests:** ${report.httpStats.totalRequests} total | Unexpected 5xx: **${report.httpStats.unexpected5xx}** | Failover 503s: ${report.httpStats.retryAfter503}`,
  );
  lines.push("");

  // Group summary table
  lines.push("## Feature Verification Matrix");
  lines.push("");
  lines.push("| Phase | Group | Passed | Failed | Skipped |");
  lines.push("| --- | --- | ---: | ---: | ---: |");
  const groupOrder: string[] = [];
  const groups = new Map<string, { phase: string; group: string; pass: number; fail: number; skip: number }>();
  for (const c of report.checks) {
    const key = `${c.phase}::${c.group}`;
    let entry = groups.get(key);
    if (!entry) {
      entry = { phase: c.phase, group: c.group, pass: 0, fail: 0, skip: 0 };
      groups.set(key, entry);
      groupOrder.push(key);
    }
    entry[c.status]++;
  }
  for (const key of groupOrder) {
    const g = groups.get(key)!;
    lines.push(`| ${g.phase} | ${g.group} | ${g.pass} | ${g.fail} | ${g.skip} |`);
  }
  lines.push("");

  const failures = report.checks.filter((c) => c.status === "fail");
  if (failures.length > 0) {
    lines.push("## Failures");
    lines.push("");
    for (const f of failures) {
      lines.push(`- **${f.phase} / ${f.group} :: ${f.name}** (${f.durationMs}ms): \`${f.error ?? "unknown error"}\``);
    }
    lines.push("");
  }

  if (report.load) {
    const l = report.load;
    lines.push("## Multi-User Concurrency & Load Metrics");
    lines.push("");
    lines.push(`- **Concurrent Users / Sockets:** ${l.users} users / ${l.concurrentSockets} sockets`);
    lines.push(
      `- **Fanout Burst:** ${l.fanout.messagesSent} msgs across ${l.fanout.rooms} room(s) → ${l.fanout.receivedDeliveries}/${l.fanout.expectedDeliveries} deliveries (${l.fanout.deliveriesPerSec}/s) | **Lost:** ${l.fanout.lost} | **Out-of-order:** ${l.fanout.outOfOrder}`,
    );
    lines.push(
      `- **Direct Blob Uploads:** ${l.uploads.count} files (${(l.uploads.totalBytes / (1024 * 1024)).toFixed(2)} MiB) | **Range 206 Downloads:** ${l.uploads.range206Count}`,
    );
    lines.push(
      `- **Turso FTS5 Search:** ${l.search.queries} concurrent queries | Catch-up: ${l.search.catchUpMs ?? "n/a"}ms`,
    );
    lines.push(
      `- **Reconnect Storm (\`?since=\`):** ${l.reconnectStorm.sockets} sockets | **Missed:** ${l.reconnectStorm.missedMessages} | **Duplicates:** ${l.reconnectStorm.duplicateMessages}`,
    );
    lines.push(
      `- **Mixed Workload Soak:** ${(l.soak.durationMs / 1000).toFixed(1)}s | ${l.soak.messagesSent} msgs + ${l.soak.searchesRun} searches | **Errors:** ${l.soak.errors} | **Unexpected 5xx:** ${l.soak.unexpected5xx}`,
    );
    if (l.browserUnderLoad) {
      const b = l.browserUnderLoad;
      lines.push(
        `- **Live Chromium Under Load:** live send→render ${b.liveSendReceiveMs}ms | browser direct Blob PUT ${b.browserDirectUploadMs}ms | rAF p95 gap ${b.p95FrameGapMs}ms (max ${b.maxFrameGapMs}ms, ${b.frameSamples} frames) | burst tail rendered: ${b.burstTailRendered} | console/page errors: ${b.consoleErrors}/${b.pageErrors}`,
      );
    }
    lines.push("");
    lines.push("| Metric | Samples | p50 | p95 | p99 | Max |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
    lines.push(fmtLatencyRow("HTTP API (all)", report.httpStats.latency));
    lines.push(fmtLatencyRow("WS Open Handshake", l.socketOpenLatency));
    lines.push(fmtLatencyRow("WS Message Ack", l.fanout.ackLatency));
    lines.push(fmtLatencyRow("WS Fanout Delivery", l.fanout.deliveryLatency));
    lines.push(fmtLatencyRow("WS Fanout Completion", l.fanout.completionLatency));
    lines.push(fmtLatencyRow("Direct Blob Upload + Complete", l.uploads.uploadLatency));
    lines.push(fmtLatencyRow("Blob Range 206 Download", l.uploads.range206Latency));
    lines.push(fmtLatencyRow("Turso FTS5 Search", l.search.queryLatency));
    lines.push(fmtLatencyRow("WS Reconnect Resume", l.reconnectStorm.resumeLatency));
    lines.push("");
  }

  lines.push("## HTTP Status Breakdown");
  lines.push("");
  const statuses = Object.entries(report.httpStats.statusCounts).sort(([a], [b]) => a.localeCompare(b));
  lines.push(statuses.map(([code, count]) => `\`${code}\`: ${count}`).join(" · ") || "none");
  lines.push("");

  return lines.join("\n");
}
