// Type definitions for NTV plugins (API 2): the globals the host puts in the sandbox and the shapes of each extension point's exports and return values.
//
// Usage: at the top of a plugin file write
//
//   // @ts-check
//   /// <reference path="./ntv-plugin.d.ts" />
//
// then type the exported object and the editor completes and checks it:
//
//   /** @type {NTV.Catalog} */
//   export const catalog = { home, list, detail, search };
//
// The return types are what the host "accepts": the host tidies them (trimming, numbers to strings, case insensitive, dropping invalid entries),
// so some fields are wider than the tidied form, as `id` may be a number, `kind` may be uppercase and an optional `null` counts as absent.
// See the documentation of each extension point under docs/plugins.
// This file is maintained with the host (tools/check-plugins.mjs uses it to check the example and built-in plugins).

declare namespace NTV {
  /** A synchronous or asynchronous result: every exported function may be `async`. */
  type MaybePromise<T> = T | Promise<T>;

  /** One of the known values, or another spelling the host tidies itself (the editor still completes the known ones). */
  type Loose<T extends string> = T | (string & {});

  /** An id inside a plugin: a string or a number, handed back as it is to `detail(id)` and the like (as a string when handed back). */
  type Id = string | number;

  // ---------- The media library: catalog ----------

  /** The media library's exported object: `export const catalog = { ... }`. */
  interface Catalog {
    /** The home page's sections. They only describe the arrangement and must not go online: `list` fetches the entries on demand. */
    home?(): MaybePromise<Section[]>;
    /** Page `page` of a ranking (starting at 1). */
    list?(id: string, page: number): MaybePromise<Page<Media>>;
    /** A detail; `null` when the entry is not there. */
    detail?(id: string): MaybePromise<MediaDetail | null>;
    /** Page `page` of a search (starting at 1), with `keyword` already trimmed. */
    search?(keyword: string, page: number): MaybePromise<Page<Media>>;
    /** The related items; `[]` without any, and never an error. */
    related?(id: string): MaybePromise<Media[]>;
  }

  /** A page of results. */
  interface Page<T> {
    items: T[];
    /** Whether there is another page; a missing value counts as `false`. */
    hasMore?: boolean | null;
  }

  /** A media entry. */
  interface Media {
    id: Id;
    /** `"movie"` or `"tv"` (series, variety shows and animation all being `tv`), case insensitive. */
    kind: Loose<"movie" | "tv">;
    /** The title, Chinese where possible since it is compared against the playback sources. */
    title: string;
    originalTitle?: string | null;
    year?: string | number | null;
    /** 0 to 10; anything outside (0, 10] is dropped. */
    rating?: number | null;
    /** A portrait poster (2:3). */
    poster?: string | null;
    /** A landscape backdrop (16:9). */
    backdrop?: string | null;
    /** A title logo on a transparent background. */
    logo?: string | null;
    /** The card's subtitle, such as "更新至12集". */
    subtitle?: string | null;
    overview?: string | null;
  }

  /** A detail: the `Media` fields at the same level plus these. */
  interface MediaDetail extends Media {
    genres?: string[] | null;
    countries?: string[] | null;
    /** Such as `"142分钟"`. */
    runtime?: string | null;
    episodeCount?: number | null;
    directors?: Person[] | null;
    cast?: Person[] | null;
    /** More landscape stills. */
    backdrops?: string[] | null;
    /** Alternative titles (translations, traditional forms and so on), compared like the title when matching a source. */
    aliases?: string[] | null;
    /** External ids keyed by the lowercase site name: `douban`, `tmdb`, `imdb`. */
    ids?: Record<string, string | number> | null;
    /** The seasons of a series (for a library with one entry per show); season 0 (the specials) is not listed. */
    seasons?: Array<Season | null> | null;
    /** The sections of the detail page's body; without them the built-in sections keep their default order, with them that order is used. */
    sections?: Array<Section | null> | null;
  }

  /** One season of a series. */
  interface Season {
    /** The season number, starting at 1. */
    number: number;
    /** Such as "第 2 季"; the framework writes "第 N 季" without one. */
    title?: string | null;
    /** The year this season first aired. */
    year?: string | number | null;
    episodeCount?: number | null;
    poster?: string | null;
  }

  interface Person {
    name: string;
    /** A job or a character name. */
    role?: string | null;
    avatar?: string | null;
  }

