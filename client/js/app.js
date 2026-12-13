const socket = io();

let currentPage = 1;
let hasMoreItems = false;
let retention = 24 * 60 * 60 * 1000; // default 24h, overwritten on init
const newItemIds = new Set();
const seenEmitted = new Set(); // item IDs this session has already emitted seen for

// BROADCAST STATE
let isBroadcasting = false;
let broadcastStream = null;
let broadcastChannel = 'general';
let broadcastOwnerToken = null; // server-issued token proving we own the broadcast
let audioCtx = null;

// WebRTC — broadcaster maintains one peer connection per viewer
// key: viewerId (socket id), value: RTCPeerConnection
const peerConnections = new Map();

// WebRTC — viewer holds a single peer connection to broadcaster
let viewerPeerConnection = null;
let broadcasterId = null;

// ICE servers for WebRTC broadcast. Starts with the Google STUN default so
// broadcast works even if /info can't be reached; init() overrides this with
// the server-configured list (which may be [] for pure-LAN / air-gapped use).
let STUN_SERVERS = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' }
    ]
};

const seenObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        const id = parseInt(entry.target.dataset.itemId);
        if (!id || seenEmitted.has(id)) return;

        // wait 1 second of visibility before counting as seen
        const timer = setTimeout(() => {
            if (seenEmitted.has(id)) return;
            seenEmitted.add(id);
            socket.emit("seen", { id, name: uploader });
            seenObserver.unobserve(entry.target); // done with this element
        }, 1000);

        // if element leaves viewport before 1s, cancel
        entry.target._seenTimer = timer;
    });

    // cancel timers for elements that left viewport
    entries.forEach(entry => {
        if (entry.isIntersecting) return;
        if (entry.target._seenTimer) {
            clearTimeout(entry.target._seenTimer);
            entry.target._seenTimer = null;
        }
    });
}, { threshold: 0.5 }); // at least 50% of item must be visible

// ========================
// THEME MANAGEMENT (FIXED)
// ========================
const THEME_KEY = "instbyte_theme";
const mq = window.matchMedia("(prefers-color-scheme: dark)");

function getStoredTheme() {
    return localStorage.getItem(THEME_KEY) || "auto";
}

function applyTheme(theme) {
    const root = document.documentElement;

    // Apply attribute EXACTLY
    if (theme === "dark") {
        root.setAttribute("data-theme", "dark");
    } else if (theme === "light") {
        root.setAttribute("data-theme", "light");
    } else {
        root.removeAttribute("data-theme"); // auto
    }

    // The icon is the theme a press leads to.
    setThemeIcon(theme === "dark" ? "sun" : theme === "light" ? "moon" : mq.matches ? "sun" : "moon");
}

// A Lucide icon in a button, drawn at once: for the icons that change while
// the page runs.
function setIcon(button, name) {
    button.innerHTML = `<i data-lucide="${name}"></i>`;
    if (typeof lucide !== "undefined") lucide.createIcons({ nodes: [button] });
}

// The theme button's icon, drawn at once: the theme is first applied while
// the page is still being read.
function setThemeIcon(name) {
    const btn = document.getElementById("themeToggle");
    if (btn) setIcon(btn, name);
}

/* ── Inside the desktop app ─────────────────────────────────────
   The desktop app shows this page in a window of its own. It is the same page
   every other device gets, with no bridge into the app (it is served to the
   whole network), so what it may ask of the shell is a link, `instbyte://...`:
   the shell answers it and never lets it navigate. The shell says that it is
   there before the page is read. */
const inDesktop = !!window.__INSTBYTE_DESKTOP__;
if (inDesktop) document.documentElement.classList.add("in-desktop");

/** Ask the desktop app for something: its settings, or this page in a browser. */
function appLink(request) {
    location.href = `instbyte://${request}`;
}

function cycleTheme() {
    const current = getStoredTheme();

    let next;
    if (current === "dark") next = "light";
    else if (current === "light") next = "dark";
    else next = "dark"; // auto → dark first

    localStorage.setItem(THEME_KEY, next);
    applyTheme(next);
}

// INITIAL LOAD
applyTheme(getStoredTheme());

// OS change listener (only when auto)
mq.addEventListener("change", () => {
    if (getStoredTheme() === "auto") {
        applyTheme("auto");
    }
});

async function applyBranding() {
    try {
        const res = await fetch("/branding");
        const b = await res.json();

        // Update page title and app name
        document.title = b.appName;
        const nameEl = document.getElementById("appName");
        if (nameEl) nameEl.innerText = b.appName;

        // Update logo src to dynamic route
        const logoEl = document.getElementById("appLogo");
        if (logoEl) logoEl.src = "/logo-dynamic.png";

        // Inject CSS variables
        const p = b.palette;
        const root = document.documentElement;
        root.style.setProperty("--color-primary", p.primary);
        root.style.setProperty("--color-primary-hover", p.primaryHover);
        root.style.setProperty("--color-primary-light", p.primaryLight);
        root.style.setProperty("--color-primary-dark", p.primaryDark);
        root.style.setProperty("--color-on-primary", p.onPrimary);
        root.style.setProperty("--color-secondary", p.secondary);
        root.style.setProperty("--color-secondary-hover", p.secondaryHover);
        root.style.setProperty("--color-secondary-light", p.secondaryLight);
        root.style.setProperty("--color-on-secondary", p.onSecondary);

        const themeMeta = document.getElementById('themeColorMeta');
        if (themeMeta) themeMeta.setAttribute('content', p.primary);

    } catch (e) {
        // Branding failed — default styles remain, no crash
    }
}

function formatSize(bytes) {
    if (!bytes) return "";
    if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + " GB";
    if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + " MB";
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " KB";
    return bytes + " B";
}

function getExpiryBadge(createdAt) {
    // if retention is null ("never"), nothing expires
    if (retention === null) return "";
    if (!Number.isFinite(createdAt)) return "";

    const expiresAt = createdAt + retention;
    const remaining = expiresAt - Date.now();
    const THREE_HOURS = 3 * 60 * 60 * 1000;

    if (remaining > THREE_HOURS) return "";
    if (remaining <= 0) return `<span class="expiry-badge expiry-gone">expired</span>`;

    const m = Math.floor(remaining / 60000);
    const h = Math.floor(m / 60);
    const label = h > 0 ? `${h}h ${m % 60}m` : `${m}m`;

    return `<span class="expiry-badge">⏱ ${label}</span>`;
}

