import assert from "node:assert/strict";
import test from "node:test";
import { parseBookmarks, readBookmarks } from "../dist/bookmarks.js";

test("parses bookmark exports, nested text, entities, and mixed-case attributes", () => {
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
    <DL><p><DT><H3>Folder</H3><DL><p>
    <DT><A HREF="https://example.test/?a=1&amp;b=2" ADD_DATE="123">
      A <strong>useful</strong> &amp; caf&eacute; &#x1F680; &#39;guide&#39;
    </A></DL></DL>`;
  assert.deepEqual(parseBookmarks(html), [
    {
      url: "https://example.test/?a=1&b=2",
      title: "A useful & café 🚀 'guide'",
    },
  ]);
});

test("supports single-quoted/unquoted attributes and > inside an attribute", () => {
  const html = `<a href='https://example.test/?q=>'>One</a>
    <a href=https://other.test/>Two</a>`;
  assert.deepEqual(parseBookmarks(html), [
    { url: "https://example.test/?q=>", title: "One" },
    { url: "https://other.test/", title: "Two" },
  ]);
});

test("ignores missing/blank targets and uses the URL for an empty title", () => {
  const html = `<a>No target</a><a href="">Empty</a><a href="  ">Blank</a>
    <a href=" https://example.test/ "> \n\t </a>`;
  assert.deepEqual(parseBookmarks(html), [
    { url: "https://example.test/", title: "https://example.test/" },
  ]);
});

test("normalizes title whitespace and treats line breaks as spaces", () => {
  assert.deepEqual(
    parseBookmarks('<a href="/relative"> First<br>second\n\t third&nbsp;word </a>'),
    [{ url: "/relative", title: "First second third word" }],
  );
});

test("does not extract apparent anchors from comments or script text", () => {
  assert.deepEqual(
    parseBookmarks(`<!-- <a href="fake">Fake</a> -->
      <script>const text = '<a href="fake">Fake</a>';</script>
      <a href="mailto:hello@example.test">Email</a>`),
    [{ url: "mailto:hello@example.test", title: "Email" }],
  );
});

test("finishes an unclosed final anchor", () => {
  assert.deepEqual(parseBookmarks('<a href="https://example.test/">Unclosed'), [
    { url: "https://example.test/", title: "Unclosed" },
  ]);
});

test("returns no records when there are no links or input files", async () => {
  assert.deepEqual(parseBookmarks("<title>Not a bookmark</title>"), []);
  assert.deepEqual(await readBookmarks([]), []);
});