  /** A section's arrangement. */
  type SectionLayout = "hero" | "posters" | "backdrops" | "tiles" | "people" | "images" | "facts" | "text";

  /** A built-in section of the detail page (reserved ids, only `title` being read). */
  type BuiltinSection = "overview" | "people" | "stills" | "related";

  /**
   * One section of the home page or of a detail page's body. The items of `items` follow the arrangement:
   * `hero` / `posters` / `backdrops` take `Media`, `tiles` a `Tile`, `people` a `Person`,
   * `images` an image URL and `facts` a `Fact`, while `text` uses the `text` field.
   */
  interface Section {
    /** Unique within one page; a detail page uses `BuiltinSection` to reference a built-in section. */
    id: Loose<BuiltinSection> | number;
    /** Required (a built-in section may leave it out and take the default title). */
    title?: string | null;
    /** `posters` when absent or unrecognized. */
    layout?: Loose<SectionLayout> | null;
    items?: Array<Media | Tile | Person | Fact | string> | null;
    /** The ranking id of a media arrangement: the host calls `list(id, 1)` on demand and offers "查看全部". */
    list?: Id | null;
    /** The text of a `text` arrangement (5000 characters at most). */
    text?: string | null;
  }

  /** A category tile: a tap opens the ranking `list`. */
  interface Tile {
    title: string;
    icon?: Loose<IconName> | null;
    list: Id;
  }

  /** One row of the facts card. */
  interface Fact {
    label: string;
    value: string | number;
  }

  type IconName =
    | "home" | "search" | "user" | "play" | "pause" | "star" | "history" | "refresh" | "grid" | "list"
    | "server" | "gear" | "alert" | "more" | "tv" | "film" | "clapper" | "sparkles" | "mic" | "heart"
    | "sun" | "bolt" | "rocket" | "smile" | "ghost" | "globe" | "lock";

  // ---------- The playback source: source ----------

  /** The playback source's exported object: `export const source = { ... }`. */
  interface Source {
    /** Searches by title; nothing found gives `{ items: [], hasMore: false }` rather than an error. */
    search(keyword: string, page: number): MaybePromise<Page<SourceItem>>;
    /** A film's detail (its lines and episodes); `null` without this film. */
    detail(id: string): MaybePromise<SourceDetail | null>;
    /** Tests the connection when adding an instance: an error fails it, and an object's instance settings are saved from the return value. */
    validate?(): MaybePromise<ConfigValues | void | null | undefined>;
    /**
     * Turns one of its own episode URLs (`resolve: true`) into a media URL before playback: a cloud drive's signed direct link, a URL needing a login state and so on.
     * It returns `null` when it cannot. A URL expiring during playback or a download is resolved again by the host (a renewal), so no lifetime has to be worked out here.
     */
    resolve?(url: string): MaybePromise<Resolved | null>;
    /**
     * The library: lists one directory (`path` empty for the root), returning the subdirectories to descend into and the films recognized at this level:
     * a video file is a movie, while a series folder and a Blu-ray folder are films of their own, given as films rather than as subdirectories.
     * Only a plugin exporting it joins the library (picking directories, scanning and scraping into a poster wall). A directory gone gives `null`.
     */
    browse?(path: string): MaybePromise<BrowsePage | null>;
  }

  /** One directory: `folders` to descend into and `items` the films recognized at this level (in the same format as search results, with their ids handed back to `detail`). */
  interface BrowsePage {
    folders?: { path: Id; name: string }[] | null;
    items?: SourceItem[] | null;
  }

  interface SourceItem {
    id: Id;
    /** The title itself only, without decorations such as "[HD]" or "第一季". */
    title: string;
    year?: string | number | null;
    poster?: string | null;
    /** Such as "更新至第8集". */
    remarks?: string | null;
    /** A movie, a series, or not the feature (commentary, trailer, extras); left out when uncertain. */
    kind?: Loose<"movie" | "tv" | "extra"> | null;
    /** Alternative titles (translations, traditional forms, English names and so on). */
    aliases?: string[] | null;
    /** External ids keyed as in the media library detail's `ids` (such as `{ douban: "35235320" }`). */
    ids?: Record<string, string | number> | null;
    /** The names of the director and the leads. */
    people?: string[] | null;
  }

  interface SourceDetail extends SourceItem {
    lines: Line[];
  }

