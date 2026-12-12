# bookmark-wiki

Two TypeScript CLIs: `parse-bookmarks` converts HTML exports to deduplicated
records, and `create-wiki` turns those records into a linked Markdown wiki.

## Setup

Requires Node.js 22+ and npm.

```bash
cd /w/bookmark-wiki
npm install --ignore-scripts
npm run build
```

## Create a wiki

The wiki command uses your existing global npm installation of
`@earendil-works/pi-coding-agent` (SDK 1.10.0, Node 22.19+; tested on Node 24)
and `pi-crawl4ai` (0.3.2). It needs the extension's Crawl4AI and Trafilatura
executables, and a Pi login for `openai-codex`. It reads the standard user
profile (`~/.pi/agent`, here `/root/.pi/agent`) and leaves authentication and
OAuth refresh to Pi. It does not install packages or change your model defaults.

From `/w/bookmark-wiki` after building:

```bash
npm run create-wiki -- --help
npm run create-wiki -- --input data/bookmark-data-sorted.txt --wiki-output data/wiki
```

**Start small.** The full list has thousands of URLs. To try three first, save
three records to a new file, run the command below, and inspect `data/wiki/index.md`.
The full command above will skip sources already archived in the same wiki.

```bash
head -n 3 data/bookmark-data-sorted.txt > data/wiki-sample.tsv
npm run create-wiki -- --input data/wiki-sample.tsv --wiki-output data/wiki
```

If the package binary is on your `PATH`, invoke it directly:

```bash
create-wiki --input data/bookmark-data-sorted.txt --wiki-output data/wiki
```

The input is the headerless escaped TSV described below. Each new HTTP(S) URL
is processed sequentially. For web articles, the host calls Pi’s `crawl4ai` tool with
Trafilatura, then a fresh in-memory, tool-free Pi session analyzes the text using
`openai-codex/gpt-6-luna` with low thinking. The model sees the URL, title,
page text (up to 48,000 characters, keeping the beginning and end), topic names
and a bounded selection of previous overviews. It returns structured notes, not
filesystem commands. This uses web traffic, disk space and Codex quota. Only
process material you are comfortable sending to the provider.

### YouTube transcripts

YouTube video links are processed once per **case-sensitive video ID**. Watch,
`youtu.be`, Shorts, live and embed URLs share a canonical watch link without
timestamps or tracking parameters. A URL with both a video ID and `list=` selects
only that video. Playlist pages, channels and other non-video YouTube links are
ignored before any quota check or crawl.

Crawl4AI reads the public player data to locate caption tracks. The importer
requests the transcript from YouTube, preferring human captions and falling back
to automatic captions. Only transcript text goes into `content.md` and the normal
wiki analysis. It does not archive the watch page, download video, audio or
images, or perform speech recognition. No transcript means no model prompt and
no wiki entry. A quota pause does not reset video deduplication: even a
captionless video's timestamp aliases are skipped for the rest of that pass.
A fresh pass can retry it. Archived videos are recognized across passes.

This is best-effort: YouTube can restrict caption access or change its player
format. Network or parsing errors are reported as failed rows, never replaced
with watch-page text.

### Wiki layout

```text
data/wiki/
  index.md                         # topics, counts and key concepts
  log.md                           # chronological links to archived sources
  topics/programming/
    index.md                       # branch overview and child topics
    lessons.md                     # broader rules with citations
    game-development/
      index.md                     # breadcrumbs, related topics and direct sources
      lessons.md                   # specialized rules and lessons
      sources/<url-hash>/
        content.md                 # full extraction with local image links
        content.raw.html           # raw HTML preserved by the extension
        images/                    # downloaded inline images, when present
        record.json                # provenance and validated analysis for rebuilding
```

Each bookmark has one category path, e.g. `security/embedded` or
`programming/game-development`. Pi reuses existing paths or creates new branches
up to **four levels** deep. Each segment is a lowercase ASCII kebab-case slug
of at most 60 characters. Below the first level, `sources` and 24-digit hexadecimal
archive IDs are reserved. A category may have both direct sources and children.

The same model response supplies specialized lessons and broader principles for
the parent topics. Each level has an `index.md` and a `lessons.md`; citations point
to the one archived copy of a source. The root index shows nested branches with
subtree counts. Existing flat archives at `topics/<category>/<url-hash>/` are read
in place and can coexist with new `sources/` directories. Reruns do not recategorize
previously archived URLs.

- Use an empty/new directory or an existing generated wiki, with one writer at a
  time. The CLI publishes each completed source by directory rename, then updates
  the category, its ancestors, the log and the root index. These pages are **generated**:
  edits to them are replaced on the next run. Keep separate personal notes.
