import assert from "node:assert/strict";
import test from "node:test";
import { checkCodexUsage } from "../dist/codex-usage.js";

const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } };
const token = `test.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`;
const runtime = {
  async getAuth(provider, { signal }) {
    assert.equal(provider, "openai-codex");
    assert.ok(signal instanceof AbortSignal);
    return { source: "OAuth", auth: { apiKey: token } };
  },
};
const quota = (used_percent, limit_window_seconds = 18000) => ({
  used_percent, limit_window_seconds, reset_at: 2000000000,
});
const response = rate_limit => async () => Response.json({ rate_limit });

test("refreshes quota on every check and compares unrounded percentages strictly above 85", async () => {
  let calls = 0;
  const request = async (url, options) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.headers["ChatGPT-Account-Id"], "test-account");
    return Response.json({ rate_limit: {
      primary_window: quota(++calls === 1 ? 85 : 85.01), secondary_window: quota(85, 604800),
    } });
  };
  assert.equal(await checkCodexUsage(runtime, request), undefined);
  assert.match(await checkCodexUsage(runtime, request), /5h usage is 85\.01% .*above 85%/);
  assert.equal(calls, 2);
});

test("uses either window, reports the highest, and does not infer a reset from time alone", async () => {
  const weekly = { ...quota(95, 604800), reset_at: 1 };
  for (const primary_window of [null, quota(20), quota(93)]) {
    const reason = await checkCodexUsage(runtime, response({ primary_window, secondary_window: weekly }));
    assert.match(reason, /weekly usage is 95% .*1970-01-01/);
  }
  assert.equal(await checkCodexUsage(runtime, response({ primary_window: quota(0) })), undefined);
});

test("rejects missing or malformed windows even alongside a valid window", async () => {
  for (const limits of [null, {}, { primary_window: quota(5), secondary_window: quota("92") },
    { primary_window: quota(-1) }, { secondary_window: quota(2, 0) }]) {
    await assert.rejects(checkCodexUsage(runtime, response(limits)), /usage/);
  }
});

test("auth and HTTP errors fail closed without including credentials in diagnostics", async () => {
  const never = () => assert.fail("no request without OAuth and a valid account ID");
  await assert.rejects(checkCodexUsage({ getAuth: async () => undefined }, never), /log in/);
  await assert.rejects(checkCodexUsage({ getAuth: async () => ({ source: "OAuth", auth: { apiKey: "bad" } }) }, never), /identify/);
  await assert.rejects(checkCodexUsage(runtime, async () => new Response(token, { status: 429 })),
    { message: "Codex usage request failed (HTTP 429)" });
  await assert.rejects(checkCodexUsage(runtime, async () => { throw new Error(token); }),
    { message: "Cannot reach Codex usage endpoint" });
  await assert.rejects(checkCodexUsage(runtime, async () => new Response("broken JSON")), /Cannot read/);
});
