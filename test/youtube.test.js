import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crawl } from "../dist/pi-agent.js";
import { buildWiki, PageError } from "../dist/wiki.js";
import { watchUrl, youtubeTranscript, youtubeVideoId } from "../dist/youtube.js";

const id = "AbCdEf_0-12";
const other = "XbCdEf_0-12";
const manual = { baseUrl: `https://www.youtube.com/api/timedtext?v=${id}&lang=fr` };
const auto = { baseUrl: `${manual.baseUrl}&kind=asr`, kind: "asr" };
const never = () => assert.fail("unexpected external work");

function watchPage(videoId, captionTracks = []) {
  const data = {
    videoDetails: { videoId, shortDescription: 'Not a transcript }; "{title}"' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks } },
  };
  const json = JSON.stringify(data).replaceAll("&", "\\u0026");
  return `<script>var ytInitialPlayerResponse = ${json};doNotExecute();</script><p>Unrelated comments</p>`;
}

function captions() {
  return Response.json({ events: [
    { tStartMs: 0 }, { segs: [{ utf8: "First" }, { utf8: " line" }] },
    { segs: [{ utf8: "\n" }] }, { segs: [{ utf8: "Second line" }] },
  ] });
}

test("YouTube aliases resolve to one case-sensitive ID; playlist and non-video links are ignored", () => {
  for (const address of [
    `www.youtube.com/watch?list=PLabc&v=${id}&t=20s`, `youtu.be/${id}?si=key#t=40`,
    `m.youtube.com/shorts/${id}`, `youtube.com/live/${id}?start=333`,
    `www.youtube-nocookie.com/embed/${id}`, `music.youtube.com/watch?v=${id}`, `youtube.com/v/${id}`,
  ]) assert.equal(youtubeVideoId(new URL(`https://${address}`)), id);
  for (const address of [
    "youtube.com/playlist?list=abc", "youtube.com/watch?list=abc", "youtube.com/embed/videoseries?list=abc",
    "youtube.com/@creator", "youtube.com/watch?v=short", "youtu.be/", "youtube.com/channel/abc",
  ]) assert.equal(youtubeVideoId(new URL(`https://${address}`)), null);
  assert.equal(youtubeVideoId(new URL(`https://notyoutube.com/watch?v=${id}`)), undefined);
  assert.equal(youtubeVideoId(new URL(`https://youtube.com.example.org/watch?v=${id}`)), undefined);
});

test("manual captions are preferred; empty and unavailable tracks never become page summaries", async () => {
  const html = watchPage(id, [auto, manual]);
  const calls = [];
  const text = await youtubeTranscript(id, html, async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, "error");
    return captions();
  });
  assert.equal(text, "First line\nSecond line");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].searchParams.has("kind"), false);
  assert.equal(calls[0].searchParams.get("fmt"), "json3");
  assert.equal(await youtubeTranscript(id, html, async url =>
    url.searchParams.get("kind") === "asr" ? captions() : new Response("")), text);
  assert.equal(await youtubeTranscript(id, html, async () => Response.json({ events: [] })), undefined);
  assert.equal(await youtubeTranscript(id, watchPage(id), never), undefined);
  await assert.rejects(youtubeTranscript(id, watchPage(other, [manual]), never), PageError);
  await assert.rejects(youtubeTranscript(id, "<p>Not a video</p>", never), PageError);
  await assert.rejects(youtubeTranscript(id, html, async () => new Response("", { status: 429 })), /HTTP 429/);
});

test("only requests YouTube caption URLs for the exact ID", async () => {
  const unsafe = [
    `https://example.test/api/timedtext?v=${id}`, `http://www.youtube.com/api/timedtext?v=${id}`,
    `https://www.youtube.com/redirect?v=${id}`, `https://www.youtube.com/api/timedtext?v=${other}`,
  ];
  assert.equal(await youtubeTranscript(id, watchPage(id, unsafe.map(baseUrl => ({ baseUrl }))), never), undefined);
});

test("import checks quota and crawls once per ID; archives only available transcripts and resumes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "youtube-wiki-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "wiki");
  const input = join(dir, "input.tsv");
  const links = [
    "https://youtube.com/playlist?list=abc", `https://youtu.be/${id}?t=22&list=abc`,
    `${watchUrl(id)}&t=500`, `https://youtube.com/shorts/${id}`, `https://youtube.com/live/${other}`,
    `${watchUrl(other)}#t=30`, "https://youtube.com/@channel",
  ];
  await writeFile(input, links.map(url => `${url}\tTest video`).join("\n"));
  const crawled = [], analyzed = [];
  const quota = t.mock.fn(async () => undefined);
  const http = t.mock.method(globalThis, "fetch", async () => captions());
  const session = { extensionRunner: {
    createToolContext() { return {}; },
    getToolDefinition() {
      return { async execute(_call, args) {
        crawled.push(args.url);
        assert.equal(args.output_format, "all");
        assert.equal(args.bypass_cache, true);
        const html = args.url === watchUrl(id) ? watchPage(id, [manual]) : watchPage(other);
        await writeFile(args.output_file, JSON.stringify({ html }));
        return { details: { fullOutputPath: args.output_file } };
      } };
    },
  } };
  const config = {
    input, root, report() {}, checkAddress: async () => {}, fetchImage: never,
    createAgent: async () => ({
      checkUsage: quota,
      async study(bookmark, output) {
        const content = await crawl(session, bookmark.url, output);
        if (content === undefined) return;
        analyzed.push(content);
        return JSON.stringify({ category: "music", summary: "Summary", overview: "Overview", lessons: [], related: [] });
      },
    }),
  };
  assert.deepEqual(await buildWiki(config), { added: 1, skipped: 6, failed: 0, imageWarnings: 0, paused: false });
  assert.deepEqual(crawled, [watchUrl(id), watchUrl(other)]);
  assert.equal(quota.mock.callCount(), 2);
  assert.equal(http.mock.callCount(), 1);
  assert.deepEqual(analyzed, ["First line\nSecond line"]);
  const base = join(root, "topics/music/sources");
  const folders = await readdir(base);
  assert.equal(folders.length, 1);
  const archive = join(base, folders[0]);
  assert.deepEqual((await readdir(archive)).sort(), ["content.md", "record.json"]);
  assert.equal(await readFile(join(archive, "content.md"), "utf8"), "First line\nSecond line\n");
  assert.equal(JSON.parse(await readFile(join(archive, "record.json"), "utf8")).url, watchUrl(id));
  assert.ok(!(await readdir(root)).some(path => path.startsWith(".pending-")));
  await writeFile(input, `https://m.youtube.com/watch?v=${id}&t=101\tAlias\n${links[0]}\tPlaylist`);
  assert.equal((await buildWiki({ ...config, createAgent: never, checkAddress: never })).skipped, 2);
});
