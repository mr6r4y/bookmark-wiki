import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Bookmark } from "./bookmarks.js";
import { archiveImages, publicAddress, webUrl } from "./images.js";

// Only source-specific errors are recoverable. Storage and provider failures stop the batch.
export class PageError extends Error {}
export interface Guide {
  categories: string[];
  context: { category: string; concepts: string; overview: string }[];
}
export interface WikiAgent {
  checkUsage(): Promise<string | undefined>;
  study(bookmark: Bookmark, output: string, topics: Guide): Promise<string>;
}

interface Lesson { concept: string; rule: string }
interface Note extends Bookmark {
  category: string;
  summary: string;
  overview: string;
  lessons: Lesson[];
  related: string[];
}
interface Entry extends Note { importedAt: string; sequence: number }

const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function category(value: unknown): value is string {
  return typeof value === "string" && value.length <= 60 && slug.test(value);
}
function plain(value: unknown, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit) {
    throw new PageError("Invalid note field");
  }
  return value.replace(/\s+/gu, " ").trim();
}

export function parseNote(bookmark: Bookmark, response: string): Note {
  let value: unknown;
  try {
    value = JSON.parse(response.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  } catch {
    throw new PageError("Pi did not return valid JSON");
  }
  return validateNote(bookmark, value);
}

function validateNote(bookmark: Bookmark, data: unknown): Note {
  if (!data || typeof data !== "object") throw new PageError("Expected a note object");
  const value = data as Record<string, unknown>;
  if (value.skip === true) throw new PageError("No useful page content");
  if (!category(value.category) || !Array.isArray(value.lessons) || value.lessons.length > 5 ||
      !Array.isArray(value.related) || value.related.length > 3 || !value.related.every(category)) {
    throw new PageError("Invalid category, lessons or related topics from Pi");
  }
  const lessons = value.lessons.map((item: Partial<Lesson> | null) => ({
    concept: plain(item?.concept, 100), rule: plain(item?.rule, 1000),
  }));
  return {
    ...bookmark, category: value.category, summary: plain(value.summary, 2000), lessons,
    overview: plain(value.overview, 1000), related: value.related,
  };
}

// Hash the exact input URL, not a title or a model-selected destination.
function sourceId(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 24);
}

