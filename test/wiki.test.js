import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  const refs = [...text.matchAll(/\[\d+\]\((sources\/[0-9a-f]+)\/content.md\)/g)];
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

test("category paths are bounded, safe and validated for related and ancestor entries", () => {
  const valid = "programming/game-development/graphics/lighting";
  const parse = fields => parseNote({}, JSON.stringify({ ...note, ...fields }));
  assert.equal(parse({ category: valid, related: ["security/embedded"] }).category, valid);
  for (const category of [
    "", "/start", "end/", "a//b", ".", "a/../b", "a/./b", "a\\b", "a/%2e%2e", "a/b/c/d/e",
    "a/Bad", "a/b--c", "a/sources", "a/" + "f".repeat(24), "a/" + "x".repeat(61),
  ]) {
    assert.throws(() => parse({ category }), PageError, category);
    assert.throws(() => parse({ related: [category] }), PageError, category);
  }
  const ancestor = { category: "programming", overview: "Broad guidance", lessons: [] };
  assert.throws(() => parse({ category: valid, ancestors: [ancestor, ancestor] }), PageError);
  assert.throws(() => parse({ category: valid, ancestors: [{ ...ancestor, category: "other" }] }), PageError);
  assert.throws(() => parse({ category: valid, ancestors: [{ ...ancestor, category: valid }] }), PageError);
});

test("a four-level branch updates parent syntheses, navigation and citations, then rebuilds offline", async t => {
  const branch = ["programming", "programming/game-development", "programming/game-development/graphics"];
  const leaf = branch[2] + "/lighting";
  const rows = ["https://a.test/\tA", "https://b.test/\tB", "https://c.test/\tC"];
  const config = await fixture(t, rows, async ({ title }, file, guide) => {
    await writeFile(file, "Archived " + title);
    if (title === "A") {
      return JSON.stringify({ ...note, category: "art/painting", overview: "How colors mix.", lessons: [] });
    }
    assert.ok(guide.categories.includes("art/painting"));
    if (title === "C") {
      for (const name of [...branch, leaf]) assert.ok(guide.categories.includes(name));
      assert.equal(guide.context.find(item => item.category === "programming").overview, "Overview A to B");
      return JSON.stringify({ ...note, category: "programming", overview: "Updated broad synthesis." });
    }
    return JSON.stringify({
      ...note, category: leaf, related: ["art/painting"], overview: "Lighting details.",
      lessons: [{ concept: "Shadows", rule: "Leaf-specific idea." }],
      ancestors: branch.map((category, i) => ({
        category, overview: i ? "Branch " + i : "Overview A to B",
        lessons: [{ concept: "Principle", rule: "General rule " + i }],
      })),
    });
  });
  assert.equal((await buildWiki(config)).added, 3);
  const { root } = config;
  const index = await readFile(join(root, "index.md"), "utf8");
  assert.match(index, /3 sources in 6 topics/);
  assert.ok(index.includes("[programming](topics/programming/index.md) (2)"));
  assert.ok(index.includes("      - [lighting](topics/" + leaf + "/index.md) (1)"));
  const parent = join(root, "topics/programming");
  const parentLessons = await readFile(join(parent, "lessons.md"), "utf8");
  assert.match(parentLessons, /Updated broad synthesis/);
  assert.match(parentLessons, /General rule 0/);
  assert.doesNotMatch(parentLessons, /Leaf-specific idea/);
  assert.match(parentLessons, /\[2\]\(game-development\/graphics\/lighting\/sources\/[a-f0-9]{24}\/content\.md\)/);
  assert.match(await readFile(join(parent, "index.md"), "utf8"), /2 sources in this branch, 1 filed here/);
  const leafLessons = await readFile(join(root, "topics", leaf, "lessons.md"), "utf8");
  assert.match(leafLessons, /Leaf-specific idea/);
  assert.ok(leafLessons.includes("[graphics](../index.md)"));
  assert.ok(leafLessons.includes("[art/painting](../../../../art/painting/lessons.md)"));

  // Every internal navigation and citation target should exist, at every depth.
  const pages = ["index.md", "log.md"];
  for (const name of [...branch, leaf, "art", "art/painting"]) {
    pages.push("topics/" + name + "/index.md", "topics/" + name + "/lessons.md");
  }
  const before = new Map();
  for (const page of pages) {
    const path = join(root, page);
    const text = await readFile(path, "utf8");
    before.set(path, text);
    for (const [, target] of text.matchAll(/\]\(([^<)]+)\)/g)) {
      await access(join(dirname(path), target));
    }
  }
  for (const path of before.keys()) await rm(path);
  const never = () => assert.fail("should only replay local records");
  const rerun = await buildWiki({ ...config, createAgent: never, checkAddress: never });
  assert.equal(rerun.skipped, 3);
  for (const [path, original] of before) assert.equal(await readFile(path, "utf8"), original);
});