  /** One line. */
  interface Line {
    /** An empty one is filled in as "线路N". */
    name?: string | null;
    episodes: Episode[];
  }

  /** One episode. */
  interface Episode {
    /** An empty one is filled in as "第N集". */
    name?: string | null;
    url: string;
    /** Whether it can go straight to the player; a missing value is judged by the extension (.m3u8, .mp4 and so on). */
    playable?: boolean | null;
    /** Hands the URL to this plugin's `source.resolve(url)` before playback, so `url` may be any stable notation of the plugin's own (such as `fid:123`). */
    resolve?: boolean | null;
    /** The headers to play with (Referer, User-Agent, Authorization, Cookie); Authorization and Cookie are dropped when a redirect goes to another site. */
    headers?: Record<string, string> | null;
    /** The file's stable identity (a cloud drive's file id, say): set it when the URL is a different signed direct link every time, since the download cache and the renewal go by it; the URL itself otherwise. */
    key?: string | null;
    /** How many connections to pull segments over (1 to 8, for a single file only): 4 for a drive that throttles each connection. 1 by default. */
    connections?: number | null;
    /** External subtitles (20 at most); an episode using `resolve` may give them in resolve's return value instead. */
    subtitles?: Subtitle[] | null;
  }

  /** One external subtitle, listed with the source's own in the player's "字幕" and fetched with this episode's headers. */
  interface Subtitle {
    /** Has to be http / https, or smb:// for an SMB share. */
    url: string;
    /** The name shown; named after the language without one. */
    name?: string | null;
    /** A BCP 47 language code such as `zh-Hans` or `en` (also writable as `lang`). */
    language?: string | null;
    lang?: string | null;
    /** Judged by the URL's extension without one, with an unrecognized format dropped. `ssa` counts as `ass`, `sami` as `smi`, and `dfxp` as `ttml`. */
    format?: "srt" | "ass" | "ssa" | "vtt" | "sup" | "sub" | "idx" | "smi" | "sami" | "ttml" | "dfxp" | "lrc" | null;
  }

  // ---------- Web resolving: resolver ----------

  /** The web resolver's exported object: `export const resolver = { resolve }`. */
  interface Resolver {
    /** Turns a URL inside `@match` into a media URL; `null` when it cannot resolve it. */
    resolve(url: string): MaybePromise<Resolved | null>;
  }

  interface Resolved {
    /** Has to be http / https. A signed direct link that expires needs no care: the host resolves again (a renewal) when it expires during playback or a download. */
    url: string;
    headers?: Record<string, string> | null;
    /** How many connections to pull segments over (1 to 8); the episode's `connections` otherwise. */
    connections?: number | null;
    /** When the URL expires (a millisecond timestamp): the host swaps in a new one a minute before, keeping playback smooth, and waits for the real expiry without one. */
    expiresAt?: number | null;
    /** External subtitles, replacing the episode's own when given (a signed URL often changes along with the video). */
    subtitles?: Subtitle[] | null;
  }

  // ---------- Sign-in: login (a manifest @login qrcode setting) ----------

  /** The QR code sign-in's exported object: `export const login = { start, poll }`. */
  interface Login {
    /** Starts a QR code sign-in, giving the text to encode and the session (handed back to poll as it is). */
    start(): MaybePromise<{ qrcode: string; session: string; expiresIn?: number | null }>;
    /**
     * Polls the scan result (the host calls it every 2 seconds), handing the settings to write back in values on success (at the same level as the @login
     * declaration's settings, and including at least it). With the credentials in instance settings, `config` carries this source's settings (which cloud drive is chosen, say), and so does start.
     */
    poll(session: string): MaybePromise<{ status: "waiting" | "scanned" | "expired" | "done"; values?: ConfigValues | null }>;
  }

  // ---------- The theme: theme ----------

  /** The theme's exported object: `export const theme = { get }`. */
  interface Theme {
    get(): MaybePromise<ThemeSpec>;
  }

