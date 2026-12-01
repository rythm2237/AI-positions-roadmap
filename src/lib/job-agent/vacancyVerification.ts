import "server-only";
import { isGenericVacancyPage } from "./vacancyIdentity";

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { CanonicalJobCandidate } from "./contracts";
import type { JobVerificationStatus } from "../../types/jobAgent";
import { safeExternalUrl } from "./normalization";
import { extractSourcePageIdentity, sourceCompanyMatchesHost } from "./sourcePageIdentity";
import { smartRecruitersEmployers, smartRecruitersPostingApi } from "./providers/smartRecruiters";
import { countryMetadataConflicts } from "./countryIdentity";

export type VacancyVerification = {
  status: JobVerificationStatus;
  job: CanonicalJobCandidate;
  provenance: Record<string, unknown>;
  errorCode?: string;
};

type JsonLdRecord = Record<string, unknown>;

function privateAddress(address: string): boolean {
  const normalized = address.toLowerCase().split("%")[0];
  if (isIP(normalized) === 4) {
    const [a, b] = normalized.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (isIP(normalized) === 6) {
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
    return Boolean(mapped && privateAddress(mapped)) || normalized === "::" || normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") || /^fe[89ab]/.test(normalized) || normalized.startsWith("ff");
  }
  return true;
}

async function assertPublicResolution(hostname: string) {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) throw new Error("VERIFICATION_HOST_PRIVATE");
  const records = await lookup(hostname, { all: true, verbatim: true });
  if (!records.length || records.some((record) => privateAddress(record.address))) throw new Error("VERIFICATION_HOST_RESOLVES_PRIVATE");
}

function decodeHtml(value: string) {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function textFromHtml(html: string) {
  return decodeHtml(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|li|div|section|article|h[1-6]|details|summary)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[\t\r ]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

async function fetchPublic(urlValue: string, redirects = 0): Promise<{ response: Response; finalUrl: string }> {
  const safe = safeExternalUrl(urlValue);
  if (!safe) throw new Error("UNSAFE_VERIFICATION_URL");
  const url = new URL(safe);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("UNSAFE_VERIFICATION_PROTOCOL");
  await assertPublicResolution(url.hostname);
  const response = await fetch(url, {
    cache: "no-store",
    redirect: "manual",
    headers: { Accept: "text/html,application/ld+json,application/json", "User-Agent": "AI-Role-Path-Job-Verification/1.2" },
    signal: AbortSignal.timeout(8_000),
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    if (redirects >= 3) throw new Error("TOO_MANY_VERIFICATION_REDIRECTS");
    const location = response.headers.get("location");
    if (!location) throw new Error("INVALID_VERIFICATION_REDIRECT");
    return fetchPublic(new URL(location, url).toString(), redirects + 1);
  }
  return { response, finalUrl: url.toString() };
}

function objectRecord(value: unknown): JsonLdRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonLdRecord : null;
}

function findJobPosting(value: unknown): JsonLdRecord | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findJobPosting(item);
      if (found) return found;
    }
    return null;
  }
  const record = objectRecord(value);
  if (!record) return null;
  const type = record["@type"];
  if (type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"))) return record;
  if (record["@graph"]) return findJobPosting(record["@graph"]);
  return null;
}

function extractJobPosting(html: string): JsonLdRecord | null {
  const scripts = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const script of scripts) {
    try {
      const parsed = JSON.parse(decodeHtml(script[1]).trim());
      const found = findJobPosting(parsed);
      if (found) return found;
    } catch {
      // Malformed unrelated JSON-LD must not fail the whole verification.
    }
  }
  return null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? textFromHtml(value).trim() : null;
}

function organizationName(value: unknown): string | null {
  const record = objectRecord(value);
  return stringValue(record?.name);
}

function locationFromPosting(value: unknown): { location: string | null; country: string | null } {
  const entries = Array.isArray(value) ? value : value ? [value] : [];
  for (const entry of entries) {
    const record = objectRecord(entry);
    const address = objectRecord(record?.address);
    if (!address) continue;
    const locality = stringValue(address.addressLocality);
    const region = stringValue(address.addressRegion);
    const countryRecord = objectRecord(address.addressCountry);
    const country = stringValue(address.addressCountry) ?? stringValue(countryRecord?.name);
    const location = [locality, region].filter(Boolean).join(", ") || country;
    if (location || country) return { location, country };
  }
  return { location: null, country: null };
}

