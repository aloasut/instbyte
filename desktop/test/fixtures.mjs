/**
 * desktop/test/fixtures.mjs
 *
 * What the preview tests look at: files and notes at the edges of what the
 * app has to cope with — a 400-megapixel picture, a file whose header lies
 * about its size, a download that did not finish, text in other encodings,
 * notes with markup in them, notes far past the size a page likes to lay out.
 *
 *   makeFixtures(dir)            generate the files (python3 + Pillow, ffmpeg if present)
 *   seed(base, channel, dir)     put them all on a server
 *
 * Nothing here is large for long: the files are made when a round runs.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Generate every fixture into `dir`; returns the file names. */
export function makeFixtures(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("python3", [path.join(here, "make-fixtures.py"), dir], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  makeMedia(dir);
  return fs.readdirSync(dir).sort();
}

/** Three seconds of test footage and a tone. Skipped when there is no ffmpeg. */
function makeMedia(dir) {
  let ffmpeg;
  try {
    ffmpeg = execFileSync("which", ["ffmpeg"], { encoding: "utf8" }).trim();
  } catch {
    return;
  }
  const make = args => {
    try {
      execFileSync(ffmpeg, ["-loglevel", "error", "-y", ...args], { cwd: dir, stdio: "ignore" });
      return true;
    } catch {
      return false; // this ffmpeg lacks the encoder
    }
  };
  const source = ["-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=15"];
  const tone = ["-f", "lavfi", "-i", "sine=frequency=440:duration=3"];
  make([...source, ...tone, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "clip.mp4"]);
  make([...source, "-c:v", "libvpx-vp9", "-an", "clip.webm"]);
  make([...tone, "-c:a", "libmp3lame", "tone.mp3"]);
  make([...tone, "-c:a", "libvorbis", "song.ogg"]);

  // The right header for an .mp4, then noise: past the server's signature
  // check, and nothing a player can play.
  const clip = path.join(dir, "clip.mp4");
  if (fs.existsSync(clip)) {
    const noise = Buffer.alloc(60000);
    crypto.getRandomValues(noise);
    fs.writeFileSync(path.join(dir, "bad.mp4"), Buffer.concat([fs.readFileSync(clip).subarray(0, 2048), noise]));
  }
}

// Notes, sent the way the page sends them (JSON, so under 100 KB each).
// `__xss` is what a script that slipped through would set; the tests check
// that it never is.
export const NOTES = [
  // copied back character for character, or not at all
  { name: "entities", uploader: "eve", content: 'a &amp; b &lt; c &copy; d &#65; "q" <b>x</b> &nbsp;end' },
  // a heading makes it markdown; the HTML inside must not survive
  {
    name: "html-in-markdown",
    uploader: 'mallory<img src=x onerror="window.__xss=(window.__xss||0)+1000">',
    content: '# Plan\n\n- **today** _now_\n\n<script>window.__xss=(window.__xss||0)+1</script>\n\n'
      + '<img src=x onerror="window.__xss=(window.__xss||0)+10">\n\n'
      + '[link](javascript:window.__xss=(window.__xss||0)+100)\n\n[ok](https://example.com/)\n\n'
      + '```js\nlet x = 1;\n```',
  },
  // text that only looks like markdown: shown as typed
  { name: "paths", uploader: "alice", content: "my_folder/name_v2.py and ~/.zshrc, 2 * 3 * 4, 100%_done" },
  // the shape that made the markdown parser take seconds
  { name: "underscores-50kb", uploader: "bob", content: "x_y".repeat(25000) },
  { name: "link", uploader: "alice", content: "https://example.com/path?a=1&b=2#frag" },
  // starts with "http", is not a link
  { name: "link-injection", uploader: "eve", content: 'http://x" onmouseover="window.__xss=(window.__xss||0)+10000' },
  { name: "cjk-emoji-rtl", uploader: "中文昵称🌟", content: "中文测试 🙂👨‍👩‍👧‍👦 عربى עברית e\u0301 combining \u200b zwsp \ufeff bom" },
  { name: "control-chars", uploader: "eve", content: "line1\u0001\u0002\u001f\ttabbed\u0007\u001b[31mred\u001b[0m\r\nline3" },
  { name: "newlines", uploader: "bob", content: "l1\r\nl2\nl3\rl4\n\n\n\n\n\n\n\n\nend" },
  { name: "sql-like", uploader: "eve", content: "'); DROP TABLE items;-- \" % _ \\" },
  // for the search tests: % and _ have to mean themselves
  { name: "wildcards", uploader: "alice", content: "progress 50% done, a_b matched" },
];

// Sent from a terminal (text/plain): up to 10 MB each.
export const BIG_NOTES = [
  { name: "300kb", bytes: 300 * 1024 },
  { name: "1mb", bytes: 1024 * 1024 },
  { name: "5mb", bytes: 5 * 1024 * 1024 },
];

function logLines(bytes) {
  const line = "2026-12-11 15:04:05 INFO  request handled ok path=/api/v1/items id=42 status=200 ms=12.5\n";
  return line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
}

/** A channel, unless the server already has one by that name. */
export async function ensureChannel(base, name) {
  const res = await fetch(base + "/channels", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  return res.status;
}

/**
 * Put every fixture file and every note on the server at `base`, in
 * `channel`. Answers with what was stored and what was refused, so a round
 * can say which.
 */
export async function seed(base, channel, dir) {
  const stored = { files: [], notes: [], big: [] };
  let size = 0;

  // No directory (or none there) means notes only.
  for (const name of dir && fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    const data = fs.readFileSync(path.join(dir, name));
    const form = new FormData();
    form.append("file", new Blob([data]), name);
    form.append("channel", channel);
    form.append("uploader", "lab");
    const res = await fetch(base + "/upload", { method: "POST", body: form });
    const body = await res.json().catch(() => ({}));
    size += data.length;
    stored.files.push({ name, status: res.status, error: body.error, filePath: body.file_path, size: data.length });
  }

  for (const note of NOTES) {
    const res = await fetch(base + "/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: note.content, channel, uploader: note.uploader }),
    });
    const body = await res.json().catch(() => ({}));
    stored.notes.push({ name: note.name, status: res.status, id: body.id });
  }

  for (const note of BIG_NOTES) {
    const res = await fetch(base + "/text", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "x-channel": channel, "x-uploader": "terminal" },
      body: logLines(note.bytes),
    });
    stored.big.push({ name: note.name, status: res.status });
  }

  return { ...stored, bytes: size };
}