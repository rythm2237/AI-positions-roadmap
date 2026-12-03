import { recommendationEligible, verifiedReviewCandidate } from "./recommendationPolicy";
import "server-only";

import type { JobAgent } from "@/types/jobAgent";
import { localScheduleParts } from "@/lib/job-agent/notificationSchedule";
import { digestListingUrl, renderDailyJobDigestEmail, renderDailyJobDigestText, type DailyDigestJob } from "@/lib/job-agent/dailyDigestEmail";

type ServiceAgent = JobAgent & { user_id: string };
type ServiceProfile = { id: string; email: string; name: string | null };
type SavedRow = { user_id: string; job_id: string; saved_at: string };
type DeliveryRow = { id: string; inbox_item_id: string | null };
type InboxRef = { id: string; job_id: string | null };
type ReportRow = { id: string; status: string; sent_at?: string | null };

const jobSelect = "id,user_id,fit_score,status,recommendation,eligibility_status,decision_status,company,role,location,country,salary_min,salary_max,salary_currency,job_url,source_url,application_url,source,discovered_at,verified_at,verification_status,eligibility_version,decision_classification,freshness_status,seniority,fit_explanation,strengths,gaps,snoozed_until";

function dbConfig() {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_KEY;
  return url && key ? { url: url.replace(/\/$/, ""), key } : null;
}

function databaseHeaders(key: string) {
  return {
    apikey: key,
    ...(key.startsWith("sb_secret_") ? {} : { Authorization: `Bearer ${key}` }),
    "Content-Type": "application/json",
    Prefer: "return=representation",
  };
}

async function serviceFetch<T>(path: string, init: RequestInit = {}) {
  const db = dbConfig();
  if (!db) throw new Error("JOB_AGENT_DATABASE_NOT_CONFIGURED");
  const response = await fetch(`${db.url}/rest/v1/${path}`, {
    ...init,
    headers: {
      ...databaseHeaders(db.key),
      ...init.headers,
    },
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`JOB_AGENT_DATABASE_${response.status}`);
  if (response.status === 204) return [] as T;
  return response.json() as Promise<T>;
}

async function sendEmail(input: { to: string; subject: string; html: string; text: string; idempotencyKey?: string }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.JOB_AGENT_FROM_EMAIL ?? "AI Role Path Job Agent <jobs@rythm-os.com>";
  const replyTo = process.env.JOB_AGENT_REPLY_TO ?? process.env.NEXT_PUBLIC_SUPPORT_EMAIL ?? "career-support@rythm-os.com";
  if (!apiKey) throw new Error("RESEND_NOT_CONFIGURED");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...(input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : {}) },
    body: JSON.stringify({
      from,
      to: [input.to],
      reply_to: replyTo,
      subject: input.subject.replace(/[\r\n]+/g, " ").slice(0, 180),
      html: input.html,
      text: input.text,
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`RESEND_${response.status}${body ? `:${body.slice(0, 90)}` : ""}`);
  }
  const payload = await response.json().catch(() => ({})) as { id?: string };
  return payload.id ?? null;
}

async function fetchSavedJobs(userId: string) {
  const saved = await serviceFetch<SavedRow[]>(`job_saved_jobs?user_id=eq.${userId}&select=user_id,job_id,saved_at&order=saved_at.desc`);
  const ids = [...new Set(saved.map((row) => row.job_id))];
  if (!ids.length) return [];
  const jobs = await serviceFetch<DailyDigestJob[]>(`job_opportunities?id=in.(${ids.join(",")})&select=${jobSelect}`);
  const byId = new Map(jobs.map((job) => [job.id, job]));
  return saved.flatMap((row) => {
    const job = byId.get(row.job_id);
    if (!job || job.status === "skipped" || job.recommendation === "skip" || job.decision_status === "rejected") return [];
    return [job];
  });
}