test("flat legacy sources coexist with new direct archives and child topics", async t => {
  const url = "https://old.test/";
  const id = createHash("sha256").update(url).digest("hex").slice(0, 24);
  const config = await fixture(t, [url + "\told", "https://new.test/\tnew", "https://child.test/\tchild"],
    async ({ title }, output, guide) => {
      assert.notEqual(title, "old");
      assert.ok(guide.categories.includes("gardening"));
      await writeFile(output, "New content");
      return JSON.stringify({ ...note, category: title === "child" ? "gardening/herbs" : "gardening" });
    });
  const parent = join(config.root, "topics/gardening");
  const old = join(parent, id);
  await mkdir(old, { recursive: true });
  await writeFile(join(config.root, ".bookmark-wiki"), "1\n");
  await writeFile(join(old, "record.json"), JSON.stringify({
    ...note, url, title: "old", sequence: 1, importedAt: "2026-01-01T00:00:00.000Z",
  }));
  await writeFile(join(old, "content.md"), "Original");
  const result = await buildWiki(config);
  assert.equal(result.skipped, 1);
  assert.equal(result.added, 2);
  assert.equal((await buildWiki(config)).skipped, 3);
  assert.equal(await readFile(join(old, "content.md"), "utf8"), "Original");
  const lessons = await readFile(join(parent, "lessons.md"), "utf8");
  assert.ok(lessons.includes("[old](" + id + "/content.md)"));
  assert.ok(lessons.includes("[new](sources/"));
  assert.ok(lessons.includes("[herbs](herbs/lessons.md)"));
  const log = await readFile(join(config.root, "log.md"), "utf8");
  assert.ok(log.includes("topics/gardening/" + id + "/content.md"));
  assert.ok(log.includes("topics/gardening/herbs/sources/"));
});