function md(text: string): string {
  return text.replace(/\s+/gu, " ").replace(/[\\`*_\[\]<>#!~|]/g, "\\$&");
}

class Topic {
  sources: Note[] = [];
  concepts = new Map<string, Map<string, number[]>>();
  related = new Set<string>();

  add(note: Note): void {
    const number = this.sources.push(note);
    for (const { concept, rule } of note.lessons) {
      const rules = this.concepts.get(concept) ?? new Map<string, number[]>();
      const citations = rules.get(rule) ?? [];
      if (!citations.includes(number)) citations.push(number);
      rules.set(rule, citations);
      this.concepts.set(concept, rules);
    }
    for (const name of note.related) this.related.add(name);
  }

  get overview(): string {
    return this.sources.at(-1)!.overview;
  }

  render(name: string): string {
    const lines = [`# ${name}`, "", "[Wiki index](../../index.md)", "", md(this.overview), ""];
    if (this.related.size) {
      const links = [...this.related].sort().map(other => `[${other}](../${other}/lessons.md)`);
      lines.push(`See also: ${links.join(" · ")}`, "");
    }
    lines.push("## Rules and lessons", "");
    for (const [concept, rules] of this.concepts) {
      lines.push(`### ${md(concept)}`, "");
      for (const [rule, numbers] of rules) {
        const refs = numbers.map(n => `[${n}](${sourceId(this.sources[n - 1]!.url)}/content.md)`);
        lines.push(`- ${md(rule)} — ${refs.join(", ")}`);
      }
      lines.push("");
    }
    if (!this.concepts.size) lines.push("No rules extracted yet.", "");
    lines.push("## Sources", "");
    this.sources.forEach(({ url, title, summary }, i) => {
      lines.push(`${i + 1}. [${md(title)}](${sourceId(url)}/content.md) · [original](<${webUrl(url).href}>)`,
        `    ${md(summary)}`);
    });
    return lines.join("\n") + "\n";
  }
}

async function replaceFile(path: string, text: string): Promise<void> {
  const pending = `${path}.${randomUUID()}.tmp`;
  await writeFile(pending, text, { flag: "wx" });
  await rename(pending, path);
}

function logLine(entry: Entry): string {
  const folder = `topics/${entry.category}`;
  return `- ${entry.importedAt} · [${entry.category}](${folder}/lessons.md) · [${md(entry.title)}](${folder}/${sourceId(entry.url)}/content.md)\n`;
}

class Wiki {
  readonly topics = new Map<string, Topic>();
  readonly urls = new Set<string>();
  constructor(readonly root: string) {}

  add(note: Note): void {
    const topic = this.topics.get(note.category) ?? new Topic();
    topic.add(note);
    this.topics.set(note.category, topic);
    this.urls.add(note.url);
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
    const entries: Entry[] = [];
    for (const folder of await readdir(base, { withFileTypes: true })) {
      if (!folder.isDirectory() || !category(folder.name)) throw new Error("Unexpected topic path");
      const path = join(base, folder.name);
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const record = join(path, entry.name, "record.json");
        const data = JSON.parse(await readFile(record, "utf8"));
        const { url, title, sequence, importedAt } = data;
        const note = validateNote({ url, title }, data);
        if (note.category !== folder.name || sourceId(url) !== entry.name || !Number.isInteger(sequence) ||
            typeof importedAt !== "string" || typeof title !== "string") {
          throw new Error(`Inconsistent wiki record: ${record}`);
        }
        entries.push({ ...note, sequence, importedAt });
      }
    }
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

  writeTopic(name: string): Promise<void> {
    return replaceFile(join(this.root, "topics", name, "lessons.md"), this.topics.get(name)!.render(name));
  }

  // The same routing information drives both the human index and the next prompt.
  routes(): [string, Topic, string][] {
    return [...this.topics.keys()].sort().map(name => {
      const topic = this.topics.get(name)!;
      return [name, topic, [...topic.concepts.keys()].slice(0, 6).join(", ")];
    });
  }

  guide(bookmark: Bookmark): Guide {
    // Prefer topically similar overviews without sending the entire wiki on every call.
    const words = new Set(bookmark.title.toLowerCase().split(/[^\p{L}\p{N}]+/u));
    const ranked = this.routes().map(([category, topic, concepts]) => {
      const terms = `${category} ${concepts}`.toLowerCase().split(/[^\p{L}\p{N}]+/u);
      const score = terms.filter(word => word.length > 2 && words.has(word)).length;
      return { category, concepts, overview: topic.overview.slice(0, 600), score };
    }).sort((a, b) => b.score - a.score);
    return {
      categories: ranked.slice(0, 500).map(item => item.category),
      context: ranked.slice(0, 8).map(({ category, concepts, overview }) => ({ category, concepts, overview })),
    };
  }

  writeIndex(): Promise<void> {
    const lines = ["# Bookmark wiki", "", `${this.urls.size} sources in ${this.topics.size} topics · [Import log](log.md)`, ""];
    for (const [name, topic, concepts] of this.routes()) {
      lines.push(`- [${name}](topics/${name}/lessons.md) (${topic.sources.length})${concepts ? ` — ${md(concepts)}` : ""}`);
    }
    return replaceFile(join(this.root, "index.md"), lines.join("\n") + "\n");
  }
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
  const lines = (await readFile(input, "utf8")).replace(/^\uFEFF/, "").split(/\r?\n/);
  const wiki = new Wiki(root);
  await wiki.load();
  const counts = { added: 0, skipped: 0, failed: 0, imageWarnings: 0, paused: false };
  let agent: WikiAgent | undefined;
  for (const [i, line] of lines.entries()) {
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
    // A previous bookmark is fully published before this check. Do not start
    // DNS, staging, crawling or model work for the next one if quota is high.
    agent ??= await createAgent(root);
    const reason = await agent.checkUsage();
    if (reason) {
      report(`Paused before ${label}: ${reason} Rerun the same command to resume.`);
      counts.paused = true;
      break;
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
      const bookmark = { url, title: title || url };
      const guide = wiki.guide(bookmark);
      const note = parseNote(bookmark, await agent.study(bookmark, output, guide));
      const prior = wiki.topics.get(note.category);
      if (prior && !guide.context.some(topic => topic.category === note.category)) {
        // Never replace a synthesis the agent did not see.
        note.overview = prior.overview;
      }
      note.related = note.related.filter(name => name !== note.category && wiki.topics.has(name));
      const markdown = await readFile(output, "utf8");
      const local = await archiveImages(markdown, url, stage, reason => {
        counts.imageWarnings++;
        report(`${label}: image: ${reason}`);
      }, fetchImage);
      if (local !== markdown) await writeFile(output, local);
      const entry: Entry = { ...note, sequence: wiki.urls.size + 1, importedAt: new Date().toISOString() };
      await writeFile(join(stage, "record.json"), JSON.stringify(entry, null, 2) + "\n");
      const folder = join(root, "topics", note.category);
      await mkdir(folder, { recursive: true });
      await rename(stage, join(folder, sourceId(url)));
      committed = true;
      wiki.add(entry);
      await wiki.writeTopic(entry.category);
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
  return counts;
}

// Inverse of parse-bookmarks' field encoding. Decode in one pass so a literal
// backslash followed by 't' is not decoded a second time as a tab.
function unescapeField(value: string): string {
  return value.replace(/\\([\\tnr])/g, (_, c: string) => c === "t" ? "\t" : c === "n" ? "\n" : c === "r" ? "\r" : "\\");
}