export async function batchPendingJobEmailDeliveries() {
  const deliveries = await serviceFetch<DeliveryRow[]>("job_notification_deliveries?channel=eq.email&status=eq.pending&select=id,inbox_item_id&limit=1000");
  const inboxIds = [...new Set(deliveries.map((row) => row.inbox_item_id).filter((id): id is string => Boolean(id)))];
  const inboxRows = inboxIds.length
    ? await serviceFetch<InboxRef[]>(`job_agent_inbox?id=in.(${inboxIds.join(",")})&select=id,job_id`)
    : [];
  const jobInboxIds = new Set(inboxRows.filter((row) => Boolean(row.job_id)).map((row) => row.id));

  let batched = 0;
  for (const row of deliveries) {
    if (!row.inbox_item_id || !jobInboxIds.has(row.inbox_item_id)) continue;
    await serviceFetch(`job_notification_deliveries?id=eq.${row.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "skipped", error_code: "BATCHED_IN_DAILY_DIGEST" }),
    });
    batched++;
  }
  return { pending: deliveries.length, batched };
}

export async function sendDueDailyJobDigests(now = new Date(), test?: { userId: string; email: string }) {
  const channel = test ? "email_test" : "email";
  const userFilter = test ? `&user_id=eq.${encodeURIComponent(test.userId)}` : "";
  const agents = await serviceFetch<ServiceAgent[]>(`job_agents?status=eq.active&select=*${userFilter}`);
  const dueAgents = agents.flatMap((agent) => {
    if (!test && (agent.report_frequency !== "daily" || !agent.notification_channels.includes("email"))) return [];
    try {
      const periodKey = localScheduleParts(now, agent.timezone || "UTC").date;
      return [{ agent, schedule: { type: "daily" as const, periodKey } }];
    } catch {
      return [];
    }
  });
  if (!dueAgents.length) return { checked: agents.length, due: 0, sent: 0, failed: 0, skippedAlreadySent: 0 };

  const userIds = dueAgents.map(({ agent }) => agent.user_id);
  const profiles = await serviceFetch<ServiceProfile[]>(`profiles?id=in.(${userIds.join(",")})&select=id,email,name`);
  const profileMap = new Map(profiles.map((profile) => [profile.id, profile]));
  let sent = 0;
  let failed = 0;
  let skippedAlreadySent = 0;

  for (const { agent, schedule } of dueAgents) {
    const existing = await serviceFetch<ReportRow[]>(`job_agent_reports?agent_id=eq.${agent.id}&report_type=eq.daily&period_key=eq.${encodeURIComponent(schedule.periodKey)}&delivery_channel=eq.${channel}&select=id,status,sent_at&limit=1`);
    if (existing[0]?.status === "sent") {
      skippedAlreadySent++;
      continue;
    }
    const profile = profileMap.get(agent.user_id);
    const recipient = test?.email ?? profile?.email;
    if (!recipient) continue;

    const previous = await serviceFetch<ReportRow[]>(`job_agent_reports?agent_id=eq.${agent.id}&report_type=eq.daily&delivery_channel=eq.email&status=eq.sent&sent_at=not.is.null&select=id,status,sent_at&order=sent_at.desc&limit=1`);
    const since = previous[0]?.sent_at ?? new Date(now.getTime() - 26 * 60 * 60 * 1000).toISOString();
    const recent = await serviceFetch<DailyDigestJob[]>(`job_opportunities?user_id=eq.${agent.user_id}&agent_id=eq.${agent.id}&discovered_at=gt.${encodeURIComponent(since)}&discovered_at=lte.${encodeURIComponent(now.toISOString())}&select=${jobSelect}&order=discovered_at.desc&limit=1000`);
    const runs = await serviceFetch<Array<{
      provider_records: number | null;
      deduplicated_count: number | null;
      unverified_count: number | null;
      blocked_count: number | null;
      provider_summary: {attemptsByStatus?: Record<string,number>; searchFunnel?: { verifiedActive?: number; verificationPending?: number; verificationErrorCounts?: Record<string,number>; genericListingsExcluded?: number; verifiedEligibilityCounts?: { blocked: number; eligible: number; unverified: number }; eligibleBelowThreshold?: number; queueActive?: boolean; deferredByProcessingLimit?: number }} | null;
    }>>(`job_search_runs?agent_id=eq.${agent.id}&completed_at=gt.${encodeURIComponent(since)}&completed_at=lte.${encodeURIComponent(now.toISOString())}&status=in.(completed,partial)&select=provider_records,deduplicated_count,unverified_count,blocked_count,provider_summary&order=completed_at.desc,id.asc&limit=1000`);
    const latestRun = runs[0];
    const funnel = latestRun?.provider_summary?.searchFunnel;
    const searchStats = latestRun ? {
      runCount: runs.length,
      received: runs.reduce((total, run) => total + (run.provider_records ?? 0), 0),
      reviewed: runs.reduce((total, run) => total + (run.deduplicated_count ?? 0), 0),
      pending: latestRun.unverified_count ?? 0,
      blocked: latestRun.blocked_count ?? 0,
      providerErrors: runs.reduce((total, run) => total + ["provider_error", "rate_limit", "auth_failure", "invalid_query"]
        .reduce((subtotal, status) => subtotal + (run.provider_summary?.attemptsByStatus?.[status] ?? 0), 0), 0),
      deferred: funnel?.queueActive ? funnel.deferredByProcessingLimit : undefined,
      verifiedActive: funnel?.verifiedActive,
      verificationPending: funnel?.verificationPending,
      verificationErrors: funnel?.verificationErrorCounts == null ? undefined : Object.values(funnel.verificationErrorCounts).reduce((total, count) => total + count, 0),
      genericListingsExcluded: funnel?.genericListingsExcluded,
      verifiedEligibility: funnel?.verifiedEligibilityCounts,
      eligibleBelowThreshold: funnel?.eligibleBelowThreshold,
    } : null;
    const reviewWindowStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const [reviewPool, reviewHistory, directPendingPool] = await Promise.all([
      serviceFetch<DailyDigestJob[]>(`job_opportunities?user_id=eq.${agent.user_id}&agent_id=eq.${agent.id}&verification_status=eq.verified&verified_at=gte.${encodeURIComponent(reviewWindowStart)}&verified_at=lte.${encodeURIComponent(now.toISOString())}&eligibility_status=in.(eligible,unverified)&fit_score=gte.45&select=${jobSelect}&order=verified_at.desc,id.asc&limit=1000`),
      serviceFetch<Array<{ summary: { recommendedJobIds?: string[]; reviewJobIds?: string[]; pendingJobIds?: string[] } | null }>>(`job_agent_reports?agent_id=eq.${agent.id}&report_type=eq.daily&delivery_channel=eq.email&status=eq.sent&sent_at=gte.${encodeURIComponent(reviewWindowStart)}&select=summary&order=sent_at.desc&limit=10`),
      serviceFetch<DailyDigestJob[]>(`job_opportunities?user_id=eq.${agent.user_id}&agent_id=eq.${agent.id}&updated_at=gt.${encodeURIComponent(since)}&updated_at=lte.${encodeURIComponent(now.toISOString())}&source=like.Direct:*&verification_status=in.(unverified,partially_verified)&fit_score=gte.45&select=${jobSelect}&order=fit_score.desc,id.asc&limit=30`),
    ]);
    const previouslyRecommendedIds = new Set(reviewHistory.flatMap((report) => report.summary?.recommendedJobIds ?? []));
    const jobs = [...new Map([...recent, ...reviewPool].map((job) => [job.id, job])).values()]
      .filter((job) => (job.verified_at ?? job.discovered_at) > since)
      .filter((job) => !previouslyRecommendedIds.has(job.id) && recommendationEligible(job, agent, now))
      .sort((a, b) => (b.fit_score ?? -1) - (a.fit_score ?? -1) || Date.parse(b.verified_at ?? b.discovered_at) - Date.parse(a.verified_at ?? a.discovered_at));
    const recommendedIds = new Set(jobs.map((job) => job.id));
    const previouslyReviewedIds = new Set(reviewHistory.flatMap((report) => report.summary?.reviewJobIds ?? []));
    const reviewJobs = reviewPool
      .filter((job) => verifiedReviewCandidate(job, agent, now))
      .filter((job) => !previouslyRecommendedIds.has(job.id) && !recommendedIds.has(job.id))
      .filter((job) => test || !previouslyReviewedIds.has(job.id))
      .sort((a, b) => (b.fit_score ?? -1) - (a.fit_score ?? -1) || Date.parse(b.discovered_at) - Date.parse(a.discovered_at))
      .filter((job, index, rows) => rows.findIndex((other) =>
        other.company.trim().toLowerCase() === job.company.trim().toLowerCase() &&
        other.role.trim().toLowerCase() === job.role.trim().toLowerCase()
      ) === index)
      .slice(0, 3);

    const previouslyPendingIds = new Set(reviewHistory.flatMap((report) => report.summary?.pendingJobIds ?? []));
    const pendingJobs = [...new Map([...recent, ...directPendingPool].map(job => [job.id, job])).values()].filter((job) =>
      ["unverified", "partially_verified"].includes(job.verification_status ?? "")
      && job.eligibility_status !== "blocked"
      && !["expired", "stale"].includes(job.freshness_status ?? "")
      && !["expired", "skipped"].includes(job.status)
      && job.recommendation !== "skip"
      && !["rejected", "approved", "snoozed"].includes(job.decision_status)
      && ((job.fit_score ?? 0) >= Math.max(60, agent.minimum_match_score ?? 68)
        || (job.source?.startsWith("Direct:") && (job.fit_score ?? 0) >= 45 && digestListingUrl(job)))
      && !previouslyPendingIds.has(job.id),
    ).sort((a, b) => (b.fit_score ?? 0) - (a.fit_score ?? 0)).slice(0, 3);
    const savedJobs = await fetchSavedJobs(agent.user_id);
    const summary = {
      found: recent.length,
      recommended: jobs.length,
      recommendedJobIds: [...recommendedIds],
      verified: searchStats?.verifiedActive ?? null,
      verifiedInDigest: jobs.length + reviewJobs.length,
      verifiedForReview: reviewJobs.length,
      reviewJobIds: reviewJobs.map((job) => job.id),
      pendingJobIds: pendingJobs.map((job) => job.id),
      unverified: searchStats?.pending ?? recent.filter((job) => job.eligibility_status === "unverified").length,
      searchStats,
      strongMatches: jobs.filter((job) => (job.fit_score ?? 0) >= agent.strong_match_threshold).length,
      saved: savedJobs.length,
      windowStartedAt: since,
      windowEndedAt: now.toISOString(),
    };
    const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.airolepath.com").replace(/\/$/, "");
    const emailInput = {
      userId: agent.user_id,
      name: profile?.name,
      jobs,
      reviewJobs,
      pendingJobs,
      savedJobs,
      site,
      periodLabel: schedule.periodKey,
      searchStats,
      test: Boolean(test),
    };

    let ledgerId = existing[0]?.id;
    if (!ledgerId) {
      const created = await serviceFetch<Array<{ id: string }>>("job_agent_reports", {
        method: "POST",
        body: JSON.stringify({
          user_id: agent.user_id,
          agent_id: agent.id,
          report_type: "daily",
          period_key: schedule.periodKey,
          delivery_channel: channel,
          status: "pending",
          summary,
        }),
      });
      ledgerId = created[0]?.id;
    }

    try {
      const providerId = await sendEmail({
        to: recipient,
        subject: `${test ? "[TEST] " : ""}${jobs.length
          ? `${jobs.length} suitable opportunities — AI Role Path`
          : reviewJobs.length ? `${reviewJobs.length} verified opportunities to review — AI Role Path`
          : pendingJobs.length ? `${pendingJobs.length} opportunities awaiting verification — AI Role Path`
          : "No suitable new opportunities today — AI Role Path"}`,
        html: renderDailyJobDigestEmail(emailInput),
        text: renderDailyJobDigestText(emailInput),
        idempotencyKey: test ? `job-digest-test/${agent.id}/${schedule.periodKey}` : undefined,
      });
      if (ledgerId) {
        await serviceFetch(`job_agent_reports?id=eq.${ledgerId}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "sent", sent_at: now.toISOString(), summary: { ...summary, providerMessageId: providerId }, error_code: null }),
        });
      }
      sent++;
    } catch (error) {
      if (ledgerId) {
        await serviceFetch(`job_agent_reports?id=eq.${ledgerId}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "failed", summary, error_code: error instanceof Error ? error.message.slice(0, 180) : "SEND_FAILED" }),
        }).catch(() => null);
      }
      failed++;
    }
  }

  return { checked: agents.length, due: dueAgents.length, sent, failed, skippedAlreadySent };
}