  interface ThemeSpec {
    /** `"dark"` by default. */
    appearance?: Loose<"dark" | "light"> | null;
    /** A token name → `#rgb` / `#rgba` / `#rrggbb` / `#rrggbbaa`; only what changes. */
    colors?: Record<string, string> | null;
    shape?: {
      /** 0 to 24 points, 12 by default. */
      radius?: number | null;
      /** 0 to 24 points, 10 by default. */
      artworkRadius?: number | null;
    };
    glass?: {
      /** Native Liquid Glass material (`"clear"` by default, `"regular"`, or `"none"` for plain frosted blur). */
      effect?: Loose<"none" | "regular" | "clear"> | null;
      /** Enables interactive press swell & highlight on Android 13+ / iOS 26+ / macOS 27+; `true` by default. */
      interactive?: boolean | null;
      /** Optional hex tint color (`#rgb` / `#rgba` / `#rrggbb` / `#rrggbbaa`) for native Liquid Glass (`glassTintColor`). */
      tint?: string | null;
      /** Paired `backdropFilter` blur radius (0 to 64 points, 24 by default) used when `effect` is `"none"` or as fallback. */
      blur?: number | null;
    };
  }

  // ---------- Settings and the top level validate ----------

  /** A setting's value: a string for `text` / `secret` / `url` / `select` and a boolean for `bool`; `undefined` when optional and empty. */
  type ConfigValue = string | boolean;

  type ConfigValues = Record<string, ConfigValue>;

  /** The top level `validate()` exported: it tests the plugin level settings on the plugin page's "保存". */
  type Validate = () => MaybePromise<ConfigValues | void | null | undefined>;

  // ---------- Host capabilities ----------

  interface Http {
    /** A GET following redirects and returning the text decoded by its encoding; a non-2xx throws a `HostError` with `code` "HTTP" and the `status`. */
    get(url: string, headers?: Record<string, string>, options?: { cache?: number }): Promise<string>;
    /** Any request, throwing nothing over a status code. */
    request(options: RequestOptions): Promise<Response>;
  }

  /**
   * What the host throws when one of its functions fails. The message is for people and follows the app's language, so a plugin tests
   * `code` (and `status`): `CANCELLED` (the app no longer needs the result), `DEADLINE` (the call ran out of time), `TIMEOUT` (a request
   * got no answer in time), `NETWORK` (DNS, connecting, TLS), `HTTP` (`http.get` got a non-2xx `status`). Other failures have no code.
   */
  interface HostError extends Error {
    code?: "CANCELLED" | "DEADLINE" | "TIMEOUT" | "NETWORK" | "HTTP";
    status?: number;
  }

  interface RequestOptions {
    url: string;
    /** `"GET"` by default. */
    method?: string;
    headers?: Record<string, string>;
    /** Sent as UTF-8. */
    body?: string;
    /** `"follow"` by default; with `"manual"` a 3xx comes back as it is. */
    redirect?: "follow" | "manual";
    /** `"text"` by default; with `"base64"` the body is Base64. */
    responseType?: "text" | "base64";
    /** Cache seconds: within that time an identical request reuses the last 2xx response. */
    cache?: number;
  }

  interface Response {
    status: number;
    /** The URL of the last hop. */
    url: string;
    /** The names in lowercase, same-named ones joined with ", " (except `set-cookie`). */
    headers: Record<string, string>;
    /** One entry per `Set-Cookie`. */
    setCookie: string[];
    body: string;
  }

  /** How bytes are written in a string. */
  type Encoding = "utf8" | "hex" | "base64" | "latin1";

  type HashAlgorithm = Loose<"md5" | "sha1" | "sha256" | "sha384" | "sha512">;

  interface Util {
    base64Encode(text: string): string;
    base64Decode(text: string): string;
    /** A digest, reading utf8 and writing lowercase hexadecimal by default. */
    hash(algorithm: HashAlgorithm, text: string, options?: { input?: Encoding; output?: Encoding }): string;
    hmac(
      algorithm: HashAlgorithm,
      key: string,
      text: string,
      options?: { key?: Encoding; input?: Encoding; output?: Encoding },
    ): string;
    /** The same as `JSON.parse`, but an integer beyond the safe range comes back as a string. */
    parseJson(text: string): any;
    /** XML → an element tree; a malformed document throws. */
    parseXml(text: string): XmlElement;
    /** Joins a relative URL by the WHATWG URL standard. */
    resolveUrl(base: string, reference: string): string;
    /** Waits, 10 seconds at most. */
    sleep(ms: number): Promise<void>;
  }

