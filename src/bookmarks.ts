import { readFile } from "node:fs/promises";
import { Parser } from "htmlparser2";

export interface Bookmark {
  url: string;
  title: string;
}

/** Extract link targets and anchor text, not the document's <title>. */
export function parseBookmarks(html: string): Bookmark[] {
  const bookmarks: Bookmark[] = [];
  let current: { url: string; text: string[] } | undefined;

  const finish = (): void => {
    if (!current) return;

    const title = current.text.join("").replace(/\s+/gu, " ").trim();
    bookmarks.push({ url: current.url, title: title || current.url });
    current = undefined;
  };

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (name === "a") {
          // A new anchor also ends an unclosed one in a malformed export.
          finish();
          const url = attributes["href"]?.trim();
          if (url) current = { url, text: [] };
        } else if (name === "br") {
          current?.text.push(" ");
        }
      },
      ontext(text) {
        current?.text.push(text);
      },
      onclosetag(name) {
        if (name === "a") finish();
      },
      onend: finish,
    },
    { decodeEntities: true },
  );

  parser.end(html);
  return bookmarks;
}

/** Read files in argument order; the first occurrence of each URL wins. */
export async function readBookmarks(filePaths: readonly string[]): Promise<Bookmark[]> {
  const unique = new Map<string, Bookmark>();

  for (const filePath of filePaths) {
    let html: string;
    try {
      html = await readFile(filePath, "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Cannot read "${filePath}": ${reason}`, { cause: error });
    }

    for (const bookmark of parseBookmarks(html)) {
      if (!unique.has(bookmark.url)) unique.set(bookmark.url, bookmark);
    }
  }

  return [...unique.values()];
}
