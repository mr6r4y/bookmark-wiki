import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import type { Bookmark } from "./bookmarks.js";
import { archiveImages, publicAddress, webUrl } from "./images.js";
import { watchUrl, youtubeVideoId } from "./youtube.js";
import { PageError, parseNote, readEntries, sourceId } from "./records.js";
import { lineage, md, Topic, type Entry, type Guide } from "./topics.js";

export { PageError, parseNote };
export type { Guide };
export interface WikiAgent {
  checkUsage(): Promise<string | undefined>;
  /** No result when a video has no accessible transcript. */
  study(bookmark: Bookmark, output: string, topics: Guide): Promise<string | undefined>;
}

async function replaceFile(path: string, text: string): Promise<void> {
  const pending = `${path}.${randomUUID()}.tmp`;
  await writeFile(pending, text, { flag: "wx" });
  await rename(pending, path);
}

function logLine(entry: Entry): string {
  const folder = `topics/${entry.category}`;
  return `- ${entry.importedAt} · [${entry.category}](${folder}/lessons.md) · [${md(entry.title)}](${entry.contentPath})\n`;
}

class Wiki {
  readonly topics = new Map<string, Topic>();
  readonly urls = new Set<string>();
  constructor(readonly root: string) {}

  add(entry: Entry): void {
    let parent: Topic | undefined;
    for (const name of lineage(entry.category)) {
      const topic = this.topics.get(name) ?? new Topic(name);
      this.topics.set(name, topic);
      parent?.children.set(name, topic);
      topic.add(entry);
      parent = topic;
    }
    this.urls.add(entry.url);
  }

  // Source directories are the commit records. Regenerate derived Markdown after
  // an interruption, including a crash between publishing a source and its index.
  async load(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const marker = join(this.root, ".bookmark-wiki");
    const files = await readdir(this.root);
    if (!files.length) await writeFile(marker, "1\n", { flag: "wx" });
    else if (!files.includes(".bookmark-wiki") || await readFile(marker, "utf8") !== "1\n") {
      throw new Error("Use an empty output directory or an existing bookmark wiki");
    }
    const base = join(this.root, "topics");
    await mkdir(base, { recursive: true });
    const entries = await readEntries(this.root);
    // Filesystem order is not ingestion order: it must not change citations or
    // replace a newer overview with an older one on restart.
    entries.sort((a, b) => a.sequence - b.sequence);
    for (const entry of entries) {
      if (entry.sequence !== this.urls.size + 1 || this.urls.has(entry.url)) {
        throw new Error("Missing or duplicate wiki entry");
      }
      this.add(entry);
    }
    for (const name of this.topics.keys()) await this.writeTopic(name);
    await replaceFile(join(this.root, "log.md"), "# Import log\n\n" + entries.map(logLine).join(""));
    await this.writeIndex();
  }

  async writeTopic(name: string): Promise<void> {
    const topic = this.topics.get(name)!;
    const path = join(this.root, "topics", name);
    await replaceFile(join(path, "lessons.md"), topic.renderLessons());
    await replaceFile(join(path, "index.md"), topic.renderIndex());
  }

  // Visit a whole subtree before its next sibling (e.g. art/painting before art-history).
  routes(): Topic[] {
    const routes: Topic[] = [];
    function visit(topic: Topic): void {
      routes.push(topic);
      topic.sortedChildren.forEach(visit);
    }
    [...this.topics.keys()].filter(name => !name.includes("/")).sort()
      .forEach(name => visit(this.topics.get(name)!));
    return routes;
  }