function employmentTypes(value: unknown): string[] {
  const values = (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string");
  const result = new Set<string>();
  for (const item of values) {
    const normalized = item.toLowerCase().replace(/[\s-]+/g, "_");
    if (normalized.includes("full_time")) result.add("full_time");
    else if (normalized.includes("part_time")) result.add("part_time");
    else if (normalized.includes("contract")) result.add("contract");
    else if (normalized.includes("temporary")) result.add("contract");
    else if (normalized.includes("intern")) result.add("internship");
    else if (normalized.includes("freelance")) result.add("freelance");
    else if (normalized.includes("permanent")) result.add("permanent");
  }
  return [...result];
}

function comparable(value: string | null | undefined) {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function meaningfulConflict(existing: string | null, verified: string | null) {
  if (!existing || !verified) return false;
  const a = comparable(existing);
  const b = comparable(verified);
  return Boolean(a && b && !a.includes(b) && !b.includes(a));
}

function looksLikeListingPage(job: CanonicalJobCandidate, finalUrl: string, pageText: string) {
  const title = job.title.toLowerCase();
  const sample = pageText.slice(0, 5000).toLowerCase();
  let pathname = "";
  let host = "";
  try {
    const parsed = new URL(finalUrl);
    pathname = decodeURIComponent(parsed.pathname).toLowerCase();
    host = parsed.hostname.toLowerCase();
  } catch {
    // finalUrl was already validated; this is defensive only.
  }

  const listingTitle = /\b(offres? d['’]emploi|emplois? pour|job listings?|job openings?|jobs? (?:in|near|for)|vacancies|browse jobs?|find jobs?)\b/i.test(title);
  const listingBody = /\b(offres? mises? à jour quotidiennement|parcourir les offres|emplois? pour .{0,100} dans|\d+[+,]?\s+offres? d['’]emploi|\d+[+,]?\s+(?:open )?jobs?|create a job alert|créer une alerte)\b/i.test(sample);
  const aggregatorSearchPath = /(?:trabajo|bebee)\./i.test(host) && (/\/emploi-[^/]+\/[^/]+\/?$/.test(pathname) || /\/jobs?[-/]?(?:search|in|for)?\b/.test(pathname));
  return listingTitle || listingBody || aggregatorSearchPath;
}

function providerFallback(job: CanonicalJobCandidate, httpStatus: number, finalUrl: string): VacancyVerification | null {
  if (![403, 429].includes(httpStatus) || job.description.trim().length < 120) return null;
  return {
    status: "unverified",
    job,
    provenance: {
      method: "provider_payload_fallback",
      source: job.source,
      sourceUrl: finalUrl,
      httpStatus,
      verifiedAt: new Date().toISOString(),
      reason: "Public source page could not be fetched reliably; provider vacancy payload was retained without claiming canonical verification.",
      fields: ["provider_description"],
    },
    errorCode: httpStatus === 429 ? "SOURCE_RATE_LIMITED" : "SOURCE_ACCESS_BLOCKED",
  };
}

export async function verifyVacancy(job: CanonicalJobCandidate): Promise<VacancyVerification> {
  if ((job.source.startsWith("Greenhouse:") || job.source.startsWith("Lever:")) && job.descriptionComplete) {
    return { status: "verified", job, provenance: { method: "official_provider_api", source: job.source, sourceUrl: job.sourceUrl, verifiedAt: new Date().toISOString() } };
  }
  const smartRecruitersEmployer = smartRecruitersEmployers.find((employer) => job.source === `Direct:${employer.company}` &&
    /^\d+$/.test(job.externalId) && job.sourceUrl === `https://jobs.smartrecruiters.com/${employer.tenant}/${job.externalId}`);
  if (smartRecruitersEmployer) {
    const endpoint = `${smartRecruitersPostingApi(smartRecruitersEmployer.tenant)}/${job.externalId}`;
    const provenance = { method: "official_provider_api", sourceUrl: endpoint };
    try {
      const response = await fetch(endpoint, { redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (response.status === 404 || response.status === 410) {
        return { status: "verified", job: { ...job, expiresAt: new Date().toISOString() }, provenance: { ...provenance, httpStatus: response.status } };
      }
      if (!response.ok) return { status: "unverified", job, provenance, errorCode: `HTTP_${response.status}` };
      const detail = await response.json() as { id?: string; active?: boolean; visibility?: string; postingUrl?: string;
        name?: string; jobAd?: { sections?: Record<string, { text?: string }> } };
      if (detail.id !== job.externalId || detail.visibility !== "PUBLIC" || typeof detail.active !== "boolean") {
        return { status: "unverified", job, provenance, errorCode: "SMARTRECRUITERS_DETAIL_UNCONFIRMED" };
      }
      if (!detail.active) return { status: "verified", job: { ...job, expiresAt: new Date().toISOString() }, provenance };
      const sections = detail.jobAd?.sections;
      const description = [sections?.jobDescription?.text, sections?.qualifications?.text, sections?.additionalInformation?.text]
        .flatMap((section) => typeof section === "string" ? [textFromHtml(section)] : []).join("\n");
      // Keep the stable posting ID URL as the persistence key.
      const officialPostingUrl = safeExternalUrl(detail.postingUrl);
      return { status: "verified", job: { ...job, title: detail.name?.trim() || job.title, description,
        descriptionComplete: Boolean(sections?.jobDescription?.text) },
        provenance: { ...provenance, officialPostingUrl, verifiedAt: new Date().toISOString() } };
    } catch {
      return { status: "unverified", job, provenance, errorCode: "SMARTRECRUITERS_DETAIL_UNAVAILABLE" };
    }
  }
  const safe = safeExternalUrl(job.sourceUrl || job.applicationUrl);
  if (!safe) {
    return { status: "unverified", job, provenance: { method: "not_attempted", reason: "No safe source URL is available.", sourceUrl: job.sourceUrl }, errorCode: "UNSAFE_VERIFICATION_URL" };
  }
  try {
    const { response, finalUrl } = await fetchPublic(safe);
    if (response.status === 404 || response.status === 410) {
      return { status: "verified", job: { ...job, expiresAt: new Date().toISOString() }, provenance: { method: "source_page", httpStatus: response.status, sourceUrl: finalUrl, verifiedAt: new Date().toISOString(), fields: ["application_status"] } };
    }
    if (!response.ok) {
      const fallback = providerFallback(job, response.status, finalUrl);
      if (fallback) return fallback;
      const pending = [401, 403, 408, 429].includes(response.status) || response.status >= 500;
      return { status: pending ? "unverified" : "failed", job, provenance: { method: "source_page", httpStatus: response.status, sourceUrl: finalUrl }, errorCode: `HTTP_${response.status}` };
    }
    const size = Number(response.headers.get("content-length") ?? "0");
    if (size > 2_000_000) return { status: "failed", job, provenance: { method: "source_page", sourceUrl: finalUrl }, errorCode: "VERIFICATION_RESPONSE_TOO_LARGE" };
    const contentType = response.headers.get("content-type") ?? "";
    const body = (await response.text()).slice(0, 1_500_000);
    const pageText = contentType.includes("html") ? textFromHtml(body) : body;
    const posting = contentType.includes("html") ? extractJobPosting(body) : (() => { try { return findJobPosting(JSON.parse(body)); } catch { return null; } })();
    const looksClosed = /\b(job (?:is )?no longer available|position (?:has been )?filled|applications? closed|posting (?:has )?expired)\b/i.test(pageText);

    if (isGenericVacancyPage(finalUrl, job.title)) {
      return {status:"failed",job,provenance:{method:"source_page",sourceUrl:finalUrl},errorCode:"NOT_CANONICAL_VACANCY"};
    }
    if (posting) {
      const title = stringValue(posting.title) ?? job.title;
      const organization = organizationName(posting.hiringOrganization);
      const isOfficialIkea = job.source === "Direct:IKEA" && new URL(finalUrl).hostname === "jobs.ikea.com";
      const company = isOfficialIkea && /^(?:ingka|inter) external$/i.test(organization ?? "") ? job.company : organization ?? job.company;
      const verifiedLocation = locationFromPosting(posting.jobLocation);
      const postingDescription = stringValue(posting.description);
      const description = postingDescription ? textFromHtml(postingDescription) : (pageText.length >= 300 ? pageText.slice(0, 120_000) : job.description);
      const postingUrl = stringValue(posting.url);
      const applicationUrl = safeExternalUrl(postingUrl ?? finalUrl) ?? job.applicationUrl;
      const verifiedEmploymentTypes = employmentTypes(posting.employmentType);
      const postedAt = stringValue(posting.datePosted) ?? job.postedAt;
      const expiresAt = looksClosed ? new Date().toISOString() : stringValue(posting.validThrough) ?? job.expiresAt;
      const companyConflict = meaningfulConflict(job.company, company) && !/not specified|employer not verified/i.test(job.company);
      const titleConflict = meaningfulConflict(job.title, title);
      const countryConflict = countryMetadataConflicts(job.country, verifiedLocation.country);
      if (companyConflict || titleConflict || countryConflict) {
        return {
          status: "failed",
          job: { ...job, expiresAt: looksClosed ? new Date().toISOString() : job.expiresAt },
          provenance: { method: "json_ld_jobposting", sourceUrl: finalUrl, verifiedAt: new Date().toISOString(), conflict: { company: companyConflict, title: titleConflict, country: countryConflict }, verified: { title, company, location: verifiedLocation.location, country: verifiedLocation.country } },
          errorCode: "CANONICAL_METADATA_CONFLICT",
        };
      }
      const verifiedJob: CanonicalJobCandidate = {
        ...job,
        title,
        company,
        location: verifiedLocation.location ?? job.location,
        country: verifiedLocation.country ?? job.country,
        sourceUrl: finalUrl,
        applicationUrl,
        description,
        descriptionComplete: description.length >= 300,
        employmentTypes: verifiedEmploymentTypes.length ? verifiedEmploymentTypes : job.employmentTypes,
        postedAt,
        expiresAt,
      };
      return {
        status: isOfficialIkea || verifiedJob.descriptionComplete ? "verified" : "partially_verified",
        job: verifiedJob,
        provenance: { method: "json_ld_jobposting", httpStatus: response.status, contentType, sourceUrl: finalUrl, verifiedAt: new Date().toISOString(), fields: ["title", "company", "location", "country", "description", "employment_type", "posted_at", "expires_at", "application_url"] },
      };
    }

    if (looksLikeListingPage(job, finalUrl, pageText)) {
      return { status: "failed", job, provenance: { method: "source_page", httpStatus: response.status, sourceUrl: finalUrl, verifiedAt: new Date().toISOString(), reason: "Page represents a vacancy search/listing rather than one canonical vacancy." }, errorCode: "NOT_CANONICAL_VACANCY" };
    }

    const guidanceOrListing = /\b(how to become|career opportunities|\d+[+,]?\s+(?:open )?jobs?|job listings?|browse jobs?|find jobs?)\b/i.test(`${job.title} ${pageText.slice(0, 1200)}`);
    if (guidanceOrListing) {
      return { status: "failed", job, provenance: { method: "source_page", httpStatus: response.status, sourceUrl: finalUrl, verifiedAt: new Date().toISOString(), reason: "Page does not represent one canonical vacancy." }, errorCode: "NOT_CANONICAL_VACANCY" };
    }

    const employerUrl = new URL(finalUrl);
    if (job.source === "Direct:Interroll" && employerUrl.hostname === "www.interroll.com"
      && /^\/(?:careers\/jobs|de\/karriere\/stellenangebote)\/job-detail\/[^/]+\/?$/.test(employerUrl.pathname)) {
      const header = body.match(/<div\b[^>]*class="news-detail-header"[^>]*>([\s\S]*?)<div\b[^>]*class="news-detail-content"/i)?.[1];
      const details = body.match(/<div\b[^>]*class="news-detail-content"[^>]*>([\s\S]*?)<div\b[^>]*class="tx-jobs__footer"/i)?.[1];
      const title = header?.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
      const location = header?.match(/<h6\b[^>]*>([\s\S]*?)<\/h6>/i)?.[1];
      const description = details ? textFromHtml(details) : "";
      const applicationLink = /<a\s+href="https:\/\/short\.sg\/a\/\d+"[^>]*>[^<]*(?:bewerben|apply)[^<]*<\/a>/i.test(details ?? "");
      if (title && description.length >= 300 && applicationLink) {
        const verifiedTitle = textFromHtml(title);
        const verifiedLocation = location ? textFromHtml(location) : null;
        const country = verifiedLocation?.split(",").at(-1)?.trim();
        if (meaningfulConflict(job.title, verifiedTitle) || (country && countryMetadataConflicts(job.country, country))) {
          return { status: "failed", job, provenance: { method: "interroll_vacancy_detail", sourceUrl: finalUrl }, errorCode: "CANONICAL_METADATA_CONFLICT" };
        }
        return {
          status: "verified",
          job: { ...job, title: verifiedTitle, location: verifiedLocation ?? job.location, sourceUrl: finalUrl,
            description, descriptionComplete: true, expiresAt: looksClosed ? new Date().toISOString() : job.expiresAt },
          provenance: { method: "interroll_vacancy_detail", sourceUrl: finalUrl, verifiedAt: new Date().toISOString(),
            fields: ["title", "company", "location", "description", "application_status"] },
        };
      }
    }

    const identity = contentType.includes("html") ? extractSourcePageIdentity(body, finalUrl) : { title: null, company: null, location: null };
    const title = identity.title ?? job.title;
    const company = identity.company ?? job.company;
    const providerCompanyPlaceholder = /not specified|employer not verified/i.test(job.company) || sourceCompanyMatchesHost(job.company, finalUrl);
    const companyConflict = meaningfulConflict(job.company, company) && !providerCompanyPlaceholder;
    const titleConflict = meaningfulConflict(job.title, title);
    if (companyConflict || titleConflict) {
      return {
        status: "failed",
        job: { ...job, expiresAt: looksClosed ? new Date().toISOString() : job.expiresAt },
        provenance: { method: "source_page_identity", sourceUrl: finalUrl, verifiedAt: new Date().toISOString(), conflict: { company: companyConflict, title: titleConflict }, verified: identity },
        errorCode: "CANONICAL_METADATA_CONFLICT",
      };
    }
    const description = pageText.length >= 300 ? pageText.slice(0, 120_000) : job.description;
    const verifiedJob = { ...job, title, company, location: identity.location ?? job.location, sourceUrl: finalUrl, description, descriptionComplete: description.length >= 300, expiresAt: looksClosed ? new Date().toISOString() : job.expiresAt };
    const verifiedFields = [
      ...(identity.title ? ["title"] : []),
      ...(identity.company ? ["company"] : []),
      ...(identity.location ? ["location"] : []),
      ...(verifiedJob.descriptionComplete ? ["description"] : []),
      "application_status",
    ];
    return { status: verifiedJob.descriptionComplete ? "partially_verified" : "unverified", job: verifiedJob, provenance: { method: identity.title || identity.company ? "source_page_identity" : "source_page_text", httpStatus: response.status, contentType, sourceUrl: finalUrl, verifiedAt: new Date().toISOString(), fields: verifiedFields } };
  } catch (error) {
    const temporary = error instanceof Error && (
      ["TimeoutError", "AbortError", "TypeError"].includes(error.name)
      || ["EAI_AGAIN", "ECONNRESET", "ETIMEDOUT"].includes(String((error as NodeJS.ErrnoException).code))
    );
    const code = temporary ? "VERIFICATION_TEMPORARY_FAILURE" : error instanceof Error ? error.message.slice(0, 120) : "VERIFICATION_FAILED";
    return { status: temporary ? "unverified" : "failed", job, provenance: { method: "source_page", sourceUrl: safe, failedAt: new Date().toISOString() }, errorCode: code };
  }
}