function escapeHtml(str) {
    if (!str) return "";
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function playChime() {
    try {
        const ctx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();

        const gain = ctx.createGain();
        gain.connect(ctx.destination);
        gain.gain.setValueAtTime(0, ctx.currentTime);
        gain.gain.linearRampToValueAtTime(0.15, ctx.currentTime + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.6);

        const osc1 = ctx.createOscillator();
        osc1.type = "sine";
        osc1.frequency.setValueAtTime(880, ctx.currentTime);
        osc1.frequency.exponentialRampToValueAtTime(1100, ctx.currentTime + 0.1);
        osc1.connect(gain);
        osc1.start(ctx.currentTime);
        osc1.stop(ctx.currentTime + 0.6);

        const osc2 = ctx.createOscillator();
        osc2.type = "sine";
        osc2.frequency.setValueAtTime(1320, ctx.currentTime + 0.08);
        osc2.frequency.exponentialRampToValueAtTime(1760, ctx.currentTime + 0.2);
        osc2.connect(gain);
        osc2.start(ctx.currentTime + 0.08);
        osc2.stop(ctx.currentTime + 0.6);

    } catch (e) {
        // audio not supported or blocked — fail silently
    }
}

function getSizeTag(bytes) {
    if (!bytes) return "";
    const mb = bytes / (1024 * 1024);
    if (mb > 1024) return "danger-dark";
    if (mb > 500) return "danger-light";
    if (mb > 100) return "warn";
    return "";
}

// Configure marked
marked.setOptions({
    breaks: true,
    gfm: true
});

// Inside a note, a link opens beside the app — never in place of it — and
// a picture is not decoded until it scrolls into view.
if (typeof DOMPurify === "function") {
    DOMPurify.addHook("afterSanitizeAttributes", node => {
        if (node.tagName === "A") {
            node.setAttribute("target", "_blank");
            node.setAttribute("rel", "noopener noreferrer");
        } else if (node.tagName === "IMG") {
            node.setAttribute("loading", "lazy");
            node.setAttribute("decoding", "async");
        }
    });
}


// Markdown is only parsed for prose-sized notes. marked's running time grows
// with the square of the length on some inputs — a 100 KB run of "x_y" takes
// seconds, and the whole page waits for it — so anything longer is text.
const MAX_MARKDOWN_CHARS = 20000;

// Text this large is not laid out unasked: a multi-megabyte log costs real
// time to break into lines. The item offers to show it instead.
const MAX_INLINE_TEXT_CHARS = 200000;

// What makes a note markdown rather than text that merely contains an
// asterisk or an underscore — a path such as my_folder/name_v2.py is text.
// The bounded repeats keep each test close to linear in the length.
function looksLikeMarkdown(text) {
    if (text.length > MAX_MARKDOWN_CHARS) return false;
    return /^(?:```|#{1,6} |(?:[-*+] |\d+\. )\S|> )/m.test(text)  // fence, heading, list, quote
        || /\[[^\]\n]{1,300}\]\([^)\s]{1,2000}\)/.test(text)      // link
        || /`[^`\n]{1,2000}`/.test(text)                          // inline code
        || /\*{1,2}[^*\s][^*\n]{0,2000}\*{1,2}/.test(text)        // bold, italic
        || /~~[^~\s][^~\n]{0,2000}~~/.test(text)                  // strikethrough
        || /(^|[\s(])_[^_\s][^_\n]{0,2000}_(?!\w)/m.test(text);   // italic
}

// How a text item is shown. Returns an element, never an HTML string, so
// that what someone typed cannot become markup on the way in.
function renderText(text) {
    if (typeof text !== "string") text = text == null ? "" : String(text);

    if (looksLikeMarkdown(text) && typeof DOMPurify === "function") {
        const body = document.createElement("div");
        body.className = "markdown-body";
        // `breaks`: a line someone ended stays ended — a note reads as it was
        // typed, not reflowed into a paragraph. marked passes raw HTML
        // through; only what DOMPurify keeps is shown.
        body.innerHTML = DOMPurify.sanitize(marked.parse(text, { breaks: true }), { USE_PROFILES: { html: true } });
        body.querySelectorAll("pre code").forEach(el => {
            const explicit = /language-\w+/.test(el.className);
            hljs.highlightElement(el);
            addCodeBadge(el, explicit);
        });
        return body;
    }

    if (text.length > MAX_INLINE_TEXT_CHARS) return largeTextNotice(text);
    return plainText(text);
}

// The text itself, in one text node: newlines and entities such as &amp;
// survive because nothing is parsed. A line break written as a bare CR —
// what some terminals and old Macs send — is shown as the line break it
// was meant as: browsers draw a CR on its own as a space. CRLF and LF are
// left as they are.
function plainText(text) {
    text = text.replace(/\r(?!\n)/g, "\n");
    const body = document.createElement("div");
    body.className = "item-text";
    body.textContent = text;
    return body;
}

// The one line a folded item shows: the first line that says something, with
// the markup of a note taken out — "# Plan" reads "Plan". Bounded, and cut to
// a manageable length first: this runs for every item of a long list.
function firstLine(text) {
    let line = "";
    let fenced = false;
    for (const raw of String(text).split(/\r\n|\r|\n/).slice(0, 60)) {
        const trimmed = raw.trim();
        if (/^(```|~~~)/.test(trimmed)) {
            fenced = !fenced;
            continue;
        }
        if (trimmed) {
            line = fenced ? trimmed : trimmed.replace(/^.{0,3}(#{1,6}\s+|>\s*|[-*+]\s+|\d{1,4}[.)]\s+)/, "");
            break;
        }
    }
    return line.slice(0, 600)
        .replace(/\[([^\]\n]{1,300})\]\([^)\s]{1,300}\)/g, "$1")
        .replace(/(\*\*|__|~~)(.{1,300}?)\1/g, "$2")
        .replace(/`([^`\n]{1,300})`/g, "$1")
        .replace(/(^|[\s(])\*([^*\s]{1,300}?)\*(?!\w)/g, "$1$2")
        .replace(/(^|[\s(])_([^_\s]{1,300}?)_(?!\w)/g, "$1$2")
        .trim();
}

/* ── Days ──────────────────────────────────────────────────────
   The timeline buckets by day, on the clock of the machine the server runs
   on; the page reads those days as what they are, dates. */

// "2026-12-11" for a time, on this machine's clock.
function dayKey(ts) {
    const date = new Date(ts);
    if (isNaN(date.getTime())) return "";
    return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
}

function dayDate(day) {
    const [year, month, date] = String(day).split("-").map(Number);
    return new Date(year, month - 1, date);
}

// "Today", "Yesterday", or "Wed 10".
function dayLabel(day) {
    const date = dayDate(day);
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (date.toDateString() === now.toDateString()) return "Today";
    if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
    return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
}

// "Wed, Dec 10, 2026".
function longDay(day) {
    return dayDate(day).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

// "December 2026".
function monthLabel(day) {
    return dayDate(day).toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

// When an item came: the time on a day that is on show whole — today, or one
// picked on the timeline — and otherwise its day, written short: the column
// has to hold it beside a pin, in every language.
function shortWhen(ts) {
    const date = new Date(ts);
    if (isNaN(date.getTime())) return "";
    const today = date.toDateString() === new Date().toDateString();
    return today || view.mode === "day"
        ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
        : date.toLocaleDateString(undefined, { month: "numeric", day: "numeric" });
}
function largeTextNotice(text) {
    const box = document.createElement("div");
    box.className = "item-text-large";
    box.append(`A large note (${formatSize(new Blob([text]).size)} of text). `);

    const show = document.createElement("button");
    show.className = "item-text-expand-btn";
    show.style.display = "inline";
    show.textContent = "Show it";
    show.onclick = () => box.replaceWith(plainText(text));
    box.append(show);
    return box;
}

// A note that is just a web address is shown as the link itself.
function isLink(text) {
    return /^https?:\/\/\S+$/i.test(text);
}

// A line at the bottom of the window for things that did not go as planned.
function notice(message, ms = 5000) {
    let toast = document.querySelector(".notice-toast");
    if (!toast) {
        toast = document.createElement("div");
        toast.className = "notice-toast";
        document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.remove("show");
    void toast.offsetWidth; // restart the transition
    toast.classList.add("show");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove("show"), ms);
}

/* ── Asking in the page ─────────────────────────────────────────
   `prompt`, `confirm` and `alert` cannot be used here. Inside the desktop app
   its webview shows no panels for them: a prompt answers null at once — which
   is why "+" did nothing for a channel there — an alert is dropped, and a
   confirm hands back a promise, which is always truthy, so nothing was ever
   really confirmed. These ask in the page itself, the same everywhere. */

let dialogTurn = Promise.resolve();

const dialogOpen = () => !!document.querySelector(".modal-overlay");

/** One question at a time; a second one waits for the first to be answered.
 *  Resolves to the text typed, or null when cancelled — for a question with
 *  no text field, to true or false. */
function openDialog({ title, message = "", value, placeholder = "", maxLength = 200, ok = "OK", cancel = "Cancel", danger = false }) {
    const asks = typeof value === "string";
    const fallback = asks ? null : false;

    const answer = dialogTurn.then(() => new Promise(resolve => {
        const overlay = document.createElement("div");
        overlay.className = "modal-overlay";
        const box = document.createElement("div");
        box.className = "modal";
        box.setAttribute("role", "dialog");
        box.setAttribute("aria-modal", "true");

        function onKey(e) {
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                close(fallback);
            } else if (e.key === "Enter" && !e.shiftKey) {
                // An input method owns the Enter that confirms what was typed.
                if (e.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                e.stopPropagation();
                close(asks ? field.value : true);
            }
        }
        const close = result => {
            document.removeEventListener("keydown", onKey, true);
            overlay.remove();
            resolve(result);
        };

        const heading = document.createElement("div");
        heading.className = "modal-title";
        heading.textContent = title;
        box.appendChild(heading);

        if (message) {
            const text = document.createElement("div");
            text.className = "modal-message";
            text.textContent = message;
            box.appendChild(text);
        }

        let field = null;
        if (asks) {
            field = document.createElement("input");
            field.type = "text";
            field.className = "modal-input";
            field.value = value;
            field.placeholder = placeholder;
            field.maxLength = maxLength;
            field.autocomplete = "off";
            field.spellcheck = false;
            box.appendChild(field);
        }

        const actions = document.createElement("div");
        actions.className = "modal-actions";
        if (cancel) {
            const no = document.createElement("button");
            no.type = "button";
            no.className = "modal-btn";
            no.textContent = cancel;
            no.onclick = () => close(fallback);
            actions.appendChild(no);
        }
        const yes = document.createElement("button");
        yes.type = "button";
        yes.className = "modal-btn modal-ok" + (danger ? " modal-danger" : "");
        yes.textContent = ok;
        yes.onclick = () => close(asks ? field.value : true);
        actions.appendChild(yes);
        box.appendChild(actions);

        // A click on the dimmed page around the box is a Cancel.
        overlay.addEventListener("mousedown", e => { if (e.target === overlay) close(fallback); });
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        document.addEventListener("keydown", onKey, true);
        if (field) {
            field.focus();
            field.select();
        } else {
            yes.focus();
        }
    }));

    dialogTurn = answer.catch(() => {});
    return answer;
}

/** A text; null when cancelled. */
const askText = options => openDialog({ value: "", ...options, cancel: options.cancel === undefined ? "Cancel" : options.cancel });
/** A yes or a no. */
const askConfirm = options => openDialog({ ...options, danger: !!options.danger });
/** Something to be read before going on. */
const say = (message, title = "Instbyte") => openDialog({ title, message, cancel: null });

// What the server said no with, whatever shape it came in.
async function serverSays(res) {
    const err = await res.json().catch(() => null);
    return (err && typeof err.error === "string" && err.error) || `The server said no (${res.status}).`;
}const TEXT_EXTENSIONS = [
    'txt', 'md', 'js', 'ts', 'jsx', 'tsx', 'json', 'json5',
    'css', 'html', 'htm', 'xml', 'svg', 'sh', 'bash', 'zsh',
    'py', 'rb', 'php', 'java', 'c', 'cpp', 'h', 'cs', 'go',
    'rs', 'swift', 'kt', 'yaml', 'yml', 'toml', 'ini', 'env',
    'gitignore', 'dockerfile', 'sql', 'csv', 'log'
];

const MAX_TEXT_PREVIEW_BYTES = 50 * 1024; // 50KB — beyond this we warn
const MAX_TEXT_LINES = 200;

function getPreviewType(filename) {
    if (!filename) return "none";
    const ext = filename.split(".").pop().toLowerCase();
    if (/^(jpg|jpeg|png|gif|webp|bmp|svg)$/.test(ext)) return "image";
    if (/^(mp4|webm|ogg|mov)$/.test(ext)) return "video";
    if (/^(mp3|wav|ogg|m4a|flac|aac)$/.test(ext)) return "audio";
    if (ext === "pdf") return "pdf";
    if (TEXT_EXTENSIONS.includes(ext)) return "text";
    return "none";
}

function getLanguage(filename) {
    const ext = filename.split(".").pop().toLowerCase();
    const map = {
        js: "javascript", ts: "typescript", jsx: "javascript",
        tsx: "typescript", py: "python", rb: "ruby", php: "php",
        java: "java", c: "c", cpp: "cpp", h: "c", cs: "csharp",
        go: "go", rs: "rust", swift: "swift", kt: "kotlin",
        html: "html", htm: "html", css: "css", json: "json",
        json5: "json", xml: "xml", svg: "xml", sh: "bash",
        bash: "bash", zsh: "bash", yaml: "yaml", yml: "yaml",
        toml: "toml", sql: "sql", md: "markdown", csv: "plaintext",
        txt: "plaintext", log: "plaintext", env: "plaintext",
        dockerfile: "dockerfile"
    };
    return map[ext] || "plaintext";
}

// Human-readable labels for the languages highlight.js can resolve. Anything
// not listed falls back to a capitalised form of the language id.
const CODE_LANG_LABELS = {
    javascript: "JavaScript", typescript: "TypeScript", python: "Python",
    ruby: "Ruby", php: "PHP", java: "Java", c: "C", cpp: "C++",
    csharp: "C#", go: "Go", rust: "Rust", swift: "Swift", kotlin: "Kotlin",
    html: "HTML", xml: "XML", css: "CSS", scss: "SCSS", json: "JSON",
    yaml: "YAML", toml: "TOML", ini: "INI", bash: "Bash", shell: "Shell",
    powershell: "PowerShell", sql: "SQL", markdown: "Markdown",
    dockerfile: "Dockerfile", makefile: "Makefile", diff: "Diff",
    graphql: "GraphQL", lua: "Lua", perl: "Perl", scala: "Scala",
    objectivec: "Objective-C", dart: "Dart"
};

// Minimum highlight.js relevance for an AUTO-DETECTED block to earn a badge.
// Auto-detection on short snippets is noisy, and a wrong label is worse than
// none — so we stay conservative. Explicitly-declared languages skip this gate.
const MIN_BADGE_RELEVANCE = 5;

// Decide the language-badge label for a highlighted code block.
//   language / relevance — from highlight.js's result on the element
//   explicit — the language was declared (```lang fence or known file
//     extension), so we trust it and skip the confidence gate
// Returns "" when no badge should be shown (unknown / plaintext / low-confidence).
function codeBadgeLabel(language, relevance, explicit) {
    if (!language) return "";
    const lang = String(language).toLowerCase();
    if (lang === "plaintext" || lang === "plain" || lang === "text") return "";
    if (!explicit && (typeof relevance !== "number" || relevance < MIN_BADGE_RELEVANCE)) return "";
    if (lang in CODE_LANG_LABELS) return CODE_LANG_LABELS[lang];
    return lang.charAt(0).toUpperCase() + lang.slice(1);
}

// Attach a subtle language badge to a <code> block hljs just highlighted.
// `explicit` says whether the language was declared rather than auto-detected.
function addCodeBadge(codeEl, explicit) {
    const result = codeEl.result || {};
    const label = codeBadgeLabel(result.language, result.relevance, explicit);
    if (!label) return;
    const pre = codeEl.parentElement;
    if (!pre || pre.tagName !== "PRE" || pre.querySelector(".code-lang-badge")) return;
    pre.classList.add("has-lang-badge");
    const badge = document.createElement("span");
    badge.className = "code-lang-badge";
    badge.textContent = label;
    pre.appendChild(badge);
}

let openPreviewId = null;

// WebKit and Chromium both show a PDF in an embedded viewer that holds the
// document in memory; a very large one is offered for download instead.
const MAX_PDF_PREVIEW_BYTES = 100 * 1024 * 1024;

// highlight.js walks the text line by line, and one very long line — a
// minified script — keeps it busy for seconds. Past these a file is shown
// plain rather than highlighted.
const MAX_HIGHLIGHT_CHARS = 30000;
const MAX_HIGHLIGHT_LINE = 1500;

// Why a file is not shown, with the way to get at it anyway.
function cannotPreview(message, url) {
    const box = document.createElement("div");
    box.className = "preview-error";
    box.append(message + " ");
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open or download it here";
    box.appendChild(link);
    return box;
}

// A player for a video or audio file. A file this browser has no decoder for
// — an .ogg video in Safari, say — raises an error on its source; say so
// instead of showing a player that does nothing.
function mediaPlayer(kind, url) {
    const player = document.createElement(kind);
    player.controls = true;
    player.preload = "metadata";
    const source = document.createElement("source");
    source.src = url;
    player.appendChild(source);
    player.appendChild(document.createTextNode(`Your browser doesn't support ${kind} preview.`));

    const fallback = () => {
        if (player.dataset.failed) return;
        player.dataset.failed = "1";
        player.replaceWith(cannotPreview(`This browser cannot play this ${kind}.`, url));
    };
    player.onerror = fallback;
    source.onerror = fallback;
    return player;
}

async function pdfViewer(url) {
    try {
        const res = await fetch(url, { method: "HEAD" });
        const size = Number(res.headers.get("content-length"));
        if (res.ok && size > MAX_PDF_PREVIEW_BYTES) {
            return cannotPreview("This PDF is too large to open here.", url);
        }
    } catch (e) { /* size unknown — let the viewer try */ }

    const embed = document.createElement("embed");
    embed.src = url;
    embed.type = "application/pdf";
    return embed;
}

// Text files arrive as bytes. Most are UTF-8; a byte-order mark says
// otherwise, and bytes that are not valid UTF-8 but pair up the way Chinese
// encodings do are read as GBK — the default of older Windows editors.
function decodeText(buffer) {
    const bytes = new Uint8Array(buffer);
    const mark = bytes[0] << 8 | bytes[1];
    if (mark === 0xfffe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
    if (mark === 0xfeff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));

    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch (e) {
        // not UTF-8
    }

    if (isGBK(bytes)) {
        try { return new TextDecoder("gb18030").decode(buffer); } catch (e) { /* label unsupported */ }
    }
    try { return new TextDecoder("windows-1252").decode(buffer); } catch (e) { /* label unsupported */ }
    return new TextDecoder("utf-8").decode(buffer);
}

// GBK (and GB18030, GB2312) write a Chinese character as a lead byte
// 0x81–0xFE followed by a trail byte 0x40–0xFE. Text in a Western encoding
// leaves most of its high bytes unpaired.
function isGBK(bytes) {
    let pairs = 0;
    let singles = 0;
    for (let i = 0; i < bytes.length; i++) {
        const lead = bytes[i];
        if (lead < 0x81) continue; // ASCII — nothing to decide
        const trail = bytes[i + 1] || 0;
        if (lead <= 0xfe && trail >= 0x40 && trail !== 0x7f && trail <= 0xfe) {
            pairs++;
            i++;
        } else {
            singles++;
        }
    }
    return pairs > 0 && singles <= pairs * 0.1;
}

async function togglePreview(id, url) {
    const panel = document.getElementById("preview-" + id);
    const btn = document.getElementById("prevbtn-" + id);
    if (!panel || !btn) return;

    const isOpen = panel.classList.contains("open");

    // Close any other open preview first
    if (openPreviewId && openPreviewId !== id) {
        const otherPanel = document.getElementById("preview-" + openPreviewId);
        const otherBtn = document.getElementById("prevbtn-" + openPreviewId);
        if (otherPanel) otherPanel.classList.remove("open");
        if (otherBtn) otherBtn.classList.remove("preview-active");
    }

    if (isOpen) {
        panel.classList.remove("open");
        btn.classList.remove("preview-active");
        openPreviewId = null;
        return;
    }

    // Open this one
    panel.classList.add("open");
    btn.classList.add("preview-active");
    openPreviewId = id;

    // Only build content once
    if (panel.dataset.loaded) return;
    panel.dataset.loaded = "true";

    // `url` already carries the extension, so it answers "what kind of file"
    const type = getPreviewType(url);

    if (type === "image") {
        panel.appendChild(picture(url, url, true));

    } else if (type === "video" || type === "audio") {
        panel.appendChild(mediaPlayer(type, url));

    } else if (type === "pdf") {
        panel.appendChild(await pdfViewer(url));

    } else if (type === "text") {
        panel.innerHTML = `<div class="preview-loading">Loading...</div>`;

        try {
            const res = await fetch(url);
            if (!res.ok) throw new Error("Failed to load");

            const contentLength = res.headers.get("content-length");
            if (contentLength && parseInt(contentLength) > MAX_TEXT_PREVIEW_BYTES) {
                panel.innerHTML = `
              <div class="preview-error">
                File is too large to preview (${formatSize(parseInt(contentLength))}).
                <a href="${url}" target="_blank" rel="noopener noreferrer">Open in new tab</a>
              </div>`;
                return;
            }

            const text = decodeText(await res.arrayBuffer());
            const ext = url.split(".").pop().toLowerCase();

            // A binary file with a text extension.
            if (text.includes("\u0000")) {
                panel.innerHTML = "";
                panel.appendChild(cannotPreview("This is not a text file.", url));
                return;
            }

            // markdown files — rendered as HTML, not syntax-highlighted raw
            // text. Past the markdown size limit they are shown as text.
            if (ext === "md" && text.length <= MAX_MARKDOWN_CHARS && typeof DOMPurify === "function") {
                const wrap = document.createElement("div");
                wrap.className = "markdown-body markdown-preview";
                wrap.innerHTML = DOMPurify.sanitize(marked.parse(text), { USE_PROFILES: { html: true } });

                // syntax highlight any code blocks inside
                wrap.querySelectorAll("pre code").forEach(el => {
                    const explicit = /language-\w+/.test(el.className);
                    hljs.highlightElement(el);
                    addCodeBadge(el, explicit);
                });

                panel.innerHTML = "";
                panel.appendChild(wrap);
                return;
            }

            // all other text files — syntax highlighted raw view
            const lines = text.split("\n");
            const truncated = lines.length > MAX_TEXT_LINES;
            const preview = truncated
                ? lines.slice(0, MAX_TEXT_LINES).join("\n")
                : text;

            const lang = getLanguage(url);
            const code = document.createElement("code");
            code.className = `language-${lang}`;
            code.textContent = preview;

            const pre = document.createElement("pre");
            pre.appendChild(code);

            const shownLines = truncated ? lines.slice(0, MAX_TEXT_LINES) : lines;
            if (preview.length <= MAX_HIGHLIGHT_CHARS && shownLines.every(line => line.length <= MAX_HIGHLIGHT_LINE)) {
                hljs.highlightElement(code);
                addCodeBadge(code, lang !== "plaintext"); // ext-derived language is explicit
            }

            panel.innerHTML = "";
            panel.appendChild(pre);

            if (truncated) {
                const note = document.createElement("div");
                note.className = "preview-truncated";
                note.innerHTML = `Showing first ${MAX_TEXT_LINES} of ${lines.length} lines. <a href="${url}" target="_blank" rel="noopener noreferrer">View full file</a>`;
                panel.appendChild(note);
            }

        } catch (err) {
            panel.innerHTML = "";
            panel.appendChild(cannotPreview("Could not load this preview.", url));
        }
    }
}
function safeCreateIcons(container) {
    if (typeof lucide === "undefined") return;
    requestAnimationFrame(() => {
        if (container) {
            lucide.createIcons({ nodes: [container] });
        } else {
            lucide.createIcons();
        }
    });
}

// Copy without the Clipboard API. On http://<lan address> — every visitor who
// is not on the machine running the server — the page is not a secure
// context and navigator.clipboard does not exist. This older call only works
// inside the click itself, so it is made from the handler.
function legacyCopy(text) {
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    document.body.appendChild(field);
    field.select();
    field.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { /* not permitted here */ }
    field.remove();
    return ok;
}

function handleRowClick(el, type, value) {
    if (type !== "text") {
        const a = document.createElement("a");
        a.href = value;
        a.download = el._name || "";
        a.click();
        return;
    }

    const copied = ok => {
        if (ok) {
            el.classList.add("flash");
            setTimeout(() => el.classList.remove("flash"), 800);
        } else {
            notice("Copying is blocked by this browser — select the text instead.");
        }
    };
    if (window.isSecureContext && navigator.clipboard) {
        navigator.clipboard.writeText(value).then(() => copied(true), () => copied(legacyCopy(value)));
    } else {
        copied(legacyCopy(value));
    }
}

document.getElementById("items").addEventListener("click", e => {
    // Preview buttons carry their target in data attributes — a file name is
    // not safe to splice into an inline onclick string.
    const previewBtn = e.target.closest("[data-preview-id]");
    if (previewBtn) {
        togglePreview(Number(previewBtn.dataset.previewId), previewBtn.dataset.previewUrl);
        return;
    }

    // Copy, without unfolding first.
    const copyBtn = e.target.closest("[data-copy]");
    if (copyBtn) {
        const left = copyBtn.closest(".item").querySelector(".left");
        handleRowClick(left, "text", left._value);
        return;
    }

    // A link or a button inside the item does its own thing; the click is not
    // also an unfold or a copy.
    if (e.target.closest("a, button, input, textarea, .file-block, .edit-box")) return;

    const item = e.target.closest(".item");
    if (!item) return;

    if (item.classList.contains("expanded")) {
        // The whole of a text item, once it is unfolded: a click on it copies
        // it — unless a part of it is being selected.
        const left = item.querySelector(".left");
        if (e.target.closest(".left") && left && left.dataset.type === "text" && !String(window.getSelection()).trim()) {
            handleRowClick(left, "text", left._value);
        }
        return;
    }

    if (e.target.closest(".left")) expandItem(item);
});

// ⌘C or Ctrl+C with nothing selected copies the item that is unfolded — the
// whole note, as its Copy button does. Not while the keyboard is in a field
// of its own: a copy there is about that field, even when it selects nothing.
document.addEventListener("copy", e => {
    if (String(window.getSelection()).trim()) return;
    const field = document.activeElement;
    if (field && (field.tagName === "INPUT" || field.tagName === "TEXTAREA")) return;

    const open = document.querySelector(".item.expanded");
    const left = open && open.querySelector(".left");
    if (!left || left.dataset.type !== "text") return;

    e.clipboardData.setData("text/plain", left._value);
    e.preventDefault();
    left.classList.add("flash");
    setTimeout(() => left.classList.remove("flash"), 800);
});

// A row that has the keyboard's focus unfolds on Enter or Space.
document.getElementById("items").addEventListener("keydown", e => {
    if ((e.key === "Enter" || e.key === " ") && e.target.classList && e.target.classList.contains("item")) {
        e.preventDefault();
        if (e.target.classList.contains("expanded")) collapseItem(e.target);
        else expandItem(e.target);
    }
});

// A picture inside a note that cannot load — a link that is no longer there,
// or markup that was stripped down to its src — is left out rather than shown
// as a broken-image icon. `error` does not bubble, so it is caught on the way down.
document.getElementById("items").addEventListener("error", event => {
    if (event.target.tagName === "IMG") event.target.classList.add("img-broken");
}, true);
let openDropdown = null;

// A row's "more" menu, closed wherever it is asked to be — and the row told,
// so that its buttons do not fade while its menu is open.
function closeMoreMenu() {
    if (!openDropdown) return;
    openDropdown.classList.remove("open");
    const row = openDropdown.closest(".item");
    if (row) row.classList.remove("menu-open");
    openDropdown = null;
}


function toggleMoveDropdown(e, id, currentChannel) {
    e.stopPropagation();

    // close any open one first
    if (openDropdown && openDropdown !== e.currentTarget.nextElementSibling) {
        openDropdown.classList.remove("open");
    }

    const dropdown = e.currentTarget.nextElementSibling;
    const isOpen = dropdown.classList.contains("open");

    if (isOpen) {
        dropdown.classList.remove("open");
        openDropdown = null;
        return;
    }

    // build channel list fresh each time (channels may have changed)
    const others = channels.filter(c => c.name !== currentChannel);
    dropdown.innerHTML = `<div class="dropdown-label">Move to</div>`;

    others.forEach(ch => {
        const btn = document.createElement("button");
        btn.innerText = ch.name;
        btn.onclick = (ev) => {
            ev.stopPropagation();
            moveItem(id, ch.name);
            dropdown.classList.remove("open");
            openDropdown = null;
        };
        dropdown.appendChild(btn);
    });

    dropdown.classList.add("open");
    openDropdown = dropdown;
    if (window.innerWidth <= 640) openBottomSheet(dropdown);
}

function toggleMoreMenu(e, id, currentChannel) {
    e.stopPropagation();

    const moreDropdown = e.currentTarget.nextElementSibling;
    const isOpen = moreDropdown.classList.contains("open");

    // only one is open at a time
    if (openDropdown && openDropdown !== moreDropdown) closeMoreMenu();

    if (isOpen) {
        closeMoreMenu();
        return;
    }

    // build move list fresh each time
    const moveList = moreDropdown.querySelector(".move-list");
    const others = channels.filter(c => c.name !== currentChannel);
    moveList.innerHTML = "";

    if (others.length === 0) {
        moveList.innerHTML = `<div class="dropdown-label" style="padding:4px 14px 8px">No other channels</div>`;
    } else {
        others.forEach(ch => {
            const btn = document.createElement("button");
            btn.innerText = ch.name;
            btn.onclick = (ev) => {
                ev.stopPropagation();
                moveItem(id, ch.name);
                closeMoreMenu();
            };
            moveList.appendChild(btn);
        });
    }

    moreDropdown.classList.add("open");
    openDropdown = moreDropdown;
    moreDropdown.closest(".item").classList.add("menu-open");
}

async function moveItem(id, toChannel) {
    await fetch(`/item/${id}/move`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel: toChannel })
    });
    // socket will handle the re-render via item-moved event
}

document.addEventListener("click", e => {
    closeMoreMenu();
    // A click anywhere but on the item that is unfolded folds it.
    if (!e.target.closest(".item.expanded")) collapseItems();
});

let channel = null;
let channels = [];
let unreadChannels = new Set();

let uploader = localStorage.getItem("name") || "";

// A name as it is shown next to every item: short plain text, whatever was
// typed into the box. The server keeps names to this length as well.
function cleanUserName(value) {
    if (typeof value !== "string") return "";
    return Array.from(value.replace(/[\u0000-\u001f\u007f]/g, " ").trim()).slice(0, 64).join("");
}
async function initName() {
    if (!uploader || uploader === "null" || uploader.trim() === "") {
        let suggested = "USER-" + Math.floor(Math.random() * 1000);
        const ua = navigator.userAgent;
        if (/android/i.test(ua)) suggested = "Android-" + Math.floor(Math.random() * 1000);
        else if (/iphone|ipad/i.test(ua)) suggested = "iPhone-" + Math.floor(Math.random() * 1000);
        else if (/mac/i.test(ua)) suggested = "Mac-" + Math.floor(Math.random() * 1000);
        else if (/windows/i.test(ua)) suggested = "Windows-" + Math.floor(Math.random() * 1000);
        else if (/linux/i.test(ua)) suggested = "Linux-" + Math.floor(Math.random() * 1000);
        else suggested = "User-" + Math.floor(Math.random() * 1000);
        const chosen = await askText({
            title: "Your name?",
            message: "It is shown next to everything you share.",
            value: suggested, ok: "Start", maxLength: 64
        });
        uploader = cleanUserName(chosen) || suggested;
        localStorage.setItem("name", uploader);
    }
    document.getElementById("who").innerText = uploader;
    socket.emit("join", uploader);
}

function highlight() {
    document.querySelectorAll(".channels button")
        .forEach(b => b.classList.remove("active"));
    // No channel is the one on show while the trash is.
    const el = document.getElementById("ch-" + channel);
    if (el && !inTrash()) el.classList.add("active");
    // The trash is where the list is looking, or it is not — and the box is on show only outside it.
    document.getElementById("trashBtn").classList.toggle("active", inTrash());
    document.body.classList.toggle("in-trash", inTrash());
}

/* ── How the list is read ──────────────────────────────────────
   "live": the newest items first, older ones a page at a time. "day": one
   day picked on the timeline beside the list — all of it. "trash": what the
   delete icon sent away, newest deleted first, out of every channel. */

const view = { mode: "live", day: null };
const inTrash = () => view.mode === "trash";

// Only the latest request may draw: a channel switched, or a day picked,
// while an earlier one was still on its way leaves nothing of that one.
let loadSeq = 0;

// The item that is unfolded, if any.
let expandedId = null;

function setChannel(c) {
    unreadChannels.delete(c); // clear unread when switching to channel
    channel = c;
    view.mode = "live";
    view.day = null;
    expandedId = null;
    renderChannels();
    highlight();
    load();
    loadTimeline();
}

async function load(resetPage = true) {
    if (resetPage) currentPage = 1;

    const seq = ++loadSeq;
    const forChannel = channel;
    const url = view.mode === "trash"
        ? `/trash?page=${currentPage}`
        : view.mode === "day"
            ? `/items/${encodeURIComponent(channel)}?day=${view.day}`
            : `/items/${encodeURIComponent(channel)}?page=${currentPage}`;
    const res = await fetch(url).catch(() => null);
    const data = res && res.ok ? await res.json().catch(() => null) : null;
    if (seq !== loadSeq || forChannel !== channel || !data || !Array.isArray(data.items)) return;

    hasMoreItems = !!data.hasMore;
    if (inTrash()) {
        trashCount = data.total;
        drawTrashCount();
    }

    if (currentPage === 1) {
        render(data.items);
    } else {
        renderMore(data.items);
    }
    showRange(data);

    document.getElementById("loadMoreWrapper").style.display = hasMoreItems ? "block" : "none";
    syncTimeline();
}

async function loadMore() {
    currentPage++;
    await load(false);
}

// How many items the day on show holds, and whether that is all of them.
let rangeShown = 0;
let rangeTruncated = false;

// The line above the list that says which day is on show, with the way back.
// A search shows every channel, so no one day is on show while it is on.
function showRange(data) {
    if (data) {
        rangeShown = entriesOf(data.items).length;
        rangeTruncated = !!data.truncated;
    }
    // A search shows every channel, so no one day — and not the trash — is on show while it is.
    const listed = !searching();
    const bar = document.getElementById("rangeBar");
    bar.hidden = !(view.mode === "day" && listed);
    showTrashBar(listed);
    if (bar.hidden) return;

    document.getElementById("rangeText").textContent = rangeTruncated
        ? `${longDay(view.day)} · the newest ${rangeShown} of more`
        : `${longDay(view.day)} · ${rangeShown} item${rangeShown === 1 ? "" : "s"}`;
}

// A day picked on the timeline — or null for the newest items, live.
async function jumpTo(day) {
    const search = document.getElementById("search");
    if (search.value.trim()) search.value = "";

    view.mode = day ? "day" : "live";
    view.day = day || null;
    expandedId = null;
    closeTimeline();
    highlight();
    await load();
    window.scrollTo({ top: 0 });
}

/* ── The timeline ──────────────────────────────────────────────
   Beside the list: an entry per day that has items, newest first, with how
   much each holds. An entry brings its day into the list; "Latest" goes back
   to the live list. While that list is scrolled, the entry of the day on top
   of the window is the one marked. */

let timelineSeq = 0;
let timelineTimer = null;
let liveDay = null; // the day on top of the live list; null when there is nothing to see
let timelineDays = []; // what the server last said, for a redraw
const foldedMonths = new Set(); // the months folded away on the timeline

const searching = () => document.getElementById("search").value.trim() !== "";

async function loadTimeline() {
    const seq = ++timelineSeq;
    const forChannel = channel;
    const res = await fetch(`/timeline/${encodeURIComponent(channel)}`).catch(() => null);
    const data = res && res.ok ? await res.json().catch(() => null) : null;
    if (seq !== timelineSeq || forChannel !== channel || !data) return;
    drawTimeline(Array.isArray(data.days) ? data.days.filter(entry => /^\d{4}-\d{2}-\d{2}$/.test(String(entry.day))) : []);
}

// Not on every event: a burst of items is one redraw.
function timelineChanged() {
    clearTimeout(timelineTimer);
    timelineTimer = setTimeout(loadTimeline, 500);
}

// One entry of the timeline: a day, how much it holds, and a bar that shows
// it next to the fullest day. `extra` marks the entry that is not a day —
// the live list.
function tlEntry(day, label, count, most, extra = "") {
    const entry = document.createElement("button");
    entry.type = "button";
    entry.className = "tl-entry" + extra;
    entry.dataset.day = day;
    entry.title = day ? `Show ${longDay(day)} — ${count} item${count === 1 ? "" : "s"}` : "Show the newest items";

    const text = document.createElement("span");
    text.className = "tl-label";
    text.textContent = label;
    const bar = document.createElement("span");
    bar.className = "tl-bar";
    const fill = document.createElement("span");
    fill.style.width = (most && count ? Math.max(10, Math.round(count / most * 100)) : 0) + "%";
    bar.appendChild(fill);
    const number = document.createElement("span");
    number.className = "tl-count";
    number.textContent = count || "";

    entry.append(text, bar, number);
    entry.onclick = () => jumpTo(day || null);
    return entry;
}

// The heading of a month. Pressed, its days fold away — or come back.
function tlMonth(day, folded) {
    const month = day.slice(0, 7);
    const name = monthLabel(day);
    const heading = document.createElement("button");
    heading.type = "button";
    heading.className = "tl-month" + (folded ? " folded" : "");
    heading.dataset.month = month;
    heading.title = folded ? `Show the days of ${name}` : `Fold away the days of ${name}`;
    heading.setAttribute("aria-expanded", String(!folded));

    const text = document.createElement("span");
    text.className = "tl-month-name";
    text.textContent = name;
    const chevron = document.createElement("i");
    chevron.dataset.lucide = "chevron-down";
    chevron.className = "tl-chevron";
    heading.append(text, chevron);

    heading.onclick = () => {
        if (folded) foldedMonths.delete(month);
        else foldedMonths.add(month);
        drawTimeline(timelineDays);
    };
    return heading;
}

function drawTimeline(days) {
    timelineDays = days;
    const list = document.getElementById("tlList");
    list.replaceChildren();

    const most = days.reduce((top, entry) => Math.max(top, Number(entry.count) || 0), 0);
    const total = days.reduce((sum, entry) => sum + (Number(entry.count) || 0), 0);
    list.appendChild(tlEntry("", "Latest", total, most, " tl-latest"));

    let month = null;
    let group = null;
    for (const entry of days) {
        if (entry.day.slice(0, 7) !== month) {
            month = entry.day.slice(0, 7);
            list.appendChild(tlMonth(entry.day, foldedMonths.has(month)));
            group = document.createElement("div");
            group.className = "tl-group";
            list.appendChild(group);
        }
        group.appendChild(tlEntry(entry.day, dayLabel(entry.day), Number(entry.count) || 0, most));
    }

    if (!days.length) {
        const empty = document.createElement("div");
        empty.className = "tl-empty";
        empty.textContent = "Nothing shared yet";
        list.appendChild(empty);
    }
    safeCreateIcons(list);
    markTimeline(true);
}

// Which entry is on show: the day picked — or, on the live list, the day at
// the top of the window. None while a search is on: that is every channel's.
// "Latest" is a way back, not a day, and is never the one marked. `follow`
// brings the entry into view; it is for when the day changed, not for every
// redraw — a timeline being read by hand is not to be pulled away.
function markTimeline(follow = false) {
    const list = document.getElementById("tlList");
    const day = searching() || inTrash() ? null : view.mode === "day" ? view.day : liveDay;
    let active = null;

    for (const entry of list.querySelectorAll(".tl-entry")) {
        const on = !!day && entry.dataset.day === day;
        entry.classList.toggle("active", on);
        if (on) active = entry;
    }
    if (!active || !follow || !active.offsetParent) return;

    // Kept in view when the list, not the timeline, is what is being scrolled.
    const top = active.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
    if (top < list.scrollTop + 40 || top + active.offsetHeight > list.scrollTop + list.clientHeight - 8) {
        list.scrollTop = Math.max(0, top - list.clientHeight / 2);
    }
}

// The day of the item at the top of the window, for as far as the live list
// goes. Pinned items are out of it: they sit at the top whatever day they
// are from.
let syncQueued = false;
function syncTimeline() {
    syncQueued = false;
    if (view.mode !== "live") {
        markTimeline();
        return;
    }
    if (searching()) {
        if (liveDay !== null) liveDay = null;
        markTimeline();
        return;
    }

    const top = document.querySelector(".topbar").getBoundingClientRect().bottom;
    let day = null;
    for (const row of document.querySelectorAll("#items .item:not(.pinned)")) {
        if (row.getBoundingClientRect().bottom > top + 24) {
            day = row.dataset.day || null;
            break;
        }
    }
    const changed = day !== liveDay;
    liveDay = day;
    markTimeline(changed);
}

window.addEventListener("scroll", () => {
    if (syncQueued) return;
    syncQueued = true;
    requestAnimationFrame(syncTimeline);
}, { passive: true });
// On a narrow screen the timeline is a drawer that opens beside the list.
function closeTimeline() {
    document.getElementById("timeline").classList.remove("open");
    document.getElementById("tlBackdrop").classList.remove("show");
}
// ========================
// ITEM RENDERING
// ========================
// URL of an item's stored file. Files live at uploads/YYYY/MM/<name>; rows
// from before monthly folders only carry a flat filename. Each path segment
// is encoded on its own so names with spaces, "#" or non-ASCII characters
// still resolve.
function fileUrl(item) {
    const stored = item.file_path || item.filename || "";
    return "/uploads/" + stored.split("/").map(encodeURIComponent).join("/");
}

// The name a file was shared under. Stored names carry a prefix that keeps
// them apart on disk ("<time>-<id>-", or "<time>-" for files from before).
function displayName(item) {
    return String(item.filename || "")
        .replace(/^\d{13}-[0-9a-f]{6}-/, "")
        .replace(/^\d{13}-/, "") || "file";
}

function sizeTagElement(size) {
    const label = formatSize(size);
    if (!label) return null;

    const span = document.createElement("span");
    const tone = getSizeTag(size);
    span.className = "size-tag" + (tone ? " " + tone : "");
    span.textContent = label;
    return span;
}

// An <img> for a stored file. Browsers decode a 200-megapixel image at a
// fraction of its size when it is only drawn this small, so the original is
// used as is — off the main path (lazy, async), and with a fallback for a
// file the browser cannot make sense of: truncated, or a header that lies
// about its size.
function picture(url, name, full) {
    const img = document.createElement("img");
    img.src = url;
    img.alt = name;
    img.loading = "lazy";
    img.decoding = "async";
    if (!full) img.style.cssText = "max-width:200px;border-radius:6px";
    img.onerror = () => {
        if (full) return img.replaceWith(cannotPreview("This image cannot be displayed.", url));
        const note = document.createElement("span");
        note.className = "thumb-broken";
        note.textContent = "Image cannot be displayed";
        img.replaceWith(note);
    };
    return img;
}

function buildItemContent(i) {
    const content = document.createDocumentFragment();

    if (i.type === "file") {
        const name = displayName(i);
        const url = fileUrl(i);

        if (isPicture(name)) {
            content.appendChild(picture(url, name, true));
        }

        const link = document.createElement("a");
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = name;
        content.appendChild(link);
        return content;
    }

    const text = String(i.content == null ? "" : i.content);
    if (isLink(text)) {
        const link = document.createElement("a");
        link.href = text;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = text;
        return link;
    }
    content.appendChild(renderText(text));
    return content;
}

// The glyph that stands for a file, by what kind it is.
function fileIcon(name) {
    if (/^(zip|rar|7z|tar|gz|tgz)$/.test(String(name).split(".").pop().toLowerCase())) return "file-archive";
    return { image: "image", video: "film", audio: "music", pdf: "book-open", text: "file-text" }[getPreviewType(name)] || "file";
}

// The one line a folded item shows.
function setLine(item) {
    const data = item._item || {};
    const line = item.querySelector(".item-line");
    line.replaceChildren();

    if (data.type === "file") {
        line.appendChild(document.createTextNode(displayName(data)));
        const tag = sizeTagElement(Number(data.size));
        if (tag) line.appendChild(tag);
        return;
    }
    const text = firstLine(String(data.content == null ? "" : data.content));
    line.textContent = text || "…";
    line.title = text;
}

// A file that is a picture, shown as one. Browsers draw these from a file
// as it is; anything else is a line with its name.
function isPicture(name) {
    return /\.(jpe?g|png|gif)$/i.test(name);
}

// An item is one line until it is unfolded; the whole of it is made the first
// time that happens — so a long list is a list of one-liners, not of a
// hundred rendered notes. An entry unfolded is one document: the note, and
// after it each file it was sent with — a picture shown, every file named.
function fillBody(item) {
    const body = item.querySelector(".item-body");
    if (!body || body.dataset.filled) return body;
    body.dataset.filled = "true";
    if (item._item) {
        const lead = item._item;
        // A file that leads an entry with several is one of the lines below.
        if (lead.type === "text" || !item._files.length) body.appendChild(buildItemContent(lead));
        (lead.type === "file" && item._files.length ? [lead, ...item._files] : item._files)
            .forEach(file => appendFileBlock(body, file));
    }
    safeCreateIcons(body);
    return body;
}

// One file of an entry as its part of the document: the picture itself where
// it is one, and under it a line with what kind it is, its name — the link
// that opens it — its size, and, where there is something to read or play
// inside, the button that shows it. The panel that button opens follows.
function appendFileBlock(body, file) {
    const name = displayName(file);
    const url = fileUrl(file);
    const kind = getPreviewType(name);

    if (isPicture(name)) body.appendChild(picture(url, name, true));

    const block = document.createElement("div");
    block.className = "file-block";

    const glyph = document.createElement("span");
    glyph.className = "file-glyph";
    glyph.appendChild(fileGlyph(name));
    block.appendChild(glyph);

    // The name goes in as text, never through the HTML parser.
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = name;
    link.title = name;
    block.appendChild(link);

    const tag = sizeTagElement(Number(file.size));
    if (tag) block.appendChild(tag);
    body.appendChild(block);

    // Something to read, watch or listen to — not a picture, which is on show above.
    if (kind === "none" || kind === "image") return;

    // A file name is not safe to splice into an inline onclick string: the
    // button carries its target in data attributes.
    const look = document.createElement("button");
    look.className = "icon-btn";
    look.id = "prevbtn-" + file.id;
    look.dataset.previewId = file.id;
    look.dataset.previewUrl = url;
    look.title = "Preview";
    look.innerHTML = '<i data-lucide="eye"></i>';
    block.appendChild(look);

    const panel = document.createElement("div");
    panel.className = "preview-panel";
    panel.id = "preview-" + file.id;
    body.appendChild(panel);
}

// A small mark for each file the entry came with, on its folded row — a few,
// then how many more. A file that leads the entry is the row's thumb already.
function drawEntryFiles(item) {
    const marks = item.querySelector(".entry-files");
    if (!marks) return;

    marks.replaceChildren();
    const shown = item._files.slice(0, 6);
    for (const file of shown) {
        const glyph = document.createElement("i");
        glyph.dataset.lucide = fileIcon(displayName(file));
        marks.appendChild(glyph);
    }
    if (item._files.length > shown.length) {
        const more = document.createElement("span");
        more.className = "entry-more";
        more.textContent = "+" + (item._files.length - shown.length);
        marks.appendChild(more);
    }
    marks.hidden = !item._files.length;
    marks.title = item._files.map(file => displayName(file)).join("\n");
}

// One item is unfolded at a time: unfolding one folds the others.
function expandItem(item) {
    if (!item.classList.contains("expanded")) {
        collapseItems(item);
        item.classList.add("expanded");
        expandedId = Number(item.dataset.itemId);
        fillBody(item);
        // A file that has a preview opens it as it unfolds — a file of its own.
        // An entry with several lists them, and one is picked.
        const preview = item._files.length ? null : item.querySelector("[data-preview-id]");
        if (preview && !preview.classList.contains("preview-active")) {
            togglePreview(Number(preview.dataset.previewId), preview.dataset.previewUrl);
        }
    }
    const left = item.querySelector(".left");
    if (left) left.title = left.dataset.type === "text" ? "Click to copy" : "";
}

function collapseItem(item) {
    if (!item.classList.contains("expanded")) return;
    item.classList.remove("expanded");
    if (expandedId === Number(item.dataset.itemId)) expandedId = null;

    // …and a preview it opened with it.
    // There can be one open per file of the entry.
    const wasOpen = openPreviewId !== null && item.querySelector("#preview-" + openPreviewId);
    item.querySelectorAll("[data-preview-id].preview-active").forEach(button => button.classList.remove("preview-active"));
    item.querySelectorAll(".preview-panel.open").forEach(panel => panel.classList.remove("open"));
    if (wasOpen || openPreviewId === Number(item.dataset.itemId)) openPreviewId = null;

    const left = item.querySelector(".left");
    if (left) left.title = "Click to expand";
}

function collapseItems(except) {
    document.querySelectorAll(".item.expanded").forEach(item => {
        if (item !== except) collapseItem(item);
    });
}

function buildItemEl(i, files = [], { trashed = false } = {}) {
    const div = document.createElement("div");
    div.className = "item" + (i.pinned ? " pinned" : "") + (trashed ? " trashed" : "");
    if (newItemIds.has(i.id) && !i.pinned && !trashed) {
        div.classList.add("item-new");
        setTimeout(() => {
            div.classList.remove("item-new");
            newItemIds.delete(i.id);
        }, 4000);
    }
    div.dataset.itemId = i.id;
    div.dataset.day = dayKey(i.created_at);
    div.tabIndex = 0;
    div._item = i;
    // The other rows of its entry: a note's files, or the files after the first.
    div._files = files;
    if (i.group_id) div.dataset.group = i.group_id;
    if (i.id === expandedId) div.classList.add("expanded");

    const isFile = i.type === "file";
    const url = isFile ? fileUrl(i) : "";
    const name = isFile ? displayName(i) : "";
    const kind = isFile ? getPreviewType(name) : "none";
    // An entry with several files has a way to look inside each in its body
    // instead; a lone file keeps its own here, by its other buttons.
    const contextualBtn = isFile && kind !== "none" && kind !== "image" && !files.length
        ? `<button class="icon-btn" id="prevbtn-${i.id}"
           data-preview-id="${i.id}" data-preview-url="${escapeHtml(url)}"
           title="Preview"><i data-lucide="eye"></i></button>`
        : "";

    // What can be done to the entry from its row. In the trash it is read —
    // copied, looked into — and put back; nothing else is done to it there.
    const actions = trashed
        ? `${isFile ? "" : `<button class="icon-btn" data-copy="${i.id}" title="Copy"><i data-lucide="copy"></i></button>`}
            ${contextualBtn}
            <button class="icon-btn restore" onclick="restoreItem(${i.id})" title="Put back"><i data-lucide="undo-2"></i></button>`
        : `            ${isFile ? "" : `<button class="icon-btn" data-copy="${i.id}" title="Copy"><i data-lucide="copy"></i></button>`}
            ${isFile ? "" : `<button class="icon-btn" onclick="editContent(${i.id})" title="Edit"><i data-lucide="pencil-line"></i></button>`}
            ${contextualBtn}
            <button class="icon-btn ${i.pinned ? "pinned" : ""}" onclick="pin(${i.id})" title="${i.pinned ? "Unpin" : "Pin"}">
                <i data-lucide="${i.pinned ? "pin-off" : "pin"}"></i>
            </button>
            <button class="icon-btn delete" onclick="del(${i.id}, ${i.pinned})" title="Delete">
                <i data-lucide="trash-2"></i>
            </button>
            <div class="more-wrapper">
                <button class="icon-btn more-btn" title="More">
                    <i data-lucide="more-vertical"></i>
                </button>
                <div class="more-dropdown">
                    <button onclick="editTitle(${i.id})">
                        <i data-lucide="tag"></i> Add / edit title
                    </button>
                    <div class="menu-divider"></div>
                    <div class="dropdown-label">Move to</div>
                    <div class="move-list"></div>
                </div>
            </div>`;

    div.innerHTML = `
    <div class="item-top">
        <span class="item-when">${i.pinned ? '<i data-lucide="pin" class="pin-mark"></i>' : ""}<span class="when"></span></span>
        <div class="left">
            <span class="item-thumb"></span>
            <span class="item-title" id="item-title-${i.id}"${i.title ? "" : ' style="display:none"'}></span>
            <span class="item-line"></span>
            <span class="entry-files" hidden></span>
            <div class="item-body"></div>
        </div>
        <div class="item-meta">
            <span class="uploader"></span>
            <span class="seen-count" id="seen-${i.id}" style="display:none"><i data-lucide="eye"></i><span class="seen-num"></span></span>
            ${getExpiryBadge(i.created_at)}
        </div>
        <div class="item-actions">
            ${actions}
        </div>
    </div>
    <div class="preview-panel" id="preview-${i.id}"></div>`;

    // Everything users typed goes in as text, never through the HTML parser:
    // a name or a note may hold quotes, "<", or "&amp;", and a note has to
    // come back out character for character when it is copied.
    const left = div.querySelector(".left");
    left.dataset.type = isFile ? "file" : "text";
    left.title = "Click to expand";
    left._value = isFile ? url : String(i.content == null ? "" : i.content);
    left._name = isFile ? name : "";

    const title = String(i.title == null ? "" : i.title);
    const titleEl = div.querySelector(".item-title");
    titleEl.textContent = title;
    titleEl.title = title;
    div.querySelector(".when").textContent = shortWhen(i.created_at);
    div.querySelector(".uploader").textContent = String(i.uploader == null ? "" : i.uploader);
    if (i.edited_at) markEdited(div, i.edited_at);
    setLine(div);
    drawEntryFiles(div);

    if (isFile) {
        const thumb = div.querySelector(".item-thumb");
        if (kind === "image") {
            const img = document.createElement("img");
            img.loading = "lazy";
            img.decoding = "async";
            img.alt = "";
            img.src = url;
            img.onerror = () => {
                img.replaceWith(fileGlyph(name));
                safeCreateIcons(thumb);
            };
            thumb.appendChild(img);
        } else {
            thumb.appendChild(fileGlyph(name));
        }
    }

    // The channel is the item's own text: not spliced into an inline handler.
    // (A row in the trash has no "more" menu to hand it to.)
    const channelOfItem = String(i.channel == null ? "" : i.channel);
    if (trashed) {
        // Where it came from: the trash holds every channel's.
        const from = document.createElement("span");
        from.className = "item-channel";
        from.textContent = channelOfItem;
        from.title = "From " + channelOfItem;
        div.querySelector(".item-meta").prepend(from);
    }
    const more = div.querySelector(".more-btn");
    if (more) more.onclick = e => toggleMoreMenu(e, i.id, channelOfItem);

    if (i.id === expandedId) fillBody(div);
    // Nothing in the trash is "seen": it is not shared.
    if (!trashed) seenObserver.observe(div);
    return div;
}

function fileGlyph(name) {
    const glyph = document.createElement("i");
    glyph.dataset.lucide = fileIcon(name);
    return glyph;
}
function editTitle(id) {
    const titleEl = document.getElementById("item-title-" + id);
    if (!titleEl) return;

    const current = titleEl.dataset.value || titleEl.innerText.trim();

    const input = document.createElement("input");
    input.type = "text";
    input.className = "title-input";
    input.value = current;
    input.placeholder = "Add a title...";
    input.maxLength = 100;

    titleEl.replaceWith(input);
    input.focus();
    input.select();

    async function save() {
        const newTitle = input.value.trim();
        const res = await fetch(`/item/${id}/title`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: newTitle })
        });
        if (!res.ok) { restore(); return; }

        const fresh = document.createElement("div");
        fresh.className = "item-title";
        fresh.id = "item-title-" + id;
        if (newTitle) {
            fresh.innerText = newTitle;
            fresh.style.display = "";
        } else {
            fresh.style.display = "none";
        }
        input.replaceWith(fresh);
    }

    function restore() {
        const fresh = document.createElement("div");
        fresh.className = "item-title";
        fresh.id = "item-title-" + id;
        if (current) {
            fresh.innerText = current;
            fresh.style.display = "";
        } else {
            fresh.style.display = "none";
        }
        input.replaceWith(fresh);
    }

    // As in the edit box: these keys are the field's, not the page's.
    input.addEventListener("keydown", e => {
        if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); save(); }
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); restore(); }
    });

    input.addEventListener("blur", save);
}

/* ── Editing a note where it lies ─────────────────────────────────
   The pencil on a row opens its note as a box in the row, and what is typed
   there is saved as it is typed: a pause of half a second, and it is on the
   server — "Saved", said under the box. Nothing has to be remembered on the
   way out. Enter, Escape, Done, a click anywhere else: each closes the box
   with the last thing typed kept. The one thing not saved is an empty note:
   left empty, it comes back as it was when the pencil was used. */

// The boxes open on the page, by the id of their note: sent before the list
// is drawn again, and asked whether anything typed is not on the server yet.
const openEdits = new Map();

// What was typed in a box that went with its rows before it could be saved:
// opened again on the note when the note is next on show.
const unsent = new Map();

// That a note was changed after it was shared — said by the one who shared
// it, as a chat does.
function markEdited(item, when) {
    if (!item._item) return;
    let mark = item.querySelector(".item-edited");
    if (!mark) {
        mark = document.createElement("span");
        mark.className = "item-edited";
        mark.textContent = "edited";
        item.querySelector(".item-meta .uploader").after(mark);
    }
    const at = when ? shortWhen(when) : "";
    mark.title = at ? `Edited ${at}` : "Edited";
}

// Open a note as a box in its row. `kept` is what a box took with it when its
// rows went unsaved: { text, start, saved }.
function editContent(id, kept) {
    const itemEl = document.querySelector(`.item[data-item-id="${id}"]`);
    const lead = itemEl && itemEl._item;
    const leftEl = itemEl && itemEl.querySelector(".left");
    if (!lead || lead.type !== "text" || !leftEl || leftEl.querySelector(".edit-textarea")) return;
    if (inTrash()) return;

    // As the server has the note — as the row says, or as it was kept — and
    // as it was when the pencil was first used.
    let saved = kept ? kept.saved : String(leftEl._value || "");
    const start = kept ? kept.start : saved;
    leftEl._value = saved;
    lead.content = saved;
    setLine(itemEl);

    expandItem(itemEl);
    const body = fillBody(itemEl);
    // Only the note gives way to the box; the files of its entry stay where they are.
    const shown = body.firstElementChild;
    if (!shown) return;

    const box = document.createElement("div");
    box.className = "edit-box";
    box.innerHTML = `
        <textarea class="edit-textarea" rows="3"></textarea>
        <div class="edit-foot">
            <span class="edit-state"></span>
            <span class="edit-tools">
                <button type="button" class="edit-quiet edit-retry" hidden>Try again</button>
                <button type="button" class="edit-quiet edit-undo" hidden>Undo<span class="edit-undo-more"> changes</span></button>
                <button type="button" class="edit-done">Done</button>
            </span>
        </div>`;
    const textarea = box.querySelector(".edit-textarea");
    const state = box.querySelector(".edit-state");
    const retry = box.querySelector(".edit-retry");
    const undo = box.querySelector(".edit-undo");
    textarea.value = kept ? kept.text : saved;
    shown.replaceWith(box);

    // As tall as its text: the lines, the padding, and the border.
    const fit = () => {
        textarea.style.height = "auto";
        const border = textarea.offsetHeight - textarea.clientHeight;
        textarea.style.height = Math.max(80, textarea.scrollHeight + border) + "px";
    };
    fit();
    textarea.focus();
    const end = textarea.value.length;
    textarea.setSelectionRange(end, end);

    const content = () => textarea.value.trim();
    let failed = false;     // the last save did not arrive
    let flight = null;      // a save on its way
    let again = false;      // typed since the save on its way began
    let timer = null;       // the save that waits for a pause in the typing
    let composing = false;  // an input method is making a word
    let closed = false;

    // What became of what is typed, said under the box — from the moment it
    // is typed: "Saved" only while the server has exactly what is in the box.
    const draw = () => {
        const text = content();
        if (!text) {
            state.className = "edit-state is-failed";
            state.textContent = "A note can’t be empty";
        } else if (failed && !flight) {
            state.className = "edit-state is-failed";
            state.textContent = "Not saved";
        } else if (flight || text !== saved) {
            state.className = "edit-state is-saving";
            state.textContent = "Saving…";
        } else if (saved !== start) {
            state.className = "edit-state is-saved";
            state.textContent = "Saved";
        } else {
            state.className = "edit-state is-hint";
            state.textContent = "Shift + Enter for a new line";
        }
        // Nothing to try again with an empty box.
        retry.hidden = !failed || !text;
        undo.hidden = text === start;
    };
    draw();

    // One save on its way at a time; what is typed meanwhile waits for it.
    function pump() {
        if (flight || !again) return flight;
        again = false;
        const text = content();
        if (!text || text === saved) {
            if (text) failed = false;
            draw();
            return null;
        }
        const payload = JSON.stringify({ content: text });
        const sent = (async () => {
            state.className = "edit-state is-saving";
            state.textContent = "Saving…";
            const res = await fetch(`/item/${id}/content`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: payload,
                // Asked for as the page goes, it still gets there if it can.
                keepalive: new Blob([payload]).size < 60_000,
            }).catch(() => null);
            const data = res && res.ok ? await res.json().catch(() => null) : null;
            if (!data || typeof data.content !== "string") {
                failed = true;
                return false;
            }
            // On the server: the row says so too, folded as unfolded.
            saved = data.content;
            failed = false;
            leftEl._value = saved;
            lead.content = saved;
            lead.edited_at = Date.now();
            setLine(itemEl);
            markEdited(itemEl, lead.edited_at);
            unsent.delete(Number(id));
            return true;
        })();
        flight = sent;
        sent.then(() => {
            if (flight === sent) flight = null;
            draw();
            if (again) pump();
        });
        return sent;
    }

    // Typed: saved once the typing pauses.
    const queue = () => { again = true; pump(); };
    const pause = () => {
        clearTimeout(timer);
        timer = setTimeout(queue, 500);
    };

    // True once the server has what is in the box — or there is nothing in
    // it to have: left empty, the note is put back as it was when the box
    // opened.
    async function settle() {
        clearTimeout(timer);
        while (flight) await flight;
        if (!content() && saved !== start) textarea.value = start;
        // What was typed in the half-second before is sent now, pause or no pause.
        queue();
        return (await pump()) !== false;
    }

    function close() {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        forget();
        // The box gives way to the note as it is now — only it: the files of
        // its entry never moved.
        box.replaceWith(buildItemContent(lead));
        safeCreateIcons(body);
    }

    // Done: everything typed is on the server, and the box goes. Not saved —
    // the box stays, with what was typed in it, and says so.
    async function finish(toRow) {
        if (closed) return;
        const ok = await settle();
        if (closed) return;
        if (!ok) {
            if (itemEl.isConnected) textarea.focus();
            return;
        }
        close();
        if (toRow && itemEl.isConnected) itemEl.focus({ preventScroll: true });
    }

    textarea.addEventListener("input", () => {
        fit();
        draw();
        // An input method's word is not saved half-made: it is saved whole,
        // once it is confirmed.
        if (!composing) pause();
    });
    textarea.addEventListener("compositionstart", () => {
        composing = true;
        clearTimeout(timer);
    });
    textarea.addEventListener("compositionend", () => {
        composing = false;
        pause();
    });

    // The box's keys stay in the box. Enter is done — as it sends in the box
    // at the bottom of the page — and Shift + Enter is a new line; the Enter
    // that confirms an input method's word is the method's own. Escape is
    // done as well: nothing typed here is thrown away. Tab is left to move
    // the focus on — the page's own Tab would change the channel.
    textarea.addEventListener("keydown", e => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter" && !e.altKey && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            e.stopPropagation();
            finish(true);
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            finish(true);
        } else if (e.key === "Tab") {
            e.stopPropagation();
        }
    });

    box.querySelector(".edit-done").addEventListener("click", () => finish(true));
    retry.addEventListener("click", () => {
        textarea.focus();
        queue();
    });
    // Back to what it was when the pencil was first used — and that is saved too.
    undo.addEventListener("click", () => {
        textarea.value = start;
        fit();
        textarea.focus();
        textarea.setSelectionRange(start.length, start.length);
        queue();
    });

    // Whether anything typed is not on the server yet.
    const unsaved = () => !closed && (!!flight || failed || (content() !== "" && content() !== saved));
    // What was typed, kept for when the note is next on show — if the server
    // does not have it.
    const keep = () => {
        if (unsaved()) unsent.set(Number(id), { text: textarea.value, start, saved });
    };
    // Its place among the boxes on the page is given up — only its own: a box
    // opened again on the note has one of its own.
    function forget() {
        if (openEdits.get(Number(id)) === entry) openEdits.delete(Number(id));
    }
    // The box goes with its rows, or its row has gone from under it: nothing
    // more is asked of it. A save on its way is left to land.
    function retire() {
        closed = true;
        clearTimeout(timer);
        forget();
    }
    const entry = {
        // Send what is typed now, pause or no pause.
        send() {
            clearTimeout(timer);
            again = true;
            pump();
        },
        unsaved,
        keep,
        retire,
    };
    openEdits.set(Number(id), entry);

    // The pointer went elsewhere, and the box is done: everything typed is
    // kept. A control of the same record that takes the focus — in a browser
    // that gives buttons the focus — leaves it open.
    textarea.addEventListener("blur", () => {
        setTimeout(() => {
            if (closed) return;
            // Its row was taken out from under it.
            if (!itemEl.isConnected) {
                keep();
                retire();
                return;
            }
            if (document.activeElement === textarea || itemEl.contains(document.activeElement)) return;
            finish(false);
        }, 150);
    });

    // Opened again with what a box took with it: that is sent now.
    if (kept) {
        unsent.delete(Number(id));
        queue();
    }
}