  interface XmlElement {
    /** Without a namespace prefix. */
    tag: string;
    attrs: Record<string, string>;
    /** The direct text (CDATA included), trimmed. */
    text: string;
    /** The child elements only. */
    children: XmlElement[];
  }

  interface Html {
    /** Parses by the browser's rules and returns a document node; 8 MB at most per call. */
    parse(text: string): HtmlNode;
  }

  /** A document or element from `html.parse` (a handle: its members are computed on access and `JSON.stringify` gives `{}`). */
  interface HtmlNode {
    /** The descendants matching a CSS selector in document order; `:scope` on an element refers to itself. */
    select(css: string): HtmlNode[];
    /** The first matching element, `null` without one. */
    selectOne(css: string): HtmlNode | null;
    attr(name: string): string | null;
    /** The lowercase tag name; `null` for a document. */
    readonly tag: string | null;
    readonly attrs: Record<string, string>;
    /** All the text with runs of whitespace collapsed into one space and the ends trimmed. */
    readonly text: string;
    /** All the text as it is (for the code inside `<script>`). */
    readonly rawText: string;
    /** The inner HTML. */
    readonly html: string;
    /** The HTML including itself. */
    readonly outerHtml: string;
    readonly children: HtmlNode[];
    /** The parent node: the root element's parent is the document and a document's is `null`. */
    readonly parent: HtmlNode | null;
  }

  type Cipher = Loose<"aes-ecb" | "aes-cbc" | "aes-ctr" | "aes-gcm" | "des-ecb" | "des-cbc" | "3des-ecb" | "3des-cbc">;

  interface CipherOptions {
    cipher: Cipher;
    key: string;
    /** The same as the block length for CBC / CTR, 12 bytes for GCM and unused by ECB. */
    iv?: string;
    data: string;
    /** The padding of ECB / CBC, `pkcs7` by default. */
    padding?: "pkcs7" | "zero" | "none";
    /** The key and iv are utf8 by default; encrypting reads data as utf8 and writes base64, and decrypting does the reverse. */
    encoding?: { key?: Encoding; iv?: Encoding; data?: Encoding; output?: Encoding };
  }

  interface Crypto {
    encrypt(options: CipherOptions): string;
    decrypt(options: CipherOptions): string;
    /** RSA public key encryption (a different result every time). */
    rsaEncrypt(options: {
      /** PEM (SPKI or PKCS#1, on one line too), or a key body of Base64 only. */
      publicKey: string;
      data: string;
      /** `pkcs1` by default. */
      padding?: "pkcs1" | "oaep-sha1" | "oaep-sha256";
      encoding?: { data?: Encoding; output?: Encoding };
    }): string;
    /** 1 to 1024 random bytes, hexadecimal by default. */
    randomBytes(count: number, encoding?: Encoding): string;
    /** Encoding conversion. */
    convert(text: string, from: Encoding, to: Encoding): string;
  }

  interface Storage {
    get(key: string): string | null;
    /** The values have to be strings, 256 KB in total per plugin. */
    set(key: string, value: string): void;
    remove(key: string): void;
    keys(): string[];
  }

  /**
   * SMB shares (Windows shared folders, NAS; SMB 2/3). The URL is `smb://host[:port]/share/path` with Chinese and the rest in the path percent encoded;
   * the host has to be in `@hosts`. Reading files is not here: an episode writes the `smb://` URL and an `Authorization: Basic` header and the player reads it itself.
   */
  interface Smb {
    /** Lists a directory (sorted by name, without `.` and `..`, 10000 entries at most); without a user name it is a guest. A failure throws a reason in the app's language (a failed login, not found...). */
    list(url: string, account?: { username?: string; password?: string }): Promise<SmbEntry[]>;
  }

  interface SmbEntry {
    name: string;
    dir: boolean;
    /** The file's size in bytes, 0 for a directory. */
    size: number;
  }

  /** Title recognition (done by the host with rules shared by the plugins; see media in host-api.md). */
  interface MediaNames {
    /** Recognizes one file name or folder name, with `title` an empty string when no title is found. */
    parseName(name: string): ParsedName;
    /** Classifies one directory into films and subdirectories to descend into, with `folder` this directory's name (an empty string for the root). */
    classify(folder: string, entries: ShelfEntry[]): Shelf;
  }

