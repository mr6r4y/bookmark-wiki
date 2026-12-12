import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { archiveImages, publicAddress, webUrl } from "../dist/images.js";
import { buildWiki, PageError, parseNote } from "../dist/wiki.js";

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "bookmark-wiki-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const note = {
  category: "gardening", summary: "Seedling care.", overview: "Seeds need water.", related: [],
  lessons: [{ concept: "Watering", rule: "Keep soil moist." }],
};

async function fixture(t, rows, study) {
  const dir = await directory(t);
  const input = join(dir, "bookmarks.tsv");
  await writeFile(input, rows.join("\r\n"));
  return {
    root: join(dir, "wiki"), input, checkAddress: async () => {}, report: () => {},
    createAgent: async () => ({ study, checkUsage: async () => undefined }),
    fetchImage: async () => ({ bytes: Buffer.from("pixels"), extension: "png" }),
  };
}

test("CLI: help and missing options do not require Pi", () => {
  const cli = fileURLToPath(new URL("../dist/create-wiki.js", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const help = run("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--input .* --wiki-output/);
  assert.equal(run("--input", "x").status, 1);
  assert.equal(run("--wiki-output", "x").status, 1);
  assert.equal(run("--unknown").status, 1);
});

test("ingest escaped TSV, reuse concepts, cite local sources and recover indexes on a rerun", async t => {
  const seen = [];
  const config = await fixture(t, [
    "\uFEFFhttps://example.test/a\tA\\tB\\nC\\\\t", "https://example.test/a\tduplicate",
    "https://example.test/a#top\tB", "https://example.test/c\tC", "",
  ], async (bookmark, file, guide) => {
    seen.push(bookmark);
    if (seen.length === 1) assert.deepEqual(guide.categories, []);
    if (seen.length === 2) {
      assert.deepEqual(guide.context, [{ category: "gardening", concepts: "Watering", overview: note.overview }]);
    }
    if (seen.length === 3) assert.equal(guide.context[0].overview, "Seeds need water and light.");
    await writeFile(file, "Article ![photo](/photo.png)");
    if (seen.length === 2) return JSON.stringify({ ...note, overview: "Seeds need water and light." });
    if (seen.length === 3) return JSON.stringify({ ...note, category: "botany", related: ["gardening", "missing"] });
    return JSON.stringify(note);
  });
  const { root } = config;
  const counts = await buildWiki(config);
  assert.deepEqual(counts, { added: 3, skipped: 1, failed: 0, imageWarnings: 0, paused: false });
  assert.equal(seen[0].title, "A\tB\nC\\t");
  const index = join(root, "index.md");
  const topic = join(root, "topics/gardening");
  const lessons = join(topic, "lessons.md");
  assert.match(await readFile(index, "utf8"), /3 sources in 2 topics/);
  const text = await readFile(lessons, "utf8");
  assert.equal(text.match(/Keep soil moist\./g).length, 1);
  const refs = [...text.matchAll(/\[\d+\]\(([0-9a-f]+)\/content.md\)/g)];
  assert.equal(refs.length, 2);
  for (const [, id] of refs) {
    assert.equal(await readFile(join(topic, id, "content.md"), "utf8"), "Article ![photo](images/1.png)");
    assert.equal(await readFile(join(topic, id, "images/1.png"), "utf8"), "pixels");
  }
  const botany = await readFile(join(root, "topics/botany/lessons.md"), "utf8");
  assert.match(botany, /\.\.\/gardening\/lessons.md/);
  assert.doesNotMatch(botany, /missing/);
  const log = join(root, "log.md");
  const history = await readFile(log, "utf8");
  assert.equal(history.match(/content\.md/g).length, 3);
  assert.match(text, /Seeds need water and light\./);
  await rm(log);
  await rm(index);
  await rm(lessons);
  const never = () => assert.fail("Completed URLs should not need Pi or DNS");
  const resumed = await buildWiki({ ...config, createAgent: never, checkAddress: never });
  assert.deepEqual(resumed, { added: 0, skipped: 4, failed: 0, imageWarnings: 0, paused: false });
  assert.match(await readFile(index, "utf8"), /topics\/gardening\/lessons.md/);
  assert.equal(await readFile(lessons, "utf8"), text);
  assert.equal(await readFile(log, "utf8"), history);
});

test("bad rows, crawl errors and unsafe model output never become completed entries", async t => {
  const config = await fixture(t, [
    "bad", "file:///tmp/x\tlocal", "https://example.test/1\tone", "https://example.test/2\ttwo",
    "https://example.test/3\tthree", "https://example.test/4\tfour",
  ], async ({ title }, file) => {
    if (title === "one") throw new PageError("no content");
    await writeFile(file, "source");
    if (title === "two") return "not JSON";
    if (title === "three") return JSON.stringify({ ...note, category: "../escape" });
    return JSON.stringify(note);
  });
  assert.deepEqual(await buildWiki(config), { added: 1, skipped: 0, failed: 5, imageWarnings: 0, paused: false });
  assert.deepEqual(await readdir(join(config.root, "topics")), ["gardening"]);
  assert.ok(!(await readdir(config.root)).some(name => name.startsWith(".pending-")));
  assert.throws(() => parseNote({}, '{"skip":true}'), PageError);
  assert.throws(() => parseNote({}, JSON.stringify({ ...note, lessons: [null] })), PageError);
});

test("usage pause occurs before DNS, staging or crawling; resuming skips completed URLs", async t => {
  const events = [];
  const config = await fixture(t, ["https://a.test/\tA", "https://a.test/\tduplicate", "https://b.test/\tB"],
    async ({ title }, file) => {
      events.push(`study ${title}`);
      await writeFile(file, "article");
      return JSON.stringify(note);
    });
  const agent = await config.createAgent();
  let checks = 0;
  agent.checkUsage = async () => {
    events.push("quota");
    if (++checks === 2) return "Codex weekly usage is 86%";
  };
  const reports = [];
  config.createAgent = async () => agent;
  config.report = line => reports.push(line);
  config.checkAddress = async url => events.push(`DNS ${url.host}`);
  const paused = await buildWiki(config);
  assert.deepEqual(paused, { added: 1, skipped: 1, failed: 0, imageWarnings: 0, paused: true });
  assert.deepEqual(events, ["quota", "DNS a.test", "study A", "quota"]);
  assert.match(reports.at(-1), /Paused before line 3: .*86%/);
  assert.match(await readFile(join(config.root, "index.md"), "utf8"), /1 sources/);
  assert.ok(!(await readdir(config.root)).some(name => name.startsWith(".pending-")));
  const resumed = await buildWiki(config);
  assert.deepEqual(resumed, { added: 1, skipped: 2, failed: 0, imageWarnings: 0, paused: false });
  assert.deepEqual(events.slice(4), ["quota", "DNS b.test", "study B"]);
});

test("high or unavailable usage prevents even the first crawl", async t => {
  const never = () => assert.fail("bookmark must not start");
  const config = await fixture(t, ["https://a.test/\tA"], never);
  const agent = { study: never, checkUsage: async () => "86% used" };
  config.createAgent = async () => agent;
  config.checkAddress = never;
  assert.equal((await buildWiki(config)).paused, true);
  agent.checkUsage = async () => { throw new Error("quota unavailable"); };
  await assert.rejects(buildWiki(config), /quota unavailable/);
});

test("provider errors halt the batch, preserving previously published entries", async t => {
  const config = await fixture(t, ["https://a.test/\tA", "https://b.test/\tB", "https://c.test/\tC"],
    async ({ title }, file) => {
      if (title === "B") throw new Error("provider error");
      await writeFile(file, "published");
      return JSON.stringify(note);
    });
  await assert.rejects(buildWiki(config), /provider error/);
  assert.match(await readFile(join(config.root, "index.md"), "utf8"), /1 sources/);
});

test("does not overwrite a foreign output directory", async t => {
  const config = await fixture(t, []);
  await mkdir(config.root);
  const index = join(config.root, "index.md");
  await writeFile(index, "keep me");
  await assert.rejects(buildWiki(config), /empty output directory/);
  assert.equal(await readFile(index, "utf8"), "keep me");
});

test("image archive resolves URLs, deduplicates downloads and tolerates missing images", async t => {
  const dir = await directory(t);
  const warnings = [], requests = [];
  const result = await archiveImages(
    '![a](../diagram(1).png "title") ![b](https://a.test/diagram(1).png) [link](/a) ![c](/404)',
    "https://a.test/img/article", dir, msg => warnings.push(msg), async url => {
      requests.push(url.href);
      if (url.pathname === "/404") throw new Error("404");
      return { bytes: Buffer.from("img"), extension: "png" };
    });
  assert.equal(result, '![a](images/1.png "title") ![b](images/1.png) [link](/a) ![c](https://a.test/404)');
  assert.deepEqual(requests, ["https://a.test/diagram(1).png", "https://a.test/404"]);
  assert.deepEqual(warnings, ["a.test: 404"]);
});

test("rejects local addresses and embedded credentials without network access", async () => {
  assert.throws(() => webUrl("https://user:pass@example.test/"));
  for (const url of ["http://127.1/", "https://[::1]/", "http://10.2.3.4/", "http://169.254.169.254/"]) {
    await assert.rejects(publicAddress(webUrl(url)), /non-public/);
  }
});