// What is typed in an open box is sent now — before the list is drawn again
// (`rowsGo`: a box whose rows go keeps what was typed, for when its note is
// next on show, sends it, and is heard of no more), when the page goes, and
// when the connection comes back.
function saveOpenEdits(rowsGo) {
    for (const edit of [...openEdits.values()]) {
        if (!rowsGo) {
            edit.send();
            continue;
        }
        // The rows go, and the box with them: what was typed is sent now, and
        // kept besides, in case that does not arrive.
        edit.keep();
        edit.send();
        edit.retire();
    }
}

// A box that went unsaved with its rows is opened again on its note, where
// that is on show now, with what was typed still in it.
function reopenUnsent() {
    // Nothing is edited in the trash: what is kept waits for the channel.
    if (inTrash()) return;
    for (const [id, kept] of [...unsent]) {
        if (!document.querySelector(`.item[data-item-id="${id}"]`)) continue;
        // Taken out of the kept only once it is open again (editContent).
        editContent(id, kept);
    }
}

window.addEventListener("pagehide", () => saveOpenEdits(false));
window.addEventListener("online", () => saveOpenEdits(false));
// The page is asked to go while something typed is not on the server: the
// browser's own question, "Leave site?".
window.addEventListener("beforeunload", e => {
    if (!unsent.size && ![...openEdits.values()].some(edit => edit.unsaved())) return;
    e.preventDefault();
    e.returnValue = "";
});
// The rows the server sends, in entries. A note and the files it was sent
// with are one entry, and the server keeps an entry's rows together, its
// note first — so what comes back is, per entry, its first row and the rest.
function entriesOf(rows) {
    const entries = [];
    for (const row of rows) {
        const last = entries[entries.length - 1];
        if (row.group_id && last && last.key === row.group_id && last.lead.channel === row.channel) last.files.push(row);
        else entries.push({ key: row.group_id, lead: row, files: [] });
    }
    return entries;
}
function render(data) {
    const el = document.getElementById("items");
    saveOpenEdits(true);
    el.innerHTML = "";
    if (!data.length) {
        // Nothing of what was unfolded is left to unfold.
        expandedId = null;
        el.innerHTML = emptyStateHTML();
        return;
    }
    for (const { lead, files } of entriesOf(data)) el.appendChild(buildItemEl(lead, files, { trashed: inTrash() }));
    safeCreateIcons(el);
    // The row that was unfolded is not on this page any more.
    if (expandedId !== null && !el.querySelector(".item.expanded")) expandedId = null;
    reopenUnsent();
}

