#!/usr/bin/env node
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readBookmarks } from "./bookmarks.js";

const help = `Usage: parse-bookmarks [options] [file.html ...]

Extract unique URLs and titles from HTML bookmark exports.

With no files, read all .html/.htm files in this project's data/ directory.
Output: URL<TAB>title, one bookmark per line, with no header.
Duplicates keep the first title in input order.

Options:
  -h, --help  Show this help
  --          Treat subsequent arguments as file paths

Examples:
  parse-bookmarks
  parse-bookmarks data/bookmarks_home.html data/bookmarks_work.html
  parse-bookmarks data/*.html
`;

async function defaultFiles(): Promise<string[]> {
  const directory = fileURLToPath(new URL("../data/", import.meta.url));
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = entries
    .filter((entry) => entry.isFile() && /\.html?$/iu.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .map((name) => join(directory, name));

  if (paths.length === 0) {
    throw new Error(`No HTML files found in "${directory}". Supply file paths explicitly.`);
  }
  return paths;
}

// Keep TSV records on one line even if an href contains literal tabs/newlines.
function field(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\t", "\\t")
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n");
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { help: { type: "boolean", short: "h" } },
    allowPositionals: true,
    strict: true,
  });

  if (values.help) {
    process.stdout.write(help);
    return;
  }

  const paths = positionals.length > 0 ? positionals : await defaultFiles();
  for (const path of paths) {
    if (!/\.html?$/iu.test(path)) throw new Error(`Expected an .html or .htm file: "${path}"`);
  }

  // Finish reading every input before printing, avoiding partial output on file errors.
  const bookmarks = await readBookmarks(paths);
  if (bookmarks.length > 0) {
    const lines = bookmarks.map(({ url, title }) => `${field(url)}\t${field(title)}`);
    process.stdout.write(lines.join("\n") + "\n");
  }
}

// Closing a downstream pipe (for example, "| head") is not a CLI failure.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  process.stderr.write(`parse-bookmarks: ${error.message}\n`);
  process.exitCode = 1;
});

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`parse-bookmarks: ${message}\n`);
  process.exitCode = 1;
});
