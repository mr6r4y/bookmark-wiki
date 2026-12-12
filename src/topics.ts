import { posix } from "node:path";
import type { Bookmark } from "./bookmarks.js";

export const maxDepth = 4;
export const archiveId = /^[a-f0-9]{24}$/;
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function category(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = value.split("/");
  // Existing top-level slugs remain valid. Within a topic, never confuse a
  // child with its archive container or a legacy source directory.
  return parts.length <= maxDepth && parts.every((part, i) =>
    part.length <= 60 && slug.test(part) && (i === 0 || (part !== "sources" && !archiveId.test(part))));
}

/** All prefixes from the top-level topic to the selected category, inclusive. */
export function lineage(name: string): string[] {
  const parts = name.split("/");
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

export interface Guide {
  categories: string[];
  context: { category: string; concepts: string; overview: string }[];
}
export interface Lesson { concept: string; rule: string }
export interface Synthesis { category: string; overview: string; lessons: Lesson[] }
export interface Note extends Bookmark, Synthesis {
  summary: string;
  related: string[];
  ancestors: Synthesis[];
}
export interface Entry extends Note {
  importedAt: string;
  sequence: number;
  // Derived from the actual archive location, never supplied by the model.
  contentPath: string;
}

export function md(text: string): string {
  return text.replace(/\s+/gu, " ").replace(/[\\`*_\[\]<>#!~|]/g, "\\$&");
}

// Markdown paths are relative to the document, not the process cwd. Use POSIX
// separators even when the filesystem uses a different separator.
export class Topic {
  readonly children = new Map<string, Topic>();
  readonly related = new Set<string>();
  readonly sources: Entry[] = [];
  readonly concepts = new Map<string, Map<string, Entry[]>>();
  total = 0;
  private synthesis = "";

  constructor(readonly name: string) {}

  add(entry: Entry): void {
    this.total++;
    const direct = entry.category === this.name;
    if (direct) {
      this.sources.push(entry);
      for (const other of entry.related) this.related.add(other);
    }
    const update = direct ? entry : entry.ancestors.find(item => item.category === this.name);
    if (!update) return;
    this.synthesis = update.overview;
    for (const { concept, rule } of update.lessons) {
      const rules = this.concepts.get(concept) ?? new Map<string, Entry[]>();
      const citations = rules.get(rule) ?? [];
      if (citations.at(-1) !== entry) citations.push(entry);
      rules.set(rule, citations);
      this.concepts.set(concept, rules);
    }
  }

  get overview(): string {
    // Records without a parent synthesis can still provide a navigable overview.
    if (this.synthesis) return this.synthesis;
    return [...this.children.values()].slice(0, 4)
      .map(child => `${posix.basename(child.name)}: ${child.overview}`).join(" ").slice(0, 600);
  }

  get keywords(): string {
    return [...this.concepts.keys()].slice(0, 6).join(", ");
  }

  get sortedChildren(): Topic[] {
    return [...this.children.keys()].sort().map(key => this.children.get(key)!);
  }

  private link(path: string): string {
    return posix.relative(`topics/${this.name}`, path);
  }

  private navigation(page: "index" | "lessons"): string[] {
    const crumbs = [`[Wiki index](${this.link("index.md")})`];
    for (const parent of lineage(this.name).slice(0, -1)) {
      crumbs.push(`[${posix.basename(parent)}](${this.link(`topics/${parent}/index.md`)})`);
    }
    crumbs.push(page === "index" ? "[Rules and lessons](lessons.md)" : "[Topic index](index.md)");
    const lines = [`# ${this.name}`, "", crumbs.join(" / "), "", md(this.overview), ""];
    if (this.related.size) {
      const links = [...this.related].sort().map(other => `[${other}](${this.link(`topics/${other}/lessons.md`)})`);
      lines.push(`See also: ${links.join(" · ")}`, "");
    }
    if (this.children.size) {
      lines.push("## Subcategories", "");
      for (const child of this.sortedChildren) {
        const name = posix.basename(child.name);
        const detail = page === "index" ? ` — ${md(child.overview)}` : "";
        lines.push(`- [${name}](${name}/${page}.md) (${child.total})${detail}`);
      }
      lines.push("");
    }
    return lines;
  }

  renderIndex(): string {
    const lines = this.navigation("index");
    lines.push(`${this.total} sources in this branch, ${this.sources.length} filed here.`, "");
    for (const entry of this.sources) lines.push(`- [${md(entry.title)}](${this.link(entry.contentPath)})`);
    return lines.join("\n") + "\n";
  }

  renderLessons(): string {
    const lines = this.navigation("lessons");
    lines.push("## Rules and lessons", "");
    for (const [concept, rules] of this.concepts) {
      lines.push(`### ${md(concept)}`, "");
      for (const [rule, entries] of rules) {
        const refs = entries.map(entry => `[${entry.sequence}](${this.link(entry.contentPath)})`);
        lines.push(`- ${md(rule)} — ${refs.join(", ")}`);
      }
      lines.push("");
    }
    if (!this.concepts.size) lines.push("No rules extracted yet.", "");
    if (this.sources.length) lines.push("## Sources", "");
    for (const entry of this.sources) {
      const title = `[${md(entry.title)}](${this.link(entry.contentPath)})`;
      lines.push(`- ${entry.sequence}. ${title} · [original](<${new URL(entry.url).href}>)`, `    ${md(entry.summary)}`);
    }
    return lines.join("\n") + "\n";
  }
}