function renderMore(data) {
    const el = document.getElementById("items");
    for (const { lead, files } of entriesOf(data)) el.appendChild(buildItemEl(lead, files, { trashed: inTrash() }));
    safeCreateIcons(el);
    reopenUnsent();
}

// What a search draws at most. The server already keeps to fewer; this is for
// a page opened against a server that does not.
const MAX_SEARCH_RESULTS = 200;

function renderGrouped(data, truncated = false) {
    const el = document.getElementById("items");
    saveOpenEdits(true);
    el.innerHTML = "";

    if (!Array.isArray(data)) data = [];
    if (data.length > MAX_SEARCH_RESULTS) {
        data = data.slice(0, MAX_SEARCH_RESULTS);
        truncated = true;
    }
    if (!data.length) {
        el.innerHTML = `<div class="empty-state">No results</div>`;
        return;
    }

    if (truncated) {
        // Said in the list itself, where the end of the results is looked for.
        const note = document.createElement("div");
        note.className = "search-truncated";
        note.textContent = `Showing the first ${data.length} matches — a more specific search finds the rest.`;
        el.appendChild(note);
    }

    const grouped = Object.create(null);
    data.forEach(item => {
        const ch = String(item.channel == null ? "" : item.channel);
        if (!grouped[ch]) grouped[ch] = [];
        grouped[ch].push(item);
    });

    // What was unfolded is not among these.
    expandedId = null;
    markTimeline();

    Object.keys(grouped).forEach(ch => {
        // Each channel's finds are a section of the list, with its name.
        const section = document.createElement("div");
        section.className = "search-group";

        const heading = document.createElement("div");
        heading.className = "search-heading";
        heading.textContent = ch;
        section.appendChild(heading);

        for (const { lead, files } of entriesOf(grouped[ch])) section.appendChild(buildItemEl(lead, files));
        el.appendChild(section);
    });
    safeCreateIcons(el); // once after all sections appended, not inside the loop
    reopenUnsent();
}

