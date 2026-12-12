import { Parser } from "htmlparser2";
import { PageError } from "./records.js";

/** undefined = ordinary web URL; null = YouTube, but not a single video. */
export function youtubeVideoId(url: URL): string | null | undefined {
  const host = url.hostname.replace(/\.$/, "");
  let id: string | null | undefined;
  if (/(^|\.)youtu\.be$/.test(host)) {
    id = /^\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  } else if (/(^|\.)youtube(?:-nocookie)?\.com$/.test(host)) {
    if (/^\/watch\/?$/.test(url.pathname)) id = url.searchParams.get("v");
    else id = /^\/(?:shorts|live|embed|v)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    if (id === "videoseries" || id === "live_stream") return null;
  } else {
    return undefined;
  }
  return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
}

export function watchUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${id}`;
}

interface Track { baseUrl?: string; kind?: string }
interface Player {
  videoDetails?: { videoId?: string };
  playabilityStatus?: { status?: string };
  captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: Track[] } };
}

// The player assignment can share a script with other statements. Read the
// balanced JSON object only; never execute page JavaScript or parse the description.
function playerData(html: string): Player {
  let player: Player | undefined;
  let script: string | undefined;
  const parser = new Parser({
    onopentag(name) {
      if (name === "script" && !player) script = "";
    },
    ontext(text) {
      if (script !== undefined) script += text;
    },
    onclosetag(name) {
      if (name !== "script" || script === undefined) return;
      const source = script;
      script = undefined;
      const match = /\bytInitialPlayerResponse\s*=\s*(?=\{)/.exec(source);
      if (!match) return;
      const start = match.index + match[0].length;
      let depth = 0, quoted = false;
      for (let i = start; i < source.length; i++) {
        const char = source[i];
        if (quoted && char === "\\") i++;
        else if (char === '"') quoted = !quoted;
        else if (!quoted && char === "{") depth++;
        else if (!quoted && char === "}" && --depth === 0) {
          try { player = JSON.parse(source.slice(start, i + 1)); } catch { /* not a JSON player */ }
          break;
        }
      }
    },
  });
  parser.end(html);
  if (!player) throw new PageError("YouTube did not return recognizable player data");
  return player;
}

function captionUrl(track: Track, id: string): URL | undefined {
  if (typeof track?.baseUrl !== "string") return;
  const url = URL.parse(track.baseUrl, "https://www.youtube.com");
  // Never send a request to an arbitrary URL found in the watch page.
  if (!url || url.origin !== "https://www.youtube.com" || url.username || url.password ||
      url.pathname !== "/api/timedtext" || url.searchParams.get("v") !== id) return;
  url.searchParams.set("fmt", "json3");
  return url;
}

async function readCaptions(url: URL, request: typeof fetch): Promise<string | undefined> {
  try {
    const response = await request(url, { signal: AbortSignal.timeout(15_000), redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403, 404].includes(response.status)) return;
      throw new PageError(`YouTube captions returned HTTP ${response.status}`);
    }
    const body = await response.text();
    if (!body.trim()) return;
    const { events } = JSON.parse(body);
    if (!Array.isArray(events)) throw new PageError("Unexpected YouTube caption format");
    const lines: string[] = [];
    for (const event of events) {
      if (!Array.isArray(event?.segs)) continue;
      const line = event.segs.map((part: { utf8?: unknown }) => typeof part?.utf8 === "string" ? part.utf8 : "")
        .join("").replace(/\s+/gu, " ").trim();
      if (line) lines.push(line);
    }
    return lines.join("\n") || undefined;
  } catch (error) {
    // Caption URLs may contain temporary signatures. Do not log them.
    if (error instanceof PageError) throw error;
    throw new PageError("Could not retrieve or decode YouTube captions");
  }
}

/** Use only public tracks advertised for this video. Never use the page as a fallback. */
export async function youtubeTranscript(id: string, html: string, request = fetch): Promise<string | undefined> {
  const player = playerData(html);
  const status = player.playabilityStatus?.status;
  if (status && status !== "OK") return;
  if (player.videoDetails?.videoId !== id) throw new PageError("YouTube player video ID mismatch");
  const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  if (!Array.isArray(tracks)) throw new PageError("Invalid YouTube caption tracks");
  // Prefer an authored track, then try auto-captions if the first track is empty.
  for (const automatic of [false, true]) {
    const track = tracks.find(item => (item?.kind === "asr") === automatic && captionUrl(item, id));
    if (!track) continue;
    const text = await readCaptions(captionUrl(track, id)!, request);
    if (text) return text;
  }
  return undefined;
}