  guide(bookmark: Bookmark): Guide {
    // Prefer topically similar overviews without sending the entire wiki on every call.
    const words = new Set(bookmark.title.toLowerCase().split(/[^\p{L}\p{N}]+/u));
    const ranked = this.routes().map(topic => {
      const terms = `${topic.name} ${topic.keywords}`.toLowerCase().split(/[^\p{L}\p{N}]+/u);
      const score = terms.filter(word => word.length > 2 && words.has(word)).length;
      return { name: topic.name, score };
    }).sort((a, b) => b.score - a.score);
    const names = new Set<string>();
    for (const { name } of ranked) {
      for (const prefix of lineage(name)) names.add(prefix);
      if (names.size >= 500) break;
    }
    const categories = [...names].slice(0, 500);
    const context = categories.slice(0, 8).map(category => {
      const topic = this.topics.get(category)!;
      return { category, concepts: topic.keywords, overview: topic.overview.slice(0, 600) };
    });
    return { categories, context };
  }

  writeIndex(): Promise<void> {
    const lines = ["# Bookmark wiki", "", `${this.urls.size} sources in ${this.topics.size} topics · [Import log](log.md)`, ""];
    for (const topic of this.routes()) {
      const indent = "  ".repeat(topic.name.split("/").length - 1);
      const folder = `topics/${topic.name}`;
      const keywords = topic.keywords ? ` — ${md(topic.keywords)}` : "";
      lines.push(`${indent}- [${posix.basename(topic.name)}](${folder}/index.md) (${topic.total}) · [lessons](${folder}/lessons.md)${keywords}`);
    }
    return replaceFile(join(this.root, "index.md"), lines.join("\n") + "\n");
  }
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

interface Checkpoint {
  version: 1;
  fingerprint: string;
  nextLine: number;
  attemptedVideos: string[];
}

async function readCheckpoint(path: string, fingerprint: string, lineCount: number): Promise<Checkpoint | undefined> {
  let point: Checkpoint;
  try {
    point = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // A stale or malformed cursor must never skip new input.
  if (point?.version !== 1 || point.fingerprint !== fingerprint || !Number.isInteger(point.nextLine) ||
      point.nextLine < 1 || point.nextLine > lineCount || !Array.isArray(point.attemptedVideos) ||
      !point.attemptedVideos.every(key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key))) return;
  return point;
}

interface ImportOptions {
  root: string;
  input: string;
  createAgent: (root: string) => Promise<WikiAgent>;
  checkAddress?: typeof publicAddress;
  fetchImage?: Parameters<typeof archiveImages>[4];
  report?: (message: string) => void;
}

export async function buildWiki({ root, input, createAgent, checkAddress = publicAddress,
  fetchImage, report = console.error }: ImportOptions) {
  const contents = await readFile(input);
  const lines = contents.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
  const wiki = new Wiki(root);
  await wiki.load();
  const path = join(root, `.resume-${sha256(resolve(input))}.json`);
  const fingerprint = sha256(contents);
  const checkpoint = await readCheckpoint(path, fingerprint, lines.length);
  // A captionless or failed video has no record to replay. Remember attempts
  // across quota stops without copying private URLs or titles into the cursor.
  const attemptedVideos = new Set(checkpoint?.attemptedVideos);
  function saveCheckpoint(nextLine: number): Promise<void> {
    const point: Checkpoint = { version: 1, fingerprint, nextLine, attemptedVideos: [...attemptedVideos] };
    return replaceFile(path, JSON.stringify(point) + "\n");
  }
  // Older archives can contain several timestamped URLs for a single video.
  // Leave their original hashes and sequence numbers intact.
  const archivedVideos = new Set<string>();
  for (const archived of wiki.urls) {
    const id = youtubeVideoId(new URL(archived));
    if (id) archivedVideos.add(sha256(id));
  }
  const counts = { added: 0, skipped: 0, failed: 0, imageWarnings: 0, paused: false };
  let agent: WikiAgent | undefined;
  for (let i = (checkpoint?.nextLine ?? 1) - 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const label = `line ${i + 1}`;
    const [url, title, extra] = line.split("\t").map(unescapeField);
    if (!url || title === undefined || extra !== undefined) {
      report(`${label}: expected URL<TAB>title`);
      counts.failed++;
      continue;
    }
    if (wiki.urls.has(url)) {
      counts.skipped++;
      continue;
    }
    let target: URL;
    try {
      target = webUrl(url);
    } catch (error) {
      report(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      counts.failed++;
      continue;
    }
    const videoId = youtubeVideoId(target);
    const videoKey = videoId && sha256(videoId);
    if (videoId === null || (videoKey && (archivedVideos.has(videoKey) || attemptedVideos.has(videoKey)))) {
      counts.skipped++;
      continue;
    }
    // A previous bookmark is fully published before this check. Do not start
    // DNS, staging, crawling or model work for the next one if quota is high.
    agent ??= await createAgent(root);
    let reason;
    try {
      reason = await agent.checkUsage();
    } catch (error) {
      await saveCheckpoint(i + 1);
      throw error;
    }
    if (reason) {
      await saveCheckpoint(i + 1);
      report(`Paused before ${label}: ${reason} Rerun the same command to resume.`);
      counts.paused = true;
      return counts;
    }
    const sourceUrl = videoId ? watchUrl(videoId) : url;
    if (videoKey) {
      attemptedVideos.add(videoKey);
      target = new URL(sourceUrl);
    }
    try {
      await checkAddress(target);
    } catch (error) {
      report(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      counts.failed++;
      continue;
    }
    const stage = await mkdtemp(join(root, ".pending-"));
    let committed = false;
    try {
      const output = join(stage, "content.md");
      const bookmark = { url: sourceUrl, title: title && title !== url ? title : sourceUrl };
      const guide = wiki.guide(bookmark);
      const analysis = await agent.study(bookmark, output, guide);
      if (analysis === undefined) {
        report(`${label}: no accessible transcript for YouTube video ${videoId}; skipped`);
        counts.skipped++;
        continue;
      }
      const note = parseNote(bookmark, analysis);
      // Never replace an existing synthesis the agent did not see. New rules
      // still carry their source citation, even when the overview is preserved.
      for (const update of [note, ...note.ancestors]) {
        const prior = wiki.topics.get(update.category);
        if (prior && !guide.context.some(topic => topic.category === update.category)) {
          update.overview = prior.overview;
        }
      }
      note.related = note.related.filter(name => name !== note.category && wiki.topics.has(name));
      if (!videoId) {
        const markdown = await readFile(output, "utf8");
        const local = await archiveImages(markdown, url, stage, reason => {
          counts.imageWarnings++;
          report(`${label}: image: ${reason}`);
        }, fetchImage);
        if (local !== markdown) await writeFile(output, local);
      }
      const record = { ...note, sequence: wiki.urls.size + 1, importedAt: new Date().toISOString() };
      await writeFile(join(stage, "record.json"), JSON.stringify(record, null, 2) + "\n");
      const folder = `topics/${note.category}/sources`;
      const directory = `${folder}/${sourceId(sourceUrl)}`;
      await mkdir(join(root, folder), { recursive: true });
      await rename(stage, join(root, directory));
      committed = true;
      const entry = { ...record, contentPath: `${directory}/content.md` };
      wiki.add(entry);
      for (const name of lineage(entry.category).reverse()) await wiki.writeTopic(name);
      await appendFile(join(root, "log.md"), logLine(entry));
      await wiki.writeIndex();
      counts.added++;
      report(`${label}: added to ${note.category}`);
    } catch (error) {
      if (!(error instanceof PageError)) throw error;
      report(`${label}: ${error.message}`);
      counts.failed++;
    } finally {
      if (!committed) await rm(stage, { recursive: true, force: true });
    }
  }
  await rm(path, { force: true });
  return counts;
}

// Inverse of parse-bookmarks' field encoding. Decode in one pass so a literal
// backslash followed by 't' is not decoded a second time as a tab.
function unescapeField(value: string): string {
  return value.replace(/\\([\\tnr])/g, (_, c: string) => c === "t" ? "\t" : c === "n" ? "\n" : c === "r" ? "\r" : "\\");
}