// A note goes as JSON only up to the server's body limit (100 KB). Past it
// the same text is shared as a file, which has a limit of its own.
const INLINE_TEXT_LIMIT = 90 * 1024;

function failureNotice(res, verb = "shared") {
    if (!res) return `Not ${verb} — no connection to the server.`;
    if (res.status === 429) return `Not ${verb} — the server asks for a pause. Try again in a few minutes.`;
    if (res.status === 401) return `Not ${verb} — the session has expired. Reload the page.`;
    return `Not ${verb} — the server said no (${res.status}).`;
}

// A note's text, as the file it is shared as when it is too long to be a note.
const noteFileName = () => "note-" + new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15) + ".txt";

// Shared at once, without the box: what the page did before it had one.
async function postText(text) {
    if (new Blob([text]).size > INLINE_TEXT_LIMIT) return shareAsFile(text);

    const res = await fetch("/text", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: text, channel, uploader })
    }).catch(() => null);

    if (res && res.ok) return true;
    if (res && res.status === 413) return shareAsFile(text);
    notice(failureNotice(res));
    return false;
}

function shareAsFile(text) {
    notice("Too long for a note — sharing it as a text file instead.");
    return uploadFiles([new File([text], noteFileName(), { type: "text/plain" })], channel);
}

// Send: what is in the box goes as one entry — the text, and the files
// waiting with it. Nothing leaves while a file is still on its way up, an
// entry being whole. A file that did not go up stays behind, said on its chip.
async function sendText(asFile = false) {
    if (sending) return;
    if (draft.files.some(file => file.state === "uploading")) {
        return notice("Still uploading — it can be sent in a moment.");
    }

    const typed = composer.value;
    const text = typed.trim();
    const ready = draft.files.filter(file => file.state === "ready");
    if (!text && !ready.length) return;

    sending = true;
    updateSend();
    try {
        // Too long for a note: the text goes up as a file with the rest.
        if (text && (asFile || new Blob([text]).size > INLINE_TEXT_LIMIT)) {
            if (!asFile) notice("Too long for a note — sharing it as a text file instead.");
            composer.value = "";
            fitComposer();
            const taken = await stageFile(new File([text], noteFileName(), { type: "text/plain" }));
            if (!(taken.status >= 200 && taken.status < 300 && taken.staged)) {
                composer.value = typed; // still in the box: nothing typed is lost
                fitComposer();
                notice(failureNotice(taken.status ? { status: taken.status } : null, "sent"));
                return;
            }
            draft.files.push({ ...taken.staged, state: "ready", progress: 0 });
            renderDraft();
            saveDraft();
            sending = false;
            return sendText();
        }

        // Out of the box at once, as a chat does — and back in if it did not go.
        composer.value = "";
        draft.files = draft.files.filter(file => file.state !== "ready");
        renderDraft();
        fitComposer();
        saveDraft();

        const outcome = await publish(text, ready);

        if (outcome === "too large") {
            // The server's limit for a note is lower than this page assumed.
            composer.value = typed;
            draft.files.push(...ready);
            renderDraft();
            fitComposer();
            sending = false;
            return sendText(true);
        }
        if (!outcome.ok) {
            // Kept in the box, so nothing typed or pasted is lost.
            composer.value = composer.value ? typed + "\n\n" + composer.value : typed;
            draft.files.push(...ready);
            renderDraft();
            fitComposer();
            saveDraft();
        } else if (outcome.missing.length) {
            notice(outcome.missing.length === 1
                ? "One file was no longer on the server, and was not sent."
                : `${outcome.missing.length} files were no longer on the server, and were not sent.`);
        }
    } finally {
        sending = false;
        updateSend();
    }
}

// What Send sends, as one request. Resolves to { ok, missing } — `missing`
// being the files the server no longer had, which were not sent — or to
// "too large", when the text was past the server's limit for a note.
async function publish(text, files) {
    const res = await fetch("/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel, uploader, content: text, files: files.map(file => file.id) })
    }).catch(() => null);

    if (res && res.status === 413 && text) return "too large";
    if (!res || !res.ok) {
        notice(failureNotice(res, "sent"));
        return { ok: false, missing: [] };
    }
    const data = await res.json().catch(() => null);
    const missing = data && Array.isArray(data.missing) ? data.missing : [];
    return { ok: true, missing };
}

const composer = document.getElementById("msg");

// The box is as tall as what is in it — three lines to begin with — up to
// half the window; past that it scrolls. Measured afresh from the text every
// time, so it shrinks again after sending.
function fitComposer() {
    const limit = Math.round(window.innerHeight / 2);
    composer.style.height = "auto";
    const wanted = composer.scrollHeight + composer.offsetHeight - composer.clientHeight;
    composer.style.height = Math.min(wanted, limit) + "px";
    composer.style.overflowY = wanted > limit ? "auto" : "hidden";
}

composer.addEventListener("input", () => {
    fitComposer();
    saveDraftSoon();
    updateSend();
});
window.addEventListener("resize", fitComposer);
// The last of what was typed is kept before the page goes.
window.addEventListener("pagehide", saveDraft);
function handleEnter(e) {
    // An input method owns the Enter that confirms what was typed.
    if (e.isComposing || e.keyCode === 229) return;
    // Enter sends. Shift+Enter is left to the box itself: a new line, as in a
    // text editor. Ctrl/Cmd+Enter is the document's own shortcut for sending.
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        sendText();
    }
}
async function changeName() {
    const chosen = await askText({
        title: "Your name",
        message: "It is shown next to everything you share.",
        value: uploader, ok: "Save", maxLength: 64
    });
    const n = cleanUserName(chosen);
    if (!n) return;
    uploader = n;
    localStorage.setItem("name", n);
    document.getElementById("who").innerText = uploader;
}

// The address as a QR code, made on the page: no network call.
function qrDataUrl(text, cell, margin) {
    if (typeof qrcode !== "function") return "";
    try {
        const qr = qrcode(0, "M"); // type 0 = auto-size, "M" error correction
        qr.addData(text);
        qr.make();
        return qr.createDataURL(cell, margin);
    } catch (e) {
        return "";
    }
}

// The server's address on the network, put on the clipboard. localhost would
// reach only this computer.
function copyAddress(url) {
    const copied = ok => notice(ok ? "Address copied" : "Copying is blocked by this browser. Select the address instead.");
    if (window.isSecureContext && navigator.clipboard) {
        navigator.clipboard.writeText(url).then(() => copied(true), () => copied(legacyCopy(url)));
    } else {
        copied(legacyCopy(url));
    }
}

/* ── Joining from another device ─────────────────────────────── */

// What /info said about the server, once the page has asked it.
let pageInfo = null;
let qrLoaded = false;

// The Join button's card: how another machine joins. It is drawn the first
// time it is opened, with the address as a code and as a line to copy, and a
// passphrase only when the server asks for one.
async function toggleQR() {
    const card = document.getElementById("qrCard");
    card.classList.toggle("open");
    if (!card.classList.contains("open") || qrLoaded) return;
    qrLoaded = true;

    try {
        const info = pageInfo || (await (await fetch("/info")).json());
        const url = info && info.url;
        if (typeof url !== "string") return;

        document.getElementById("qrUrl").innerText = url;
        const image = document.getElementById("qrImg");
        image.src = qrDataUrl(url, 6, 4);
        image.hidden = !image.src;
        document.getElementById("qrPassphrase").hidden = !info.hasAuth;
        document.getElementById("qrCopy").onclick = () => copyAddress(url);
    } catch (e) {
        qrLoaded = false; // not drawn: the next opening tries again
    }
}
document.addEventListener("click", e => {
    const widget = document.querySelector(".qr-widget");
    if (!widget.contains(e.target)) {
        document.getElementById("qrCard").classList.remove("open");
    }
});

