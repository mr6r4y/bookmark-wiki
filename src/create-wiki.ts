#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createPiAgent } from "./pi-agent.js";
import { buildWiki } from "./wiki.js";

const help = `Usage: create-wiki --input <bookmarks.tsv> --wiki-output <directory>

Build or resume a Markdown wiki using Pi, crawl4ai and openai-codex.

  --input        UTF-8 URL<TAB>title records from parse-bookmarks
  --wiki-output  Empty directory or an existing generated wiki
  -h, --help     Show this help

New bookmarks trigger web requests, image downloads and model usage.
YouTube: import transcripts once per video ID; ignore playlists and non-video links.
Pauses before a new bookmark if any Codex quota window exceeds 85% (exit 2).
`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      "wiki-output": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  if (!values.input || !values["wiki-output"]) throw new Error(help.split("\n")[0]);
  const root = resolve(values["wiki-output"]);
  const { added, skipped, failed, imageWarnings, paused } = await buildWiki({
    input: values.input, root, createAgent: createPiAgent,
  });
  console.log(`${added} added, ${skipped} skipped, ${failed} failed, ${imageWarnings} image warnings`);
  if (paused) process.exitCode = 2;
  else if (failed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`create-wiki: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
