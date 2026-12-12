import { lookup } from "node:dns/promises";
import { mkdir, writeFile } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import type { IncomingMessage } from "node:http";
import { BlockList } from "node:net";
import { join } from "node:path";

const reserved = new BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) reserved.addSubnet(prefix, bits);
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function webUrl(value: string, base?: string): URL {
  const url = new URL(value, base);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error("Expected HTTP(S) URL without embedded credentials");
  }
  return url;
}

// A preflight for the bookmark; Crawl4AI's browser has its own DNS and redirects.
// Direct image downloads additionally pin the checked address on every hop.
export async function publicAddress(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await lookup(host, { all: true, order: "ipv4first" });
  if (!addresses[0] || addresses.some(({ address, family }) =>
    family === 4 ? reserved.check(address) : !globalV6.check(address, "ipv6"))) {
    throw new Error("Refusing non-public address");
  }
  return addresses[0];
}

const formats = new Map([
  ["image/jpeg", "jpg"], ["image/png", "png"], ["image/webp", "webp"], ["image/gif", "gif"],
  ["image/avif", "avif"], ["image/bmp", "bmp"], ["image/x-icon", "ico"], ["image/svg+xml", "svg"],
]);

async function download(url: URL, signal = AbortSignal.timeout(15_000), redirects = 0): Promise<{
  bytes: Buffer; extension: string;
}> {
  const { address, family } = await publicAddress(url);
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, {
      agent: false, signal, family, lookup: (_host, _options, done) => done(null, address, family),
    }, resolve).on("error", reject);
  });
  try {
    const status = response.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location && redirects < 4) {
      return download(webUrl(response.headers.location, url.href), signal, redirects + 1);
    }
    if (status !== 200) throw new Error(`HTTP ${status}`);
    const mime = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    const extension = formats.get(mime ?? "");
    if (!extension) throw new Error("Unsupported image type");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) throw new Error("Image exceeds 10 MiB");
      chunks.push(chunk);
    }
    if (!size) throw new Error("Empty image");
    return { bytes: Buffer.concat(chunks), extension };
  } finally {
    response.destroy();
  }
}

// Match the inline Markdown emitted by pi-crawl4ai/Trafilatura, including optional
// titles and parenthesized filenames. Do not rewrite ordinary links to the same URL.
const inlineImage = /(!\[(?:\\.|[^\]\\\n])*\]\(\s*)(<[^>\n]+>|(?:[^\s()<>]|\([^()\s]*\))+)(\s*(?:"[^"\n]*"\s*)?\))/g;

export async function archiveImages(markdown: string, page: string, directory: string,
  warn: (reason: string) => void, fetchImage = download): Promise<string> {
  const targets = new Map<string, string>();
  let result = "";
  let offset = 0;
  for (const match of markdown.matchAll(inlineImage)) {
    const target = match[2]!.replace(/^<|>$/g, "");
    if (target.startsWith("data:")) continue;
    let url: URL;
    try {
      url = webUrl(target, page);
    } catch {
      warn("Invalid image URL");
      continue;
    }
    if (!targets.has(url.href)) {
      if (targets.size >= 50) {
        warn("Reached 50-image limit");
        break;
      }
      let image;
      try {
        image = await fetchImage(url);
      } catch (error) {
        warn(`${url.hostname}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (image) {
        const path = `images/${targets.size + 1}.${image.extension}`;
        await mkdir(join(directory, "images"), { recursive: true });
        await writeFile(join(directory, path), image.bytes);
        targets.set(url.href, path);
      } else {
        targets.set(url.href, url.href);
      }
    }
    result += markdown.slice(offset, match.index) + match[1] + targets.get(url.href) + match[3];
    offset = match.index + match[0].length;
  }
  return result + markdown.slice(offset);
}