const fileInput = document.getElementById("fileInput");

// Picked for the box: they wait there with the rest until sent.
fileInput.onchange = () => {
    if (fileInput.files.length) addFiles(fileInput.files);
    fileInput.value = ""; // the same file can be picked again
    composer.focus({ preventScroll: true });
};
document.getElementById("attachBtn").onclick = () => fileInput.click();

/* ── The trash ─────────────────────────────────────────────────
   The delete icon destroys nothing. The entry goes to the trash on the
   server — in no list from then on — where it is looked at, put back, or
   removed for good when the trash is emptied. For a few seconds after, the
   line at the bottom of the window takes it back. */

// How many entries the trash holds: on its button, and on the line above it.
let trashCount = 0;

// The entry last sent to the trash, while its line at the bottom is on show.
let lastTrashed = null;
let undoTimer = null;

function emptyStateHTML() {
    return inTrash()
        ? `<div class="empty-state">Trash is empty</div>`
        : `<div class="empty-state">Nothing here yet — type or paste in the box above, then press Enter</div>`;
}

// Gone from the list at once, and the day on show one fewer. False when there
// was no such row here.
function forgetRow(id) {
    if (expandedId === Number(id)) expandedId = null;
    const el = document.querySelector(`[data-item-id="${id}"]`);
    if (!el) return false;
    // A note edited right here goes with its row: what was typed is sent now,
    // and kept besides, in case that does not arrive.
    const edit = openEdits.get(Number(id));
    if (edit) {
        edit.keep();
        edit.send();
        edit.retire();
    }
    el.remove();
    timelineChanged();
    if (view.mode === "day") {
        rangeShown = Math.max(0, rangeShown - 1);
        showRange();
    }
    const items = document.getElementById("items");
    if (items && !items.querySelector(".item")) items.innerHTML = emptyStateHTML();
    return true;
}

async function del(id, pinned) {
    // pinned items keep confirm dialog
    if (pinned) {
        const confirmed = await askConfirm({
            title: "Delete a pinned item?",
            message: "This item is pinned. Delete it anyway?",
            ok: "Delete", danger: true
        });
        if (!confirmed) return;
    }

    forgetRow(id);
    const res = await fetch("/item/" + id, { method: "DELETE" });
    if (!res.ok) {
        // It did not go: the list says what is true.
        load();
        return;
    }

    // The count on the button is the server's to say: asked for at once, and
    // not left to the word that comes over the connection.
    trashChanged();

    // The way back, for a few seconds.
    lastTrashed = id;
    document.getElementById("undoMsg").textContent = "Moved to Trash";
    showUndoToast();
    clearTimeout(undoTimer);
    undoTimer = setTimeout(() => {
        lastTrashed = null;
        hideUndoToast();
    }, 5000);
}

function undoDelete() {
    clearTimeout(undoTimer);
    hideUndoToast();
    if (lastTrashed === null) return;
    restoreItem(lastTrashed);
    lastTrashed = null;
}

function showUndoToast() {
    const toast = document.getElementById("undoToast");
    const progress = document.getElementById("undoProgress");
    progress.classList.remove("running");
    void progress.offsetWidth; // force reflow to restart animation
    progress.classList.add("running");
    toast.classList.add("show");
}

function hideUndoToast() {
    const toast = document.getElementById("undoToast");
    const progress = document.getElementById("undoProgress");
    toast.classList.remove("show");
    progress.classList.remove("running");
}

// Out of the trash, to the channel it came from. What the server then tells
// every page draws the lists again; the load here is for a page whose
// connection is behind.
async function restoreItem(id) {
    const res = await fetch("/item/" + id + "/restore", { method: "POST" });
    if (!res.ok) return;
    trashChanged();
    if (!inTrash()) {
        load();
        timelineChanged();
    }
}

// The trash on show: what was deleted, newest first, out of every channel.
// The box is not on show there — nothing is sent from the trash — and in its
// place is a line that says how much it holds, with the way it is emptied.
function openTrash() {
    const search = document.getElementById("search");
    if (search.value.trim()) search.value = "";

    view.mode = "trash";
    view.day = null;
    expandedId = null;
    closeTimeline();
    highlight();
    window.scrollTo({ top: 0 });
    load();
}

// Something for the box — pasted, dropped, picked — while the trash is on
// show: the box is not there, so back to the list first.
function leaveTrashForBox() {
    if (!inTrash()) return;
    view.mode = "live";
    view.day = null;
    expandedId = null;
    highlight();
    load();
}

async function loadTrashCount() {
    const res = await fetch("/trash/count").catch(() => null);
    const data = res && res.ok ? await res.json().catch(() => null) : null;
    if (!data || !Number.isInteger(data.total)) return;
    trashCount = data.total;
    drawTrashCount();
    showTrashBar();
}

function drawTrashCount() {
    const badge = document.getElementById("trashCount");
    badge.textContent = trashCount > 99 ? "99+" : String(trashCount);
    badge.hidden = trashCount === 0;
    document.getElementById("trashBtn").title = trashCount
        ? `Trash — ${trashCount} item${trashCount === 1 ? "" : "s"}`
        : "Trash";
}

// The line above the trash list — only while that list is what is on show,
// which a search interrupts, as it does a day.
function showTrashBar(listed = !searching()) {
    const bar = document.getElementById("trashBar");
    bar.hidden = !(inTrash() && listed);
    if (bar.hidden) return;
    document.getElementById("trashText").textContent = trashCount
        ? `Trash · ${trashCount} item${trashCount === 1 ? "" : "s"}`
        : "Trash is empty";
    document.getElementById("emptyTrashBtn").hidden = trashCount === 0;
}

// Something went into the trash, came out of it, or was taken from it — on
// this page or another. Not on every message: a burst is one look.
let trashTimer = null;
function trashChanged() {
    clearTimeout(trashTimer);
    trashTimer = setTimeout(() => {
        loadTrashCount();
        if (inTrash()) load();
    }, 150);
}

async function emptyTrash() {
    const confirmed = await askConfirm({
        title: "Empty the trash?",
        message: `Everything in it — ${trashCount} item${trashCount === 1 ? "" : "s"} — is deleted for good.`,
        ok: "Empty trash", danger: true
    });
    if (!confirmed) return;

    const res = await fetch("/trash", { method: "DELETE" });
    if (!res.ok) { say(await serverSays(res)); return; }
    trashChanged();
    if (inTrash()) load();
}


// prime AudioContext on first interaction so chime works immediately after
let audioContextPrimed = false;
document.addEventListener("click", () => {
    if (audioContextPrimed) return;
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        ctx.resume().then(() => ctx.close());
        audioContextPrimed = true;
    } catch (e) { }
}, { once: false });

async function pin(id) {
    await fetch("/pin/" + id, { method: "POST" });
    load();
}


async function logout() {
    await fetch("/logout", { method: "POST" });
    window.location.href = "/login";
}

socket.on("new-item", item => {
    if (document.getElementById("search").value.trim() !== "") return;

    // The trash is on show: its list is not where a new entry goes. The
    // channel it went to is marked, as one is that is not on show.
    if (inTrash()) {
        if (item.uploader !== uploader) {
            unreadChannels.add(item.channel);
            renderChannels();
        }
        return;
    }

    if (item.channel === channel) {
        timelineChanged();
        // On a day from the timeline, only what lands on that day joins the list.
        if (view.mode === "day" && dayKey(item.created_at) !== view.day) return;

        const container = document.getElementById("items");

        const empty = container.querySelector(".empty-state");
        if (empty) empty.remove();

        // A file of an entry already on the page joins it: the row is drawn
        // again with the file in it. The day on show counts entries, so it
        // does not grow.
        if (item.group_id) {
            const host = container.querySelector(`.item[data-group="${CSS.escape(item.group_id)}"]`);
            if (host) {
                const joined = buildItemEl(host._item, [...host._files, item]);
                host.replaceWith(joined);
                safeCreateIcons(joined);
                return;
            }
        }

        if (!item.pinned) newItemIds.add(item.id);

        const el = buildItemEl(item);

        if (item.pinned) {
            container.prepend(el);
        } else {
            const existing = container.querySelectorAll(".item");
            let insertBefore = null;
            for (let i = 0; i < existing.length; i++) {
                if (!existing[i].querySelector(".icon-btn.pinned")) {
                    insertBefore = existing[i];
                    break;
                }
            }
            if (insertBefore) {
                container.insertBefore(el, insertBefore);
            } else {
                container.appendChild(el);
            }
        }

        safeCreateIcons(el);
        if (item.uploader !== uploader) playChime();
        syncTimeline();
        if (view.mode === "day") {
            rangeShown += 1;
            showRange();
        }

    } else if (item.uploader !== uploader) {
        if (!item.pinned) newItemIds.add(item.id);
        unreadChannels.add(item.channel);
        renderChannels();
    }
});

socket.on("delete-item", id => {
    // Sent to the trash: it joins that list once the server has it.
    if (inTrash()) {
        trashChanged();
        return;
    }
    forgetRow(id);
});

// Put back — here or on another page: back in its channel, and that channel
// marked where it is not the one on show.
socket.on("item-restored", ({ channel: backTo }) => {
    if (backTo !== channel) {
        unreadChannels.add(backTo);
        renderChannels();
    } else if (!inTrash()) {
        load();
        timelineChanged();
    }
    trashChanged();
});

// Something went into the trash, came out of it, or was taken from it.
socket.on("trash-changed", trashChanged);


socket.on("item-updated", ({ id, title, content, edited_at }) => {
    const itemEl = document.querySelector(`.item[data-item-id="${id}"]`);
    if (!itemEl) return;

    if (edited_at && itemEl._item) {
        itemEl._item.edited_at = edited_at;
        markEdited(itemEl, edited_at);
    }

    if (title !== undefined) {
        const titleEl = document.getElementById("item-title-" + id);
        if (titleEl) {
            titleEl.textContent = title;
            titleEl.title = title;
            titleEl.style.display = title ? "" : "none";
        }
        if (itemEl._item) itemEl._item.title = title;
    }

    if (content !== undefined) {
        const leftEl = itemEl.querySelector(".left");
        // not while it is being edited right here
        if (!leftEl || leftEl.querySelector(".edit-textarea")) return;

        leftEl._value = content;
        if (itemEl._item) itemEl._item.content = content;
        setLine(itemEl);

        const body = itemEl.querySelector(".item-body");
        delete body.dataset.filled;
        if (itemEl.classList.contains("expanded")) {
            body.replaceChildren();
            fillBody(itemEl);
        }
    }
});
socket.on("seen-update", ({ id, count }) => {
    const el = document.getElementById("seen-" + id);
    if (!el) return;
    if (count >= 2) {
        el.querySelector(".seen-num").innerText = count;
        el.style.display = "";
    }
});

socket.on("user-count", count => {
    const el = document.getElementById("onlineCount");
    if (el) el.textContent = `● ${count} online`;
});

socket.on("connect_error", err => {
    // The server restarted and dropped the session: this page is a
    // visitor again and has to sign back in.
    if (err && err.message === "Unauthorized") window.location.href = "/login";
});

socket.on("item-moved", ({ id, channel: toChannel }) => {
    if (toChannel !== channel) {
        // item left this channel — remove it from view
        load();
        timelineChanged();
    }
});

socket.on("channel-added", (ch) => {
    if (!channels.find(c => c.name === ch.name)) {
        channels.push(ch);
        renderChannels();
    }
});

socket.on("channel-deleted", ({ name }) => {
    channels = channels.filter(c => c.name !== name);
    if (channel === name) {
        channel = channels.length ? channels[0].name : null;
        load();
    }
    renderChannels();
    highlight();
});

socket.on("channel-cleared", ({ name }) => {
    // Someone cleared this channel — reload if we're viewing it. Pinned items
    // survive on the server, so load() naturally re-renders them.
    if (channel === name) {
        load();
        timelineChanged();
    }
});

socket.on("channel-renamed", ({ oldName, newName }) => {
    channels = channels.map(c => c.name === oldName ? { ...c, name: newName } : c);
    if (channel === oldName) channel = newName;
    renderChannels();
    highlight();
});

socket.on("channel-pin-update", ({ name, pinned }) => {
    if (pinned) {
        channels = channels.map(c => c.name === name ? { ...c, pinned } : c);
        channels.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
        renderChannels();
        highlight();
    } else {
        loadChannels();
    }
});

// Searching on every keystroke floods the server, and lets an older, slower
// answer land on top of a newer one: wait for a pause, and keep only the
// answer that still matches the question in the box.
let searchTimer = null;
let searchSeq = 0;

document.getElementById("search").addEventListener("input", e => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(e.target.value), 200);
});

async function runSearch(raw) {
    const q = raw.trim();
    const box = document.getElementById("search");

    if (!q) {
        searchSeq++; // whatever is still in flight is no longer the question
        document.getElementById("loadMoreWrapper").style.display = "none";
        highlight();
        load();
        return;
    }

    document.querySelectorAll(".channels button")
        .forEach(b => b.classList.remove("active"));
    document.getElementById("trashBtn").classList.remove("active");

    document.getElementById("loadMoreWrapper").style.display = "none";

    const seq = ++searchSeq;
    // The query is a path segment: a "/", "?" or "%" typed into the box has
    // to arrive as text.
    const res = await fetch(`/search/${encodeURIComponent(q)}`).catch(() => null);
    if (!res || !res.ok) return;

    const data = await res.json().catch(() => []);
    if (seq !== searchSeq || box.value.trim() !== q) return;
    renderGrouped(data, res.headers.get("x-search-truncated") === "1");
    showRange();
}
// A paste anywhere on the page goes into the box, as it does in a chat: the
// files become chips, the text joins what is typed. A paste into another
// field — the search, a title being edited, a dialog — is that field's own.
document.addEventListener("paste", e => {
    const active = document.activeElement;
    const inField = active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable);
    if (inField && active !== composer) return;

    const data = e.clipboardData;
    if (!data) return;

    const files = [];
    for (const item of data.items) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (!file) continue;
        // A picture off a clipboard has no name worth keeping: it gets one.
        files.push(/^image\./i.test(file.name) || !file.name
            ? new File([file], `pasted-${Date.now()}.${item.type.split("/")[1] || "png"}`, { type: item.type || file.type })
            : file);
    }

    const text = data.getData("text/plain") || data.getData("text") || "";

    // The trash is on show and something is pasted: back to the list, where the box is.
    if (inTrash() && (files.length || text)) leaveTrashForBox();
    // A file copied in Finder comes with its name as its text, and that is
    // no note. Text goes with files only when what was copied was more than
    // a file — a picture with its caption.
    const takeText = !files.length || [...data.types].includes("text/html");

    if (!files.length) {
        // Into the box itself, plain text is the browser's own insertion.
        if (active === composer || !takeText || !text) return;
    } else {
        // The browser would put a file's name into the box as text.
        e.preventDefault();
        composer.focus({ preventScroll: true });
        addFiles(files);
        if (!takeText) return;
    }
    if (!text) return;

    e.preventDefault();
    composer.focus({ preventScroll: true });
    // At the cursor, as a paste goes in.
    composer.setRangeText(text, composer.selectionStart, composer.selectionEnd, "end");
    composer.dispatchEvent(new Event("input", { bubbles: true }));
});

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/* ── The box ────────────────────────────────────────────────────
   What is typed and pasted waits in the box until it is sent, all of it as
   one entry. A pasted file cannot wait in the browser — it may be a
   gigabyte — so it goes to the server at once and waits there, in the data
   directory's .tmp; the box holds only its id, a name and a size. What is in
   the box outlives a reload: the text in this browser's storage, and the
   chips with it — the files are still where they were put. */

const DRAFT_KEY = "instbyte_draft";
const draftFiles = document.getElementById("draftFiles");
const sendBtn = document.getElementById("sendBtn");

// The files waiting in the box, each { name, size, state }:
//   uploading  on its way to the server, the file itself still in hand
//   ready      waiting on the server under `id`
//   failed     not taken — `reason` says why; it can be tried again
const draft = { files: [] };
let sending = false;
let draftTimer = null;

