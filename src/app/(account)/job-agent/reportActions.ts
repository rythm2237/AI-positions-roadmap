"use server";

import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { sendDueDailyJobDigests } from "@/lib/job-agent/dailyDigestReporting";

export async function sendJobAgentTestReport() {
  const user = await requireUser("/job-agent");
  let status = "failed";
  if (user.email && user.email_confirmed_at) {
    try {
      const result = await sendDueDailyJobDigests(new Date(), { userId: user.id, email: user.email });
      status = result.sent ? "sent" : result.skippedAlreadySent ? "already-sent" : "failed";
    } catch (error) {
      console.error("Could not send Job Agent test report", error instanceof Error ? error.message : "unknown failure");
    }
  }
  redirect(`/job-agent?testReport=${status}`);
}
