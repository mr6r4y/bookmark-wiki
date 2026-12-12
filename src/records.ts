import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import type { Bookmark } from "./bookmarks.js";
import { webUrl } from "./images.js";
import {
  archiveId, category, lineage, type Entry, type Lesson, type Note, type Synthesis,
} from "./topics.js";

// Only source-specific errors are recoverable. Storage and provider failures stop the batch.
export class PageError extends Error {}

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

function synthesis(data: unknown): Synthesis {
  if (!data || typeof data !== "object") throw new PageError("Expected a topic synthesis");
  const value = data as Record<string, unknown>;
  if (!category(value.category) || !Array.isArray(value.lessons) || value.lessons.length > 5) {
    throw new PageError("Invalid category or lessons from Pi");
  }
  const lessons = value.lessons.map((item: Partial<Lesson> | null) => ({
    concept: plain(item?.concept, 100), rule: plain(item?.rule, 1000),
  }));
  return { category: value.category, overview: plain(value.overview, 1000), lessons };
}

function validateNote(bookmark: Bookmark, data: unknown): Note {
  if (!data || typeof data !== "object") throw new PageError("Expected a note object");
  const value = data as Record<string, unknown>;
  if (value.skip === true) throw new PageError("No useful page content");
  const topic = synthesis(value);
  if (!Array.isArray(value.related) || value.related.length > 3 || !value.related.every(category)) {
    throw new PageError("Invalid related topics from Pi");
  }
  const parents = new Set(lineage(topic.category).slice(0, -1));
  const updates = value.ancestors ?? []; // Older flat archives have no ancestors field.
  if (!Array.isArray(updates) || updates.length > parents.size) throw new PageError("Invalid ancestor list");
  const ancestors = updates.map(synthesis);
  for (const ancestor of ancestors) {
    if (!parents.delete(ancestor.category)) throw new PageError("Duplicate or unrelated ancestor");
  }
  return { ...bookmark, ...topic, summary: plain(value.summary, 2000), related: value.related, ancestors };
}

// Hash the exact input URL, not a title or a model-selected destination.
export function sourceId(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 24);
}

// Stop recursion at archive boundaries. Legacy flat archives stay at <category>/<hash>.
export async function readEntries(root: string): Promise<Entry[]> {
  const entries: Entry[] = [];
  async function archive(name: string, directory: string, id: string): Promise<void> {
    const record = join(root, directory, "record.json");
    if (!archiveId.test(id) || !(await lstat(record)).isFile()) throw new Error(`Invalid archive: ${directory}`);
    const data = JSON.parse(await readFile(record, "utf8"));
    const { url, title, sequence, importedAt } = data;
    const note = validateNote({ url, title }, data);
    if (note.category !== name || typeof url !== "string" || sourceId(url) !== id ||
        !Number.isInteger(sequence) || typeof importedAt !== "string" || typeof title !== "string") {
      throw new Error(`Inconsistent wiki record: ${record}`);
    }
    webUrl(url);
    entries.push({ ...note, sequence, importedAt, contentPath: `${directory}/content.md` });
  }

  async function visit(name: string): Promise<void> {
    const directory = posix.join("topics", name);
    for (const child of await readdir(join(root, directory), { withFileTypes: true })) {
      if (child.isSymbolicLink()) throw new Error(`Unexpected symlink in ${directory}: ${child.name}`);
      if (!child.isDirectory()) continue;
      const path = `${directory}/${child.name}`;
      if (name && child.name === "sources") {
        for (const source of await readdir(join(root, path), { withFileTypes: true })) {
          if (!source.isDirectory()) throw new Error(`Unexpected archive path: ${path}/${source.name}`);
          await archive(name, `${path}/${source.name}`, source.name);
        }
      } else if (name && !name.includes("/") && archiveId.test(child.name)) {
        await archive(name, path, child.name);
      } else {
        const next = name ? `${name}/${child.name}` : child.name;
        if (!category(next)) throw new Error(`Unexpected topic path: ${next}`);
        await visit(next);
      }
    }
  }

  if (!(await lstat(join(root, "topics"))).isDirectory()) throw new Error("Expected a real topics directory");
  await visit("");
  return entries;
}