- Before each unarchived bookmark (including the first), the CLI requests fresh
  quota data from ChatGPT's `/backend-api/wham/usage` endpoint using Pi OAuth,
  just like `pi-codex-usage`. If **either** reported window is **above 85%**
  (not exactly 85%), it prints the usage, scheduled reset and next input line,
  then pauses with exit code 2. A bookmark already in progress finishes normally.
  If the check fails or the response is invalid, the CLI stops with exit code 1
  rather than assume quota is available.
- **To resume after either quota stop, rerun the same command.** The CLI saves
  the next input line atomically in `.resume-<path-hash>.json` under the wiki
  root. With the same resolved input path and unchanged file contents, it starts
  at that line and checks quota again before new work. It does not wait or restart
  itself. Counts and line errors cover only the current invocation.
- Reaching the end of the file clears that input's checkpoint. Run again to
  retry failed rows and videos without captions. Changed input or a missing or
  invalid checkpoint starts a fresh scan. Every run rebuilds navigation from
  committed records and skips archived video IDs and exact web URLs, including
  their images. Changed titles do not refresh archived pages.
- Page failures are reported by line number and produce exit code 1 after the
  batch. Provider or storage failures stop the run. Checkpoints are written only
  at quota stops, so other interruptions can retry unarchived work since the last
  checkpoint. A hard interruption can leave an ignored `.pending-*` directory.
- The extension may keep a `.crawl4ai` cache. The image downloader attempts up to
  50 distinct inline Markdown image URLs per page, 10 MiB each, with a 15-second
  timeout. Missing or unsupported images produce warnings and keep remote links;
  CSS backgrounds and video are not mirrored. Image warnings alone are nonfatal.
- Use trusted input and an isolated network environment. Initial addresses and
  direct image requests are checked for private networks, but browser redirects
  and subresources are not sandboxed by this CLI. Archived HTML, SVG and Markdown
  are untrusted; do not serve the archive as a trusted site. Check generated
  lessons against their citations.

## Parse bookmarks

Run `parse-bookmarks` from the project directory. With no arguments it reads
all exports in `data/`:

```bash
npm run --silent parse-bookmarks
```

Supply multiple files, or let your shell expand a glob:

```bash
npm run --silent parse-bookmarks -- data/bookmarks_home.html data/bookmarks_work.html
npm run --silent parse-bookmarks -- data/*.html
npm run --silent parse-bookmarks -- --help
```

Save only the records (without npm's lifecycle banners):

```bash
npm run --silent parse-bookmarks -- data/*.html > bookmarks.tsv
```

If the package binary is on your `PATH`, invoke it directly:

```bash
parse-bookmarks data/*.html > bookmarks.tsv
```

Output has no header:

```text
https://example.com/	Example title
https://other.example/	Another title
```

## Behavior

- Extracts nonempty `<a href="...">` targets; titles are anchor text, not the
  document's `<title>`. It does not fetch URLs or execute HTML/scripts.
- Uses `htmlparser2`, not regular expressions, to parse HTML. HTML entities in
  URLs and titles are decoded, nested title markup is stripped, and title
  whitespace is collapsed. Empty titles fall back to the URL.
- Deduplicates exact, decoded, trimmed URL strings across **all** inputs.
  The first occurrence wins, including its title and position in the output.
  Schemes, path case, trailing slashes, query strings, and fragments are not
  rewritten: these can identify different resources.
- Preserves all link schemes and relative references. It does not validate or
  resolve URLs, extract bare URLs from prose, or extract image/script sources.
- Explicit files are read in argument order. Without arguments, `data/*.html`
  and `data/*.htm` are read in filename order, regardless of the current
  working directory. File extensions are case-insensitive.
- Inputs are UTF-8. Each file is read into memory sequentially.
- Output is `URL<TAB>title`, one record per line. Backslashes, literal tabs,
  carriage returns, and newlines in fields are escaped as `\\`, `\t`,
  `\r`, and `\n` respectively.
- Invalid options or unreadable files produce stderr diagnostics and exit code
  1, with no partial bookmark output. HTML with no links produces no output
  and succeeds. Input files are never modified.

## Verification

```bash
npm test
```

This compiles TypeScript and runs Node's built-in tests for the parser and wiki
pipeline, including malformed inputs, image rewriting, citations and resuming.
Tests use temporary synthetic data, not your bookmark exports or live services.

With the global Pi packages available, also check SDK model selection, tool
isolation and extension integration using a temporary profile, placeholder OAuth
record and stand-in crawler executables (no network or model calls):

```bash
PI_OFFLINE=1 node --test test/pi-offline.js
```
