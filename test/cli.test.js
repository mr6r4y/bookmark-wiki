import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import pkg from "../package.json" with { type: "json" };

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, pkg.bin["parse-bookmarks"]);

function run(args, cwd = root) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

async function fixtures(t, files) {
  const directory = await mkdtemp(join(tmpdir(), "bookmark-wiki-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, html] of Object.entries(files)) {
    await writeFile(join(directory, name), html, "utf8");
  }
  return directory;
}

test("deduplicates within and across inputs, preserving the first title and order", async (t) => {
  const directory = await fixtures(t, {
    "one.html": `<a href="https://example.test/?a=1&amp;b=2">First &amp; best</a>
      <a href="https://example.test/?a=1&amp;b=2">Same-file duplicate</a>
      <a href="https://second.test/">Second</a>`,
    "two.HTML": `<a href="https://example.test/?a=1&#38;b=2">Later title</a>
      <a href="https://third.test/">Third</a>`,
  });
  const result = run([join(directory, "one.html"), join(directory, "two.HTML")]);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout,
    "https://example.test/?a=1&b=2\tFirst & best\n" +
    "https://second.test/\tSecond\n" +
    "https://third.test/\tThird\n");
});

test("keeps differing paths, schemes, queries, and fragments distinct", async (t) => {
  const urls = [
    "https://example.test/Path",
    "https://example.test/path",
    "http://example.test/path",
    "https://example.test/path?a=1",
    "https://example.test/path#section",
    "https://example.test/path/",
  ];
  const directory = await fixtures(t, {
    "variants.htm": urls.map((url) => `<a href="${url}">Title</a>`).join(""),
  });
  const result = run([join(directory, "variants.htm")]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, urls.map((url) => `${url}\tTitle\n`).join(""));
});

test("escapes backslashes and literal record delimiters in fields", async (t) => {
  const directory = await fixtures(t, {
    "escaped.html": '<a href="https://example.test/a&#9;b&#10;c&#13;d\\e">Title</a>',
  });
  const result = run([join(directory, "escaped.html")]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "https://example.test/a\\tb\\nc\\rd\\\\e\tTitle\n");
});

test("reports a missing file without emitting partial results", async (t) => {
  const directory = await fixtures(t, {
    "valid.html": '<a href="https://example.test/">Title</a>',
  });
  const missing = join(directory, "missing.html");
  const result = run([join(directory, "valid.html"), missing]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Cannot read/);
  assert.ok(result.stderr.includes(missing));
});

test("rejects non-HTML inputs and unknown options", () => {
  for (const args of [["notes.txt"], ["--unknown"]]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^parse-bookmarks:/);
  }
});

test("prints help without parsing inputs", () => {
  const result = run(["--help", "missing.html"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: parse-bookmarks /);
  assert.equal(result.stderr, "");
});

test("succeeds with empty output if the HTML contains no bookmarks", async (t) => {
  const directory = await fixtures(t, { "empty.html": "<h1>No links</h1>" });
  const result = run([join(directory, "empty.html")]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
});

test("default input uses the project's exports, independently of the working directory", async (t) => {
  const directory = await fixtures(t, {});
  const data = join(root, "data");
  const paths = (await readdir(data, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.html?$/iu.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .map((name) => join(data, name));
  assert.ok(paths.length > 0, "Expected the supplied HTML exports in data/");

  const explicit = run(paths);
  const defaults = run([], directory);
  assert.ifError(explicit.error);
  assert.ifError(defaults.error);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(defaults.status, 0, defaults.stderr);
  assert.equal(defaults.stdout, explicit.stdout);
  assert.equal(defaults.stderr, "");

  const lines = defaults.stdout.trimEnd().split("\n");
  const urls = lines.map((line) => line.split("\t")[0]);
  assert.ok(lines.length > 0);
  assert.ok(lines.every((line) => line.includes("\t")));
  assert.equal(new Set(urls).size, urls.length);
});