// One file over the wire, to wait on the server. `onProgress` hears what
// share of it has gone; `onStart` gets the request, to be able to call it
// off. Resolves with the HTTP status (0 when the connection failed), the
// server's reason when it said no, the pause it asks for when it is
// limiting, and — when it took the file — { id, name, size } as `staged`.
function stageFile(file, onProgress = () => {}, onStart = () => {}) {
    return new Promise(resolve => {
        const form = new FormData();
        form.append("file", file);

        const xhr = new XMLHttpRequest();
        xhr.open("POST", "/stage", true);

        // Stall detection — if no progress for 30s, the connection is dead.
        // Not xhr.timeout: that would kill legitimate large file uploads on
        // slow LANs. The last progress event is what is watched instead.
        const STALL_MS = 30_000;
        let stalled = false;
        let stallTimer = null;
        const settle = result => {
            clearTimeout(stallTimer);
            resolve(result);
        };
        const resetStallTimer = () => {
            clearTimeout(stallTimer);
            stallTimer = setTimeout(() => {
                stalled = true;
                xhr.abort();
            }, STALL_MS);
        };

        xhr.upload.onprogress = e => {
            if (e.lengthComputable) onProgress(e.loaded / e.total);
            resetStallTimer(); // data is moving, push the timer out
        };

        xhr.onload = () => {
            let staged = null;
            let error = "";
            try {
                const body = JSON.parse(xhr.responseText);
                error = String(body.error || "");
                if (typeof body.id === "string") {
                    staged = { id: body.id, name: String(body.name || file.name), size: Number(body.size) || file.size };
                }
            } catch (e) { /* not JSON */ }
            settle({ status: xhr.status, error, retryAfter: Number(xhr.getResponseHeader("Retry-After")), staged });
        };

        xhr.onerror = () => settle({ status: 0, error: "" });
        xhr.onabort = () => settle({ status: 0, error: stalled ? "the transfer stalled" : "cancelled" });

        resetStallTimer(); // start timer — covers stall before first progress
        xhr.send(form);
        onStart(xhr);
    });
}

// What was in the box when the page last went away, put back.
function readDraft() {
    let saved;
    try {
        saved = JSON.parse(localStorage.getItem(DRAFT_KEY) || "null");
    } catch (e) {
        return; // no draft anyone wrote: an empty box
    }
    if (!saved || typeof saved !== "object") return;

    if (typeof saved.text === "string") composer.value = saved.text;
    draft.files = (Array.isArray(saved.files) ? saved.files : [])
        .filter(file => file && typeof file.id === "string" && typeof file.name === "string")
        .map(file => ({ id: file.id, name: file.name, size: Number(file.size) || 0, state: "ready", progress: 0 }));
}

// Only what is already waiting on the server can be found again after a
// reload; a file still on its way, or one that was not taken, is this page's
// alone.
function saveDraft() {
    clearTimeout(draftTimer);
    draftTimer = null;
    const kept = {
        text: composer.value,
        files: draft.files
            .filter(file => file.state === "ready")
            .map(({ id, name, size }) => ({ id, name, size })),
    };
    try {
        if (!kept.text && !kept.files.length) localStorage.removeItem(DRAFT_KEY);
        else localStorage.setItem(DRAFT_KEY, JSON.stringify(kept));
    } catch (e) { /* storage full or closed: the box still works until the page goes */ }
}

const saveDraftSoon = () => {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraft, 300);
};

// The chips, one per file, each saying how far along its file is.
function renderDraft() {
    draftFiles.replaceChildren();

    draft.files.forEach((file, index) => {
        const chip = document.createElement("span");
        chip.className = "chip " + file.state;
        chip.title = file.state === "failed"
            ? `${file.name} was not uploaded — ${file.reason}. Press it to try again.`
            : file.name;
        if (file.state === "failed") chip.onclick = () => retryFile(index);

        const glyph = document.createElement("i");
        glyph.dataset.lucide = fileIcon(file.name);
        const name = document.createElement("span");
        name.className = "chip-name";
        name.textContent = file.name;
        const state = document.createElement("span");
        state.className = "chip-size";
        chip.append(glyph, name, state);

        const remove = document.createElement("button");
        remove.className = "chip-x";
        remove.type = "button";
        remove.title = "Remove";
        remove.innerHTML = '<i data-lucide="x"></i>';
        remove.onclick = () => removeFile(index);
        chip.appendChild(remove);

        draftFiles.appendChild(chip);
        showProgress(index);
    });

    draftFiles.classList.toggle("has-files", draft.files.length > 0);
    safeCreateIcons(draftFiles);
    updateSend();
}

// What the chip of a file says about how far its file is.
function showProgress(index) {
    const file = draft.files[index];
    const chip = draftFiles.children[index];
    if (!file || !chip) return;

    const label = chip.querySelector(".chip-size");
    if (file.state === "uploading") {
        const percent = Math.round(file.progress * 100);
        chip.style.setProperty("--progress", percent + "%");
        label.textContent = file.waiting ? `waiting ${file.waiting}s` : file.progress ? percent + "%" : "…";
    } else if (file.state === "ready") {
        label.textContent = formatSize(file.size);
    } else {
        label.textContent = "not uploaded";
    }
}

// The button is lit when there is something to send and nothing is still on
// its way up — an entry goes whole.
function updateSend() {
    const onItsWay = draft.files.some(file => file.state === "uploading");
    const something = composer.value.trim() !== "" || draft.files.some(file => file.state === "ready");
    sendBtn.disabled = sending || onItsWay || !something;
    sendBtn.title = sending ? "Sending" : onItsWay ? "Still uploading" : "Send";
}

// Files for the box — pasted, dropped, or picked. Each goes to the server
// now and waits there; one at a time, its chip saying how far it is.
function addFiles(files) {
    // The box is not on show in the trash: back to the list first.
    leaveTrashForBox();
    const added = [...files]
        .filter(file => file && typeof file.size === "number")
        .map(file => ({ name: file.name || "file", size: file.size, state: "uploading", progress: 0, file }));
    if (!added.length) return;

    draft.files.push(...added);
    renderDraft();
    saveDraft();
    pump();
}

// The queue: every file still to go up, in turn. One pump at a time.
let pumping = false;

async function pump() {
    if (pumping) return;
    pumping = true;
    try {
        for (const file of draft.files) {
            if (file.state === "uploading" && file.file) await putUp(file);
        }
    } finally {
        pumping = false;
        saveDraft();
    }
}

// One file's turn: up, and — where the server asks for a pause — again after it.
async function putUp(file) {
    const at = () => draft.files.indexOf(file);
    const onProgress = share => { file.progress = share; showProgress(at()); };
    const onStart = xhr => { file.xhr = xhr; };

    let outcome = await stageFile(file.file, onProgress, onStart);

    // The server takes 60 drops per 5 minutes from one address — a folder of
    // photos is more than that. Wait for the window to open and try once more.
    if (outcome.status === 429 && at() >= 0) {
        const wait = Math.min(outcome.retryAfter || 30, 300);
        for (let left = wait; left > 0 && at() >= 0; left--) {
            file.waiting = left;
            showProgress(at());
            await sleep(1000);
        }
        file.waiting = 0;
        outcome = await stageFile(file.file, onProgress, onStart);
    }

    // Taken back out of the box while it was on its way: what the server
    // kept of it goes too.
    if (at() < 0) {
        if (outcome.staged) fetch("/stage/" + encodeURIComponent(outcome.staged.id), { method: "DELETE" }).catch(() => null);
        return;
    }

    if (outcome.status >= 200 && outcome.status < 300 && outcome.staged) {
        Object.assign(file, outcome.staged, { state: "ready", progress: 0, file: null, xhr: null });
        if (navigator.vibrate) navigator.vibrate([50]);
    } else {
        file.state = "failed";
        file.reason = outcome.status === 413 ? "too large for the server"
            : outcome.error || (outcome.status ? `HTTP ${outcome.status}` : "no connection to the server");
    }
    renderDraft();
}

// Taken back out of the box. What was waiting on the server goes too, and
// what was on its way is called off.
function removeFile(index) {
    const [file] = draft.files.splice(index, 1);
    if (!file) return;

    if (file.xhr) file.xhr.abort();
    if (file.state === "ready") fetch("/stage/" + encodeURIComponent(file.id), { method: "DELETE" }).catch(() => null);
    renderDraft();
    saveDraft();
}

// A file that was not taken is tried again when its chip is pressed — while
// this page still holds the file itself.
function retryFile(index) {
    const file = draft.files[index];
    if (!file || file.state !== "failed" || !file.file) return;

    Object.assign(file, { state: "uploading", progress: 0, waiting: 0, reason: "" });
    renderDraft();
    pump();
}

// Shared at once, not through the box: a frame saved from a broadcast, a
// note too long to be a note. What the server refuses is said.
async function uploadFiles(files, overrideChannel) {
    const targetChannel = overrideChannel || channel;
    for (const file of files) {
        const form = new FormData();
        form.append("file", file);
        form.append("channel", targetChannel);
        form.append("uploader", uploader);

        const res = await fetch("/upload", { method: "POST", body: form }).catch(() => null);
        if (!res || !res.ok) notice(`${failureNotice(res)} — ${file.name}`);
    }
}

// What was in the box when this page last went away is back in it now.
readDraft();
renderDraft();
fitComposer();

const overlay = document.getElementById("dragOverlay");
let dragCounter = 0;

/* DRAG ENTER */
document.addEventListener("dragenter", e => {
    e.preventDefault();
    dragCounter++;
    overlay.style.display = "flex";
});

/* DRAG LEAVE */
document.addEventListener("dragleave", e => {
    dragCounter--;
    if (dragCounter <= 0) {
        overlay.style.display = "none";
        dragCounter = 0;
    }
});


function addChannelHandler() {
    return async () => {
        if (channels.length >= 10) { say("Up to 10 channels fit here. Delete one to add another."); return; }
        const name = (await askText({ title: "New channel", placeholder: "Channel name", ok: "Create", maxLength: 64 }))?.trim();
        if (!name) return;

        const res = await fetch("/channels", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name })
        });

        if (!res.ok) { say(await serverSays(res)); return; }
        await loadChannels();
    };
}

document.getElementById("addChannelBtn").onclick = addChannelHandler();
document.getElementById("addChannelBtnDesktop").onclick = addChannelHandler();

async function loadChannels() {
    const res = await fetch("/channels");
    const data = await res.json();
    // A failed request answers with an error object, not with a list.
    channels = Array.isArray(data) ? data : []; // [{ id, name, pinned }]
    if (!channel && channels.length) channel = channels[0].name;
    renderChannels();
    highlight();
}


function renderChannels() {
    const container = document.getElementById("channels");
    container.innerHTML = "";

    channels.forEach(ch => {
        const btn = document.createElement("button");
        btn.id = "ch-" + ch.name;

        btn.onclick = (e) => {
            if (e.target.classList.contains("ch-more")) return;
            setChannel(ch.name);
        };

        btn.appendChild(document.createTextNode(ch.name));

        if (ch.pinned) {
            const dot = document.createElement("span");
            dot.className = "ch-pin-dot";
            dot.title = "Pinned — protected from deletion";
            btn.appendChild(dot);
        }

        if (unreadChannels.has(ch.name)) {
            const unread = document.createElement("span");
            unread.className = "ch-unread-dot";
            btn.appendChild(unread);
        }

        const more = document.createElement("span");
        more.className = "ch-more";
        more.innerText = "⋯";
        more.title = "Channel options";
        more.onclick = (e) => {
            e.stopPropagation();
            showChannelMenu(e, ch);
        };
        btn.appendChild(more);

        btn.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            showChannelMenu(e, ch);
        });

        if (ch.name === channel) btn.classList.add("active");
        container.appendChild(btn);
    });

}

function showChannelMenu(e, ch) {
    const menu = document.getElementById("channelMenu");

    menu.innerHTML = `
    <button onclick="toggleChannelPin('${ch.name}')">
      <i data-lucide="${ch.pinned ? "pin-off" : "pin"}"></i>${ch.pinned ? "Unpin channel" : "Pin channel"}
    </button>
    <div class="menu-divider"></div>
    <button onclick="renameChannelPrompt('${ch.name}')"><i data-lucide="pencil-line"></i>Rename</button>
    <button onclick="clearChannel('${ch.name}')"><i data-lucide="eraser"></i>Clear channel</button>
    <button class="${ch.pinned ? "muted" : "danger"}"
      ${ch.pinned ? "" : `onclick="deleteChannel('${ch.name}')"`}>
      <i data-lucide="trash-2"></i>Delete${ch.pinned ? " (pinned)" : ""}
    </button>
  `;
    safeCreateIcons(menu);

    if (window.innerWidth <= 640) {
        // mobile — bottom sheet, no positioning needed
        menu.classList.add("open");
        openBottomSheet(menu);
    } else {
        // desktop — position by click coordinates
        menu.style.top = e.clientY + "px";
        menu.style.left = e.clientX + "px";
        menu.classList.add("open");
        requestAnimationFrame(() => {
            const rect = menu.getBoundingClientRect();
            if (rect.right > window.innerWidth - 8)
                menu.style.left = (e.clientX - rect.width) + "px";
            if (rect.bottom > window.innerHeight - 8)
                menu.style.top = (e.clientY - rect.height) + "px";
        });
    }
}

document.addEventListener("click", () => {
    closeAllBottomSheets();
});

document.addEventListener("contextmenu", (e) => {
    if (!e.target.closest("#channels"))
        document.getElementById("channelMenu").classList.remove("open");
});

async function toggleChannelPin(name) {
    await fetch(`/channels/${name}/pin`, { method: "POST" });
}

async function renameChannelPrompt(name) {
    const newName = (await askText({ title: "Rename channel", value: name, ok: "Rename", maxLength: 64 }))?.trim();
    if (!newName || newName === name) return;

    const res = await fetch("/channels/" + name, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newName.trim() })
    });

    if (!res.ok) { say(await serverSays(res)); }
}

async function deleteChannel(name) {
    const confirmed = await askConfirm({
        title: `Delete "${name}"?`,
        message: "Every item in it is removed for good.",
        ok: "Delete", danger: true
    });
    if (!confirmed) return;

    const res = await fetch("/channels/" + name, { method: "DELETE" });
    if (!res.ok) { say(await serverSays(res)); }
}

async function clearChannel(name) {
    // Ask the server how many unpinned items there are so the confirm is honest.
    const info = await fetch(`/items/${name}?page=1`).then(r => r.json()).catch(() => null);
    const count = info ? info.total : 0;
    if (!count) { say(`"${name}" has no unpinned items to clear.`); return; }

    const confirmed = await askConfirm({
        title: `Clear ${count} item${count === 1 ? "" : "s"} from "${name}"?`,
        message: "Pinned items are kept. This cannot be undone.",
        ok: "Clear", danger: true
    });
    if (!confirmed) return;

    const res = await fetch(`/channels/${name}/clear`, { method: "POST" });
    if (!res.ok) { say(await serverSays(res)); }
}

/* DRAG OVER */
document.addEventListener("dragover", e => {
    e.preventDefault();
});

/* DROP ANYWHERE */
document.addEventListener("drop", async e => {
    e.preventDefault();
    overlay.style.display = "none";
    dragCounter = 0;

    const files = e.dataTransfer.files;
    if (!files.length) return;
    // Dropped files wait in the box, like pasted ones, until they are sent.
    composer.focus({ preventScroll: true });
    addFiles(files);
});

// ========================
// KEYBOARD SHORTCUTS
// ========================
document.addEventListener("keydown", e => {
    // A dialog has the keyboard while it is open.
    if (dialogOpen()) return;

    const active = document.activeElement;
    const isTyping = active && (active.id === "msg" || active.id === "search");
    const inTextField = active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA");

    // Ctrl/Cmd + Enter — send message (only when msg is focused)
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        if (active && active.id === "msg") {
            e.preventDefault();
            e.stopPropagation();
            sendText();
        }
        return;
    }

    // Ctrl/Cmd + K — focus message input
    if ((e.ctrlKey || e.metaKey) && e.key === "k") {
        if (!isTyping) {
            e.preventDefault();
            document.getElementById("msg").focus();
        }
        return;
    }

    // / — focus search (not while typing: "/" is a character too)
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !inTextField) {
        e.preventDefault();
        const search = document.getElementById("search");
        search.focus();
        search.select();
        return;
    }

    // Tab — cycle channels
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        if (!channels.length) return;
        const currentIndex = channels.findIndex(c => c.name === channel);
        const nextIndex = (currentIndex + 1) % channels.length;
        setChannel(channels[nextIndex].name);
        return;
    }

    // Escape — close state in priority order
    if (e.key === "Escape") {

        // The timeline's drawer, where it is one.
        if (document.getElementById("timeline").classList.contains("open")) {
            closeTimeline();
            return;
        }

        // 0. fold the item that is unfolded — unless the key is meant for a
        //    field inside it, such as the box it is being edited in, or it
        //    has a preview open, which closes first
        const open = document.querySelector(".item.expanded");
        const inAField = open && active !== open && open.contains(active)
            && (/^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName) || active.isContentEditable);
        if (open && !inAField && !open.querySelector(".preview-panel.open")) {
            collapseItems();
            return;
        }

        // 1. blur any focused input first
        if (active && (active.id === "msg" || active.id === "search")) {
            if (active.id === "search" && active.value) {
                active.value = "";
                highlight();
                load();
            }
            active.blur();
            return;
        }

        // 2. close open preview
        if (openPreviewId) {
            const panel = document.getElementById("preview-" + openPreviewId);
            const btn = document.getElementById("prevbtn-" + openPreviewId);
            if (panel) panel.classList.remove("open");
            if (btn) btn.classList.remove("preview-active");
            openPreviewId = null;
            return;
        }

        // 3. close the row's menu
        if (openDropdown) {
            closeMoreMenu();
            return;
        }

        // 4. close context menu
        const contextMenu = document.getElementById("channelMenu");
        if (contextMenu.classList.contains("open")) {
            contextMenu.classList.remove("open");
            return;
        }

        // 5. close QR card
        const qrCard = document.getElementById("qrCard");
        if (qrCard.classList.contains("open")) {
            qrCard.classList.remove("open");
            return;
        }
    }

    // All remaining shortcuts — skip if typing
    if (isTyping) return;

});