test("does not follow a symlink posing as a nested category", async t => {
  const config = await fixture(t, []);
  await buildWiki(config);
  const outside = await directory(t);
  const parent = join(config.root, "topics/gardening");
  await mkdir(parent);
  await symlink(outside, join(parent, "herbs"), "dir");
  await assert.rejects(buildWiki(config), /symlink/);
  assert.deepEqual(await readdir(outside), []);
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

test("quota resumes at the paused row without retrying failures, captionless videos or aliases", async t => {
  const events = [], reports = [];
  const config = await fixture(t, [
    "\uFEFFhttps://a.test/\tA", "https://a.test/\tduplicate", "", "bad row",
    "https://b.test/\tB", "https://youtu.be/AbCdEf_0-12?t=10\tNo captions",
    "https://youtu.be/XbCdEf_0-12?t=30\tC", "https://youtube.com/watch?v=AbCdEf_0-12&t=80\tAlias",
    "https://youtube.com/watch?v=XbCdEf_0-12&t=90\tAnother alias",
  ], async ({ title }, file) => {
    events.push(`study ${title}`);
    if (title === "B") throw new PageError("no content");
    if (title === "No captions") return;
    await writeFile(file, "article");
    return JSON.stringify(note);
  });
  const agent = await config.createAgent();
  let remaining = 3;
  agent.checkUsage = async () => {
    events.push("quota");
    if (remaining-- <= 0) return "Codex weekly usage is 86%";
  };
  config.createAgent = async () => agent;
  config.report = line => reports.push(line);
  config.checkAddress = async url => events.push(`DNS ${url.host}`);
  const paused = await buildWiki(config);
  assert.deepEqual(paused, { added: 1, skipped: 2, failed: 2, imageWarnings: 0, paused: true });
  assert.deepEqual(events, ["quota", "DNS a.test", "study A", "quota", "DNS b.test", "study B",
    "quota", "DNS www.youtube.com", "study No captions", "quota"]);
  assert.match(reports.at(-1), /Paused before line 7: .*86%/);
  assert.match(await readFile(join(config.root, "index.md"), "utf8"), /1 sources/);
  assert.ok(!(await readdir(config.root)).some(name => name.startsWith(".pending-")));

  events.length = reports.length = 0;
  assert.deepEqual(await buildWiki(config), { added: 0, skipped: 0, failed: 0, imageWarnings: 0, paused: true });
  assert.deepEqual(events, ["quota"]);
  assert.match(reports.at(-1), /Paused before line 7: .*86%/);
  remaining = Infinity;
  const resumed = await buildWiki(config);
  assert.deepEqual(resumed, { added: 1, skipped: 2, failed: 0, imageWarnings: 0, paused: false });
  assert.deepEqual(events.slice(1), ["quota", "DNS www.youtube.com", "study C"]);
  assert.match(reports.at(-1), /line 7: added/);

  // Completion ends the pass. A fresh run retries only unarchived sources.
  events.length = 0;
  assert.equal((await buildWiki(config)).failed, 2);
  assert.deepEqual(events, ["quota", "DNS b.test", "study B", "quota", "DNS www.youtube.com", "study No captions"]);
});

test("quota checkpoints are specific to the input path and contents", async t => {
  const studied = [];
  const rows = ["https://a.test/\tA", "https://b.test/\tB"];
  const config = await fixture(t, rows, async ({ title }, file) => {
    studied.push(title);
    if (title === "A") throw new PageError("no content");
    await writeFile(file, title);
    return JSON.stringify(note);
  });
  const agent = await config.createAgent();
  config.createAgent = async () => agent;
  agent.checkUsage = async () => studied.length ? "86%" : undefined;
  assert.equal((await buildWiki(config)).paused, true);
  agent.checkUsage = async () => undefined;
  const copy = join(dirname(config.input), "copy.tsv");
  await writeFile(copy, rows.join("\r\n"));
  assert.equal((await buildWiki({ ...config, input: copy })).failed, 1);
  assert.deepEqual(studied, ["A", "A", "B"]);
  await writeFile(config.input, "https://c.test/\tC\r\n" + rows[1]);
  assert.equal((await buildWiki(config)).added, 1);
  assert.deepEqual(studied, ["A", "A", "B", "C"]);
});

test("invalid checkpoints fall back to a full scan without skipping unprocessed rows", async t => {
  const config = await fixture(t, ["https://a.test/\tA", "https://b.test/\tB"], async () => assert.fail());
  const agent = { checkUsage: async () => "86%", study: () => assert.fail() };
  const reports = [];
  config.createAgent = async () => agent;
  config.report = line => reports.push(line);
  assert.equal((await buildWiki(config)).paused, true);
  const name = (await readdir(config.root)).find(name => name.startsWith(".resume-"));
  assert.ok(name);
  const path = join(config.root, name);
  const point = JSON.parse(await readFile(path, "utf8"));
  for (const bad of ["{", JSON.stringify({ ...point, version: 42, nextLine: 2 }),
    JSON.stringify({ ...point, nextLine: 3 }), JSON.stringify({ ...point, nextLine: 1.5 })]) {
    await writeFile(path, bad);
    assert.equal((await buildWiki(config)).paused, true);
    assert.match(reports.at(-1), /Paused before line 1:/);
  }
});

test("an unavailable quota check saves the pending row; a stale checkpoint cannot duplicate a commit", async t => {
  const studied = [];
  const config = await fixture(t, ["https://a.test/\tA", "https://b.test/\tB", "https://c.test/\tC"],
    async ({ title }, file) => {
      studied.push(title);
      if (title === "A") throw new PageError("no content");
      await writeFile(file, title);
      return JSON.stringify(note);
    });
  const agent = await config.createAgent();
  config.createAgent = async () => agent;
  agent.checkUsage = async () => { if (studied.length) throw new Error("quota unavailable"); };
  await assert.rejects(buildWiki(config), /quota unavailable/);
  agent.checkUsage = async () => undefined;
  config.report = line => { if (line.includes("added")) throw new Error("interrupted"); };
  await assert.rejects(buildWiki(config), /interrupted/);
  await rm(join(config.root, "log.md"));
  config.report = () => {};
  assert.equal((await buildWiki(config)).added, 1);
  assert.deepEqual(studied, ["A", "B", "C"]);
  const log = await readFile(join(config.root, "log.md"), "utf8");
  assert.deepEqual([...log.matchAll(/\[([ABC])\]/g)].map(match => match[1]), ["B", "C"]);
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
