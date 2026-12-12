// Optional: exercises the installed Pi SDK and real extension without calling a model or website.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crawl, openSessionFactory } from "../dist/pi-agent.js";

test("isolated Pi sessions can invoke only the host-controlled crawl4ai extension", async t => {
  assert.equal(process.env.PI_OFFLINE, "1");
  const dir = await mkdtemp(join(tmpdir(), "wiki-pi-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  await mkdir(agentDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.CRAWL4AI_VENV = dir;
  process.env.TRAFILATURA_VENV = dir;
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "offline-account" } };
  const access = "dummy." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".dummy";
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({
    "openai-codex": { type: "oauth", access, refresh: "dummy", expires: Date.now() + 3600000 },
  }));
  await mkdir(join(dir, "bin"));
  const executable = (name, body) => writeFile(join(dir, "bin", name), `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  await executable("crwl", `
    if (process.argv.at(-1) === 'https://www.youtube.com/watch?v=AbCdEf_0-12') {
      const file = process.argv.indexOf('-O');
      if (file < 0 || !process.argv.includes('all') || !process.argv.includes('--bypass-cache')) process.exit(1);
      const html = '<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"AbCdEf_0-12"}};</script>';
      require('node:fs').writeFileSync(process.argv[file + 1], JSON.stringify({ html }));
      process.exit(0);
    }
    if (process.argv.at(-1) !== 'https://example.test/') process.exit(1);
    console.log(JSON.stringify({ html: '<p>Article</p>', media: { images: [{src:'/img.png',alt:'Figure'}] } }));
  `);
  await executable("trafilatura", `
    if (!process.argv.includes('--links') || !process.argv.includes('--images')) process.exit(1);
    process.stdin.resume(); console.log('# Article');
  `);
  const { newSession, checkUsage } = await openSessionFactory(dir, agentDir);
  const usage = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(options.headers["ChatGPT-Account-Id"], "offline-account");
    assert.equal(options.headers.Authorization, "Bearer " + access);
    return Response.json({ rate_limit: {
      primary_window: { used_percent: 87, limit_window_seconds: 18000, reset_at: 2000000000 },
    } });
  });
  assert.match(await checkUsage(), /87%/);
  assert.equal(usage.mock.callCount(), 1);
  for (let i = 0; i < 2; i++) {
    const session = await newSession();
    try {
      await session.bindExtensions({});
      assert.deepEqual(session.getActiveToolNames(), []);
      assert.equal(session.model.provider, "openai-codex");
      assert.equal(session.model.id, "gpt-6-luna");
      assert.equal(session.thinkingLevel, "low");
      assert.match(session.systemPrompt, /personal, source-grounded wiki/);
      assert.match(session.systemPrompt, /1 to 4 slash-separated/);
      assert.match(session.systemPrompt, /"ancestors"/);
      const output = join(dir, `page-${i}.md`);
      const markdown = await crawl(session, "https://example.test/", output);
      assert.match(markdown, /# Article/);
      assert.match(markdown, /!\[Figure\]\(https:\/\/example.test\/img.png\)/);
      assert.equal(await readFile(join(dir, `page-${i}.raw.html`), "utf8"), "<p>Article</p>");
      const videoOutput = join(dir, "transcript.md");
      assert.equal(await crawl(session, "https://youtu.be/AbCdEf_0-12?t=10", videoOutput), undefined);
      await assert.rejects(readFile(videoOutput), { code: "ENOENT" });
      await assert.rejects(readFile(join(dir, "player.json")), { code: "ENOENT" });
    } finally {
      session.dispose();
    }
  }
});