// Create shared backdrop for bottom sheets
const bottomSheetBackdrop = document.createElement('div');
bottomSheetBackdrop.className = 'bottom-sheet-backdrop';
document.body.appendChild(bottomSheetBackdrop);

function openBottomSheet(el) {
    bottomSheetBackdrop.classList.add('open');
    bottomSheetBackdrop.onclick = () => closeAllBottomSheets();
}

function closeAllBottomSheets() {
    bottomSheetBackdrop.classList.remove('open');
    // close context menu
    document.getElementById('channelMenu').classList.remove('open');
    // close a row's menu, where one is open
    closeMoreMenu();
}

// ============================================================
// BROADCAST
// ============================================================

// The button's two states: what it starts, and what stops it.
function setBroadcastButton(live) {
    const startBtn = document.getElementById('startBroadcastBtn');
    if (!startBtn) return;
    const [icon, text] = live ? ['square', 'Stop'] : ['screen-share', 'Broadcast'];
    startBtn.innerHTML = `<i data-lucide="${icon}"></i><span>${text}</span>`;
    if (typeof lucide !== "undefined") lucide.createIcons({ nodes: [startBtn] });
    startBtn.classList.toggle('is-live', live);
    startBtn.title = live ? 'Stop sharing your screen' : 'Broadcast: share your screen live with everyone on this page';
    startBtn.onclick = live ? stopBroadcast : startBroadcast;
}

/** What Broadcast is, said before anything is shared: every time, since what
 *  comes next is the system's own prompt for a screen. True to go on. */
function explainBroadcast() {
    if (inDesktop) {
        return askConfirm({
            title: 'Broadcast',
            message: 'Broadcast shares your screen live with everyone who has this page open on the network. They watch it in a floating window, and can save a frame to a channel or raise a hand.\n\nThis app window cannot share a screen. To broadcast, open this page in a browser on this Mac, and press Broadcast there.',
            ok: 'Open in browser'
        });
    }
    return askConfirm({
        title: 'Broadcast your screen',
        message: 'Broadcast shares your screen live with everyone who has this page open on the network. They watch it in a floating window, and can save a frame to a channel or raise a hand.\n\nNext, the browser asks which screen or window to share. It runs until you press Stop.',
        ok: 'Start broadcasting'
    });
}

async function startBroadcast() {
    if (!window.isSecureContext) {
        showBroadcastSecureWarning();
        return;
    }

    const statusRes = await fetch('/broadcast/status');
    const status = await statusRes.json();
    if (status.live) {
        say(`${status.uploader} is already broadcasting. Only one broadcast at a time.`);
        return;
    }

    if (!(await explainBroadcast())) return;
    if (inDesktop) {
        // The shell opens this page in the default browser: there is nothing to start here.
        appLink('open-in-browser');
        return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
        say('This browser cannot share a screen, so Broadcast does not work here.');
        return;
    }

    const channelNames = channels.map(c => c.name);
    broadcastChannel = channelNames.includes('general') ? 'general' : channelNames[0];

    let stream;
    try {
        stream = await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: { ideal: 30 }, width: { ideal: 1920 }, height: { ideal: 1080 } },
            audio: true
        });

        // Mix in microphone if available; failure is silent, and the broadcast goes on without it
        try {
            const micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
            micStream.getAudioTracks().forEach(track => stream.addTrack(track));
        } catch (e) {
            // Mic denied or unavailable: continue without it
        }
    } catch (e) {
        // Choosing nothing in the browser's prompt, or closing it, is a choice
        // and is not reported. Anything else is: a click that does nothing
        // tells nobody why.
        if (!e || e.name !== 'NotAllowedError') {
            say(`The screen could not be shared: ${(e && (e.message || e.name)) || e}.`);
        }
        return;
    }

    const startRes = await fetch('/broadcast/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploader, channel: broadcastChannel, socketId: socket.id })
    });

    if (!startRes.ok) {
        const err = await startRes.json().catch(() => null);
        say((err && err.error) || 'Could not start broadcast');
        stream.getTracks().forEach(t => t.stop());
        return;
    }

    const startData = await startRes.json();
    broadcastOwnerToken = startData.ownerToken || null;

    broadcastStream = stream;
    isBroadcasting = true;

    try {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        await audioCtx.resume();
    } catch (e) { }

    setBroadcastButton(true);

    stream.getVideoTracks()[0].addEventListener('ended', () => {
        stopBroadcast();
    });
}

async function stopBroadcast() {
    if (!isBroadcasting) return;

    isBroadcasting = false;

    // Reset UI immediately, before any async call that might fail
    setBroadcastButton(false);

    // Close all peer connections to viewers
    peerConnections.forEach(pc => pc.close());
    peerConnections.clear();

    if (broadcastStream) {
        broadcastStream.getTracks().forEach(t => t.stop());
        broadcastStream = null;
    }

    // Best effort: the server may already be down
    try {
        await fetch('/broadcast/end', {
            method: 'POST',
            headers: broadcastOwnerToken ? { 'x-broadcast-token': broadcastOwnerToken } : {}
        });
    } catch (e) { }
    broadcastOwnerToken = null;
}

// Called when broadcaster gets notified a new viewer joined
async function handleViewerJoined(viewerId) {
    if (!broadcastStream) return;

    const pc = new RTCPeerConnection(STUN_SERVERS);
    peerConnections.set(viewerId, pc);

    // Add all tracks from the screen share stream
    broadcastStream.getTracks().forEach(track => {
        pc.addTrack(track, broadcastStream);
    });

    // Send ICE candidates to this viewer as they're discovered
    pc.onicecandidate = ({ candidate }) => {
        if (candidate) {
            socket.emit('webrtc-ice', { candidate, targetId: viewerId });
        }
    };

    pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            pc.close();
            peerConnections.delete(viewerId);
        }
    };

    // Create and send offer to viewer
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit('webrtc-offer', { offer, viewerId });
}

function showBroadcastBar(data) {
    const bar = document.getElementById('broadcastBar');
    const label = document.getElementById('broadcastLabel');
    const endBtn = document.getElementById('broadcastEndBtn');
    const joinBtn = document.getElementById('broadcastJoinBtn');

    if (!bar) return;

    label.textContent = `${data.uploader} is broadcasting their screen`;
    joinBtn.title = `Watch ${data.uploader}'s screen live`;
    bar.style.display = 'block';

    // Show end button only to the broadcaster
    if (data.uploader === uploader) {
        endBtn.style.display = 'inline-block';
        joinBtn.style.display = 'none';
    } else {
        endBtn.style.display = 'none';
        joinBtn.style.display = 'inline-block';
    }
}

function hideBroadcastBar() {
    const bar = document.getElementById('broadcastBar');
    if (!bar) return;

    // Show ended toast for 5 seconds then hide bar
    const label = document.getElementById('broadcastLabel');
    label.textContent = 'Broadcast ended';

    setTimeout(() => {
        bar.style.display = 'none';
    }, 5000);
}

function joinBroadcast() {
    const panel = document.getElementById('viewerPanel');
    const label = document.getElementById('viewerLabel');
    if (!panel) return;

    label.textContent = `${document.getElementById('broadcastLabel').textContent}`;
    panel.style.display = 'flex';

    // Hide join button while viewing
    const joinBtn = document.getElementById('broadcastJoinBtn');
    if (joinBtn) joinBtn.style.display = 'none';

    // Top right again on each join. On a wide window it hangs from under the
    // header and the bar of the broadcast, which carries the way out of it; a
    // phone has it as a sheet from the bottom.
    panel.style.left = '';
    panel.style.top = '';
    panel.style.right = '20px';
    if (getComputedStyle(panel).top !== 'auto') {
        const bar = document.querySelector(".topbar");
        panel.style.top = `${Math.round(bar.getBoundingClientRect().height) + 12}px`;
    }

    makeDraggable(panel);
    socket.emit('broadcast-join');
}

function leaveBroadcast() {
    const panel = document.getElementById('viewerPanel');
    if (panel) panel.style.display = 'none';

    // Restore join button
    const joinBtn = document.getElementById('broadcastJoinBtn');
    if (joinBtn) joinBtn.style.display = 'inline-block';

    // Reset audio button to muted state
    const audioBtn = document.getElementById('audioToggleBtn');
    if (audioBtn) {
        setIcon(audioBtn, 'volume-x');
        audioBtn.title = 'Unmute audio';
    }

    // Clean up viewer peer connection
    if (viewerPeerConnection) {
        viewerPeerConnection.close();
        viewerPeerConnection = null;
    }
    broadcasterId = null;

    // Stop video stream and reset audio on viewer element
    const video = document.getElementById('viewerFrame');
    if (video) {
        video.srcObject = null;
        video.muted = true;
    }
}

async function captureToChannel() {
    const video = document.getElementById('viewerFrame');
    if (!video || !video.srcObject) return;

    // Draw current video frame to canvas and convert to blob
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 1280;
    canvas.height = video.videoHeight || 720;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    canvas.toBlob((blob) => {
        if (!blob) return;
        const file = new File([blob], `broadcast-${Date.now()}.jpg`, { type: 'image/jpeg' });
        uploadFiles([file], broadcastChannel);
    }, 'image/jpeg', 0.9);
}

function raiseHand() {
    socket.emit('broadcast-reaction', { from: uploader });

    // Visual feedback for the person raising hand
    const toast = document.createElement('div');
    toast.className = 'raise-hand-toast';
    toast.textContent = '✋ Raised hand';
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 2000);
}

function showBroadcastSecureWarning() {
    const bar = document.getElementById('broadcastBar');
    const label = document.getElementById('broadcastLabel');
    if (!bar || !label) return;

    bar.style.display = 'block';
    label.innerHTML = `Broadcasting requires HTTPS or localhost. 
        <a href="https://github.com/mohitgauniyal/instbyte#reverse-proxy" 
           target="_blank" 
           style="color:#60a5fa;text-decoration:underline">
           Learn more
        </a>`;

    // Hide after 6 seconds
    setTimeout(() => {
        bar.style.display = 'none';
        label.textContent = 'Someone is broadcasting their screen';
    }, 6000);
}

function toggleMinimize() {
    const panel = document.getElementById('viewerPanel');
    if (!panel) return;
    panel.classList.toggle('minimized');
}

function toggleAudio() {
    const video = document.getElementById('viewerFrame');
    const btn = document.getElementById('audioToggleBtn');
    if (!video || !btn) return;

    video.muted = !video.muted;
    setIcon(btn, video.muted ? 'volume-x' : 'volume-2');
    btn.title = video.muted ? 'Unmute audio' : 'Mute audio';
}

function makeDraggable(panel) {
    const header = panel.querySelector('.viewer-panel-header');
    if (!header) return;

    let isDragging = false;
    let startX, startY, startLeft, startTop;

    header.addEventListener('mousedown', (e) => {
        // Don't drag if clicking a button
        if (e.target.tagName === 'BUTTON') return;

        isDragging = true;
        startX = e.clientX;
        startY = e.clientY;

        const rect = panel.getBoundingClientRect();
        startLeft = rect.left;
        startTop = rect.top;

        // Switch from right-anchored to left-anchored positioning
        panel.style.right = 'auto';
        panel.style.left = startLeft + 'px';
        panel.style.top = startTop + 'px';

        e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
        if (!isDragging) return;

        const dx = e.clientX - startX;
        const dy = e.clientY - startY;

        let newLeft = startLeft + dx;
        let newTop = startTop + dy;

        // Keep within viewport
        newLeft = Math.max(0, Math.min(newLeft, window.innerWidth - panel.offsetWidth));
        newTop = Math.max(0, Math.min(newTop, window.innerHeight - panel.offsetHeight));

        panel.style.left = newLeft + 'px';
        panel.style.top = newTop + 'px';
    });

    document.addEventListener('mouseup', () => {
        isDragging = false;
    });
}

// ─── SOCKET LISTENERS ────────────────────────────────────────

socket.on('broadcast-started', (data) => {
    showBroadcastBar(data);
});

socket.on('broadcast-ended', () => {
    hideBroadcastBar();
    leaveBroadcast();

    if (isBroadcasting) {
        isBroadcasting = false;
        const startBtn = document.getElementById('startBroadcastBtn');
        if (startBtn) {
            startBtn.textContent = '📡 Broadcast';
            startBtn.classList.remove('is-live');
            startBtn.onclick = startBroadcast;
        }
    }
});

// ─── WEBRTC — BROADCASTER SIDE ───────────────────────────────

// A new viewer joined — broadcaster initiates peer connection
socket.on('webrtc-viewer-joined', ({ viewerId }) => {
    if (!isBroadcasting) return;
    handleViewerJoined(viewerId);
});

// Broadcaster receives answer from a viewer
socket.on('webrtc-answer', async ({ answer, viewerId }) => {
    const pc = peerConnections.get(viewerId);
    if (!pc) return;
    try {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
    } catch (e) {
        console.error('Error setting remote description on broadcaster:', e);
    }
});

// ─── WEBRTC — VIEWER SIDE ────────────────────────────────────

// Viewer receives offer from broadcaster
socket.on('webrtc-offer', async ({ offer, broadcasterId: bid }) => {
    broadcasterId = bid;

    // Clean up any existing peer connection
    if (viewerPeerConnection) {
        viewerPeerConnection.close();
        viewerPeerConnection = null;
    }

    const pc = new RTCPeerConnection(STUN_SERVERS);
    viewerPeerConnection = pc;

    // When stream arrives, attach to video element
    pc.ontrack = ({ streams }) => {
        const video = document.getElementById('viewerFrame');
        if (video && streams[0]) {
            video.srcObject = streams[0];
        }
    };

    // Send ICE candidates back to broadcaster
    pc.onicecandidate = ({ candidate }) => {
        if (candidate) {
            socket.emit('webrtc-ice', { candidate, targetId: broadcasterId });
        }
    };

    pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            pc.close();
            viewerPeerConnection = null;
        }
    };

    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socket.emit('webrtc-answer', { answer, broadcasterId });
});

// ICE candidates — both broadcaster and viewer use same handler
socket.on('webrtc-ice', async ({ candidate, fromId }) => {
    // Broadcaster receives from viewer
    if (isBroadcasting) {
        const pc = peerConnections.get(fromId);
        if (pc) {
            try { await pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch (e) { }
        }
        return;
    }

    // Viewer receives from broadcaster
    if (viewerPeerConnection) {
        try { await viewerPeerConnection.addIceCandidate(new RTCIceCandidate(candidate)); } catch (e) { }
    }
});

socket.on('disconnect', () => {
    // Trigger the same cleanup flow as a normal broadcast-ended event
    if (isBroadcasting || viewerPeerConnection) {
        isBroadcasting = false;

        peerConnections.forEach(pc => pc.close());
        peerConnections.clear();

        if (broadcastStream) {
            broadcastStream.getTracks().forEach(t => t.stop());
            broadcastStream = null;
        }

        const startBtn = document.getElementById('startBroadcastBtn');
        if (startBtn) {
            startBtn.textContent = '📡 Broadcast';
            startBtn.classList.remove('is-live');
            startBtn.onclick = startBroadcast;
        }

        hideBroadcastBar();
        leaveBroadcast();
    }
});

// ─── RAISE HAND ──────────────────────────────────────────────

socket.on('broadcast-reaction-received', ({ from }) => {
    if (!isBroadcasting) return;

    playChime();

    const toast = document.createElement('div');
    toast.className = 'raise-hand-toast';
    toast.textContent = `✋ ${from} raised their hand`;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 8000);
});

(async function init() {
    await applyBranding();
    await initName();
    const infoRes = await fetch("/info");
    const info = await infoRes.json();
    if (!info.hasAuth) {
        document.getElementById("logoutBtn").style.display = "none";
    }
    retention = info.retention; // null if "never", ms value otherwise

    // Use the server-configured ICE servers. An empty array is respected
    // (air-gapped: no STUN). Falls back to the default above if absent/malformed.
    if (Array.isArray(info.iceServers)) {
        STUN_SERVERS = { iceServers: info.iceServers };
    }
    await loadChannels();
    load();
    loadTimeline();
    loadTrashCount();
    pageInfo = info;
    safeCreateIcons(document.querySelector(".shell"));

    // On a narrow screen the timeline waits in a drawer.
    const openDrawer = () => {
        const opening = !document.getElementById("timeline").classList.contains("open");
        document.getElementById("timeline").classList.toggle("open", opening);
        document.getElementById("tlBackdrop").classList.toggle("show", opening);
    };
    document.getElementById("timelineBtn").addEventListener("click", e => {
        e.stopPropagation();
        openDrawer();
    });
    document.getElementById("tlBackdrop").addEventListener("click", closeTimeline);

    // Check if a broadcast is already live when page loads
    const broadcastRes = await fetch('/broadcast/status');
    const broadcastStatus = await broadcastRes.json();
    if (broadcastStatus.live) {
        showBroadcastBar(broadcastStatus);
    }
})();