  interface ParsedName {
    title: string;
    /** An alias: the other language of a mixed Chinese and English name, another translation in brackets. */
    aliases: string[];
    year: string | null;
    season: number | null;
    episode: number | null;
    /** A part: CD1, Part 2, 上 / 下. */
    part: number | null;
    /** The version: "4K 杜比视界", "1080P" or "原盘", and an empty string without a stated quality. */
    version: string;
    /** Extras, trailers and samples. */
    extra: boolean;
    /** The extension is a video (m2ts and iso included). */
    video: boolean;
  }

  /** One entry of a directory: only the name is needed (the size helps recognize samples). */
  interface ShelfEntry {
    name: string;
    dir?: boolean;
    size?: number;
    /** A file inside a subtitle folder: that folder's index in entries (only used to pair subtitles, never counted as a video). */
    folder?: number;
  }

  interface Shelf {
    works: Work[];
    /** A subdirectory to descend into: its index in entries. */
    folders: number[];
    /** A subtitle folder (Subs, 字幕): its index in entries. Listed on a detail and its files classified once more with `folder`. */
    subtitleFolders: number[];
  }

  /** An external subtitle paired with a video. */
  interface WorkSubtitle {
    /** The subtitle file's index in entries. */
    index: number;
    format: "srt" | "ass" | "vtt" | "sup" | "sub" | "idx" | "smi" | "ttml" | "lrc";
    /** The display name ("简体中文", "英语 SDH"); absent when the file name states none. */
    name?: string;
    /** The language code (zh-Hans, zh-Hant, zh, en, ja, ko); absent when unrecognized. */
    language?: string;
  }

  /** One film recognized. */
  interface Work {
    /** Its identity inside this directory, written into the film's id and used on a detail to classify the same directory again and find it back. */
    key: string;
    kind: "movie" | "tv";
    /** The title, a series carrying "第N季". */
    title: string;
    aliases: string[];
    year: string | null;
    season: number | null;
    /** This one is a subdirectory (a season folder): its index, with `lines` empty, the detail listing that directory and classifying with `context` as the folder name. */
    folder?: number;
    context?: string;
    /** This directory is itself a Blu-ray or DVD disc (it holds BDMV or VIDEO_TS): `lines` is empty and the plugin finds the feature in BDMV/STREAM or VIDEO_TS. */
    disc?: boolean;
    /** Paired sidecar cover image file's index in `entries`, when a matching image exists in the same directory. */
    cover?: number;
    /** The lines, one per version (higher quality first) and ordered by episode for a series; every file carries its paired subtitles (Chinese first). */
    lines: { name: string; files: { index: number; name: string; subtitles: WorkSubtitle[] }[] }[];
  }

  interface I18n {
    /** The language the call runs in: the one the page that made it shows. */
    readonly language: "en" | "zh";
    /** The text for it out of an object by language, else the English one, else the first given: `i18n.pick({ en: "Not found", zh: "没有找到" })`. */
    pick<T>(texts: { [language: string]: T }): T;
  }

  interface Cache {
    /** The value while valid, `null` when absent or expired. */
    get(key: string): string | null;
    /** Stores a string for `seconds` (a day at most); a single item above 1 MB is not stored. */
    set(key: string, value: string, seconds: number): void;
    remove(key: string): void;
  }

  interface Console {
    log(...values: unknown[]): void;
    info(...values: unknown[]): void;
    debug(...values: unknown[]): void;
    warn(...values: unknown[]): void;
    error(...values: unknown[]): void;
  }
}

/** The settings the user filled in (read only): a string for `text` / `secret` / `url` / `select` and a boolean for `bool`. */
declare const config: { readonly [name: string]: any };
declare const http: NTV.Http;
declare const util: NTV.Util;
declare const html: NTV.Html;
declare const crypto: NTV.Crypto;
declare const storage: NTV.Storage;
/** A plugin's memory cache: it has a lifetime, is shared across calls, kept apart per language, never touches the disk and may be evicted at any time. */
declare const cache: NTV.Cache;
/** The language the app shows, for the plugin's own texts (`i18n.pick`) and requests that depend on it. */
declare const i18n: NTV.I18n;
/** Lists a directory in an SMB share. */
declare const smb: NTV.Smb;
/** Recognizes films from file and folder names. */
declare const media: NTV.MediaNames;
declare const console: NTV.Console;
declare function atob(data: string): string;
declare function btoa(data: string): string;
declare function queueMicrotask(callback: () => void): void;
