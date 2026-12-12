# bookmark-wiki

A TypeScript CLI that extracts URLs and titles from multiple HTML bookmark
exports, removes duplicate URLs, and prints tab-separated records.

## Setup

Requires Node.js 22+ and npm.

```bash
cd /w/bookmark-wiki
npm install --ignore-scripts
npm run build
```

## Usage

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

This first compiles TypeScript, then runs Node's built-in test runner. Tests
cover HTML/entities, malformed/empty anchors, exact deduplication, record
formatting, file errors, help, and default input using the supplied exports.
Temporary fixtures are created under the OS temporary directory and removed
after testing; the supplied `data/` files are read-only.
