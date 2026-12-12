// pi-codex-usage.ts refreshes its cache only in interactive sessions. For the
// headless importer, query the same quota windows using Pi's OAuth runtime.
const endpoint = "https://chatgpt.com/backend-api/wham/usage";
const limit = 85;

interface AuthRuntime {
  getAuth(provider: string, options: { signal: AbortSignal }): Promise<{
    source: string;
    auth: { apiKey?: string };
  } | undefined>;
}

function accountId(token: string): string {
  const parts = token.split(".");
  if (parts.length === 3 && parts[1]) {
    try {
      const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      const id = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
      if (typeof id === "string" && /^[\x21-\x7e]+$/.test(id)) return id;
    } catch {
      // Do not include the token or decoder diagnostics in CLI errors.
    }
  }
  throw new Error("Cannot identify the Codex account. Log in to openai-codex in Pi again.");
}

function pauseReason(payload: unknown): string | undefined {
  const windows = (payload as { rate_limit?: Record<string, unknown> } | null)?.rate_limit;
  let highest = -1;
  let reason: string | undefined;
  for (const key of ["primary_window", "secondary_window"]) {
    const window = windows?.[key];
    if (window == null) continue;
    const { used_percent: used, limit_window_seconds: seconds, reset_at: reset } = window as Record<string, unknown>;
    // Never discard an invalid window in favor of a healthy-looking one.
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 ||
        typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0 ||
        typeof reset !== "number" || !Number.isSafeInteger(reset) || reset < 0 || reset > 8.64e12) {
      throw new Error(`Invalid Codex usage data: ${key}`);
    }
    if (used > highest) {
      highest = used;
      if (used > limit) {
        const name = seconds === 604800 ? "weekly" : `${seconds / 3600}h`;
        reason = `Codex ${name} usage is ${used}% (above ${limit}%). Scheduled reset: ${new Date(reset * 1000).toISOString()}.`;
      }
    }
  }
  if (highest < 0) throw new Error("Codex returned no usage windows");
  return reason;
}

/** Return a reason to pause, or throw if the quota cannot be verified. */
export async function checkCodexUsage(runtime: AuthRuntime, request = fetch): Promise<string | undefined> {
  const signal = AbortSignal.timeout(15_000);
  const auth = await runtime.getAuth("openai-codex", { signal }).catch(() => {
    throw new Error("Cannot check Codex usage: Pi could not resolve OAuth credentials");
  });
  if (auth?.source !== "OAuth" || !auth.auth.apiKey) {
    throw new Error("Cannot check Codex usage: log in to openai-codex in Pi");
  }
  const token = auth.auth.apiKey;
  const response = await request(endpoint, {
    signal, redirect: "error", cache: "no-store",
    headers: {
      Authorization: `Bearer ${token}`,
      "ChatGPT-Account-Id": accountId(token),
      Accept: "application/json",
      Originator: "pi-codex-usage",
    },
  }).catch(() => {
    throw new Error(signal.aborted ? "Codex usage request timed out" : "Cannot reach Codex usage endpoint");
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Codex usage request failed (HTTP ${response.status})`);
  }
  const payload: unknown = await response.json().catch(() => {
    throw new Error("Cannot read Codex usage response");
  });
  return pauseReason(payload);
}
