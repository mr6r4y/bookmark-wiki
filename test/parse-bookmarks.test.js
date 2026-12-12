import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import pkg from "../package.json" with { type: "json" };

const root = fileURLToPath(new URL("../", import.meta.url));

function run(args, { project = root, cwd = root } = {}) {
  const cli = join(project, pkg.bin["parse-bookmarks"]);
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

async function fixtures(t, files, parent = tmpdir()) {
  const directory = await mkdtemp(join(parent, "bookmark-wiki-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, html] of Object.entries(files)) {
    const path = join(directory, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, html, "utf8");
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

test("default input reads HTML exports in filename order regardless of working directory", async (t) => {
  // The CLI resolves ../data/ from its own file. Keep its temporary copy
  // under the package root so Node can still resolve installed dependencies.
  const project = await fixtures(t, {
    "data/z.html": '<a href="/shared">Later</a><a href="/last">Last</a>',
    "data/a.HTM": '<a href="/shared">First</a>',
    "data/ignored.txt": '<a href="/ignored">Ignored</a>',
  }, root);
  await cp(join(root, "dist"), join(project, "dist"), { recursive: true });
  const cwd = await fixtures(t, {
    "data/other.html": '<a href="/wrong">Wrong directory</a>',
  });

  const result = run([], { project, cwd });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "/shared\tFirst\n/last\tLast\n");
});
