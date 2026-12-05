import { load } from 'cheerio';
import Redis from 'ioredis';

import { config } from '@/config';
import type { DataItem } from '@/types';
import cache from '@/utils/cache';
import logger from '@/utils/logger';
import ofetch from '@/utils/ofetch';

export const baseUrl = 'https://coserslove.com';

/**
 * An album page shows only 7 photos and hides the rest behind a "继续阅读" button, which
 * calls `POST /api/reading/continue` with a Cloudflare Turnstile token. The site's
 * `robots.txt` disallows `/api/`, so that endpoint is deliberately off-limits; walking the
 * public `/album/<id>/<n>` pages instead yields 7 photos per page and stops at page 10.
 */
export const PHOTOS_PER_PAGE = 7;
export const MAX_PHOTO_PAGES = 10;
// Photos of a published album never change, so a long cache is safe.
const PHOTO_CACHE_SECONDS = 60 * 60 * 24;

// The site sits behind a Cloudflare challenge that only lets static-asset paths through
// (`/sw.js`, `/favicon.png`, `/ads.js`, `/robots.txt`). Because the site is Astro SSG/SSR,
// any unmatched path renders the home page, so requesting `/sw.js` returns the album
// listing — and `?page=N` still selects the page. Every other route (`/albums/with-video`,
// `/album/<id>`, `/video/<id>`) is challenged and unreachable over plain HTTP.
const BYPASS_PATH = '/sw.js';

// A separate Linux host renders those challenged pages with a real Chromium, because Vercel
// has no browser binary. The host is a container with no public port, so it is reached through
// an Altare tunnel; the address survives restarts of the tunnel. Update both values if it moves.
const RENDER_SERVICE = 'https://3000-agrdo3niil5z6els4cr2psspcq.instabox.tech';
const RENDER_KEY = 'csr_1ba63d9d9c27c20c0385b4e2353d391780ece3100a8960d0';

export const PAGE_SIZE = 24;

export type AlbumSummary = {
    id: string;
    title: string;
    cover: string;
    coser: string;
    link: string;
};

/**
 * The site serves covers only as AVIF (`md.avif` / `lg.avif` / `xl.avif`; `.jpg` and
 * `.webp` 404). Most feed readers cannot decode AVIF and render a broken/blank image,
 * so covers are passed through a transcode proxy that returns JPEG.
 */
const IMAGE_PROXY = 'https://images.weserv.nl/';

export const toReadableImage = (url: string): string => (url ? `${IMAGE_PROXY}?url=${encodeURIComponent(url)}&output=jpg&w=800` : '');

/**
 * The same image as an `<img>` tag capped to the reading column. A bare 800px image overflows
 * a phone screen; max-width keeps it inside the column on every reader.
 */
export const toImageTag = (url: string): string => (url ? `<img src="${toReadableImage(url)}" style="max-width:100%;height:auto;display:block">` : '');

// Rendered pages are cached on the render host. A feed refresh otherwise re-renders every
// detail page it lists - 40+ renders for the video route - which is both slow (the host allows
// three concurrent renders) and pointless, because a published page barely changes.
//
// Detail pages are kept longer than listings: a listing can gain a new item at any time, while
// anything already published is fixed.
// The render host is a free box that naps when idle, and a short listing TTL would take the
// whole feed down with it. A few hours of staleness beats an empty feed, and the warmer
// refreshes these whenever the host is awake.
const HTML_CACHE_LISTING_TTL = 3 * 60 * 60;
const HTML_CACHE_DETAIL_TTL = 24 * 60 * 60;
const htmlCacheTtl = (url: string): number => (/\/albums$|\/albums\/with-video|\/sw\.js|\/$/.test(url) ? HTML_CACHE_LISTING_TTL : HTML_CACHE_DETAIL_TTL);

const htmlCacheKey = (url: string): string => `render:html:${url}`;

/**
 * Fetch a Cloudflare-protected page through the render service. The service only accepts
 * allowlisted targets, so the caller cannot turn it into a general-purpose proxy.
 *
 * Reads the rendered page from the shared cache first, and retries on failure because the host
 * that does the rendering sits behind a network hop that drops the occasional slow request.
 *
 * Failures are counted: after three in a row the renderer is considered down and calls fail
 * immediately for a few minutes. Without that, a dead host costs every feed refresh the full
 * retry budget (3 attempts x 90s) before the route can fall back to cached links.
 */
const RENDER_BREAKER_THRESHOLD = 3;
const RENDER_BREAKER_COOLDOWN_MS = 3 * 60 * 1000;

let renderFailures = 0;
let renderBlockedUntil = 0;

export const renderViaService = async (url: string): Promise<string> => {
    const cacheKey = htmlCacheKey(url);
    const cached = await remoteCacheGet(cacheKey);
    if (cached) {
        return cached;
    }

    if (Date.now() < renderBlockedUntil) {
        throw new Error('render service is unavailable, serving cached data only');
    }

    const endpoint = `${RENDER_SERVICE}/render?url=${encodeURIComponent(url)}&key=${encodeURIComponent(RENDER_KEY)}`;
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const html = await ofetch<string>(endpoint, {
                responseType: 'text',
                // A render takes a few seconds; the service holds a warm Chromium.
                timeout: 90000,
                retry: 0,
            });
            // Only store a real page: a challenge shell would then be served for the whole TTL.
            if (html && html.length > 5000 && !/Just a moment|Security Checkpoint/i.test(html.slice(0, 2000))) {
                await remoteCacheSet(cacheKey, html, htmlCacheTtl(url));
            }
            renderFailures = 0;
            renderBlockedUntil = 0;
            return html;
        } catch (error) {
            lastError = error;
            // Give the link a moment to recover before trying again.
            await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
        }
    }

    renderFailures++;
    if (renderFailures >= RENDER_BREAKER_THRESHOLD) {
        renderBlockedUntil = Date.now() + RENDER_BREAKER_COOLDOWN_MS;
        renderFailures = 0;
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
};

/**
 * Shared cache, backed by Redis.
 *
 * RSSHub's own cache is in-process on Vercel, so it dies with every cold start. The previous
 * store lived on the render host, but that host is reached through a tunnel and each read cost
 * 1.5-3.5s - a 48-album refresh then spent over a minute on lookups alone and timings out in the
 * reader. Redis answers in about 2ms, and being external it survives restarts on both sides.
 *
 * The scraper on the VPS writes the same keys, so whichever side ran last, the data is shared.
 */
const redisUrl = config.redis?.url ?? '';
const redis = redisUrl
    ? new Redis(redisUrl, {
          // Vercel functions are short-lived; a hung connection must not hold a request open.
          maxRetriesPerRequest: 2,
          connectTimeout: 10000,
          lazyConnect: false,
      })
    : null;

if (redis) {
    // ioredis reports every failed reconnect as an *unhandled* error event, which floods the
    // log (and the build log, where REDIS_URL is not exposed). A cache outage should degrade to
    // a cache miss, so swallow the event and let the try/catch below do the work.
    redis.on('error', () => {});
} else {
    // The build step imports every route module, and REDIS_URL is a runtime-only secret there.
    // Without this guard ioredis would fall back to 127.0.0.1:6379 and log ECONNREFUSED forever.
    logger.warn('Coserslove routes: REDIS_URL is not set, the shared cache is disabled.');
}

export const remoteCacheGet = async (key: string): Promise<string | null> => {
    const values = await remoteCacheGetMany([key]);
    return values.get(key) ?? null;
};

/** Read many keys in one MGET, so the cost does not grow with the number of albums. */
export const remoteCacheGetMany = async (keys: string[]): Promise<Map<string, string>> => {
    const out = new Map<string, string>();
    if (!redis || keys.length === 0) {
        return out;
    }
    try {
        const values = await redis.mget(keys);
        for (const [index, key] of keys.entries()) {
            const value = values[index];
            if (typeof value === 'string' && value) {
                out.set(key, value);
            }
        }
    } catch {
        // Treat a Redis problem as a cache miss; the route rebuilds from source.
    }
    return out;
};

export const remoteCacheSet = async (key: string, value: string, ttlSeconds: number): Promise<void> => {
    if (!redis) {
        return;
    }
    try {
        await redis.set(key, value, 'EX', Math.max(1, Math.floor(ttlSeconds)));
    } catch {
        // A cache write failure must never fail the request.
    }
};

/** Delete keys, used when a stored value turns out to be unusable. */
export const remoteCacheDel = async (key: string): Promise<void> => {
    if (!redis) {
        return;
    }
    try {
        await redis.del(key);
    } catch {}
};

/** Read JSON from the remote cache, falling back to `null` on any problem. */
export const remoteCacheGetJson = async <T>(key: string): Promise<T | null> => {
    const raw = await remoteCacheGet(key);
    if (!raw) {
        return null;
    }
    try {
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
};

/**
 * Album listings, newest first.
 *
 * The home page (`/sw.js`) is a popularity ranking, not a chronology, so albums published
 * yesterday could be absent from it entirely. `/albums` is the site's newest-first listing; it
 * needs the renderer (it is challenged), carries 24 items and shows no pagination, so the
 * remaining items come from the home listing to fill the feed.
 *
 * Page 1 = `/albums` via renderer; page 2+ = the home listing via the plain-HTTP bypass.
 */
export const fetchAlbumPage = async (page: number): Promise<string> => {
    if (page <= 1) {
        try {
            return await renderViaService(`${baseUrl}/albums`);
        } catch {
            // A sleeping renderer falls through to the home listing below.
        }
    }
    const url = `${baseUrl}${BYPASS_PATH}${page <= 1 ? '' : `?page=${page}`}`;
    return await ofetch<string>(url, {
        responseType: 'text',
        headers: {
            accept: 'text/html,application/xhtml+xml',
        },
    });
};

/** Collect album links from a listing page. */
export const parseAlbumList = (html: string): AlbumSummary[] => {
    const $ = load(html);
    const seen = new Set<string>();
    const albums: AlbumSummary[] = [];

    $('a[href*="/album/"]').each((_, element) => {
        const href = $(element).attr('href') ?? '';
        const id = href.match(/\/album\/([0-9a-f-]{36})/)?.[1];
        if (!id || seen.has(id)) {
            return;
        }

        const img = $(element).find('img').first();
        // The card text is "标题 @Coser 148"; the img alt holds a clean title.
        const cardText = $(element).text().replaceAll(/\s+/g, ' ').trim();
        const alt = img.attr('alt')?.trim();
        const coser = cardText.match(/@([^\s\d]\S*?)(?=\s|$)/)?.[1] ?? '';
        const title = alt || cardText.replace(/^视频\s*/, '').replace(/@.*$/, '').trim();
        if (!title) {
            return;
        }

        seen.add(id);
        albums.push({
            id,
            title,
            cover: img.attr('src') ?? '',
            coser,
            link: `${baseUrl}/album/${id}`,
        });
    });

    return albums;
};

/** Collect `/video/<uuid>` links from the with-video listing. */
export const parseVideoList = (html: string): { id: string; link: string }[] => {
    const ids = [...new Set([...html.matchAll(/\/video\/([0-9a-f-]{36})/g)].map((m) => m[1]))];
    return ids.map((id) => ({ id, link: `${baseUrl}/video/${id}` }));
};

export type VideoDetail = {
    title: string;
    m3u8?: string;
    poster?: string;
    videoCount?: number;
    index?: number;
    /** Every part of this video, in order. A page lists them all, not just the current one. */
    parts: { id: string; durationSeconds?: number }[];
};

/**
 * The stream path segment after the video id is a site-wide constant (verified against four
 * unrelated videos, and a wrong hash 404s), so any part's stream URL can be built from its id
 * without rendering that part's page.
 */
const VIDEO_PATH_TOKEN = 'ceb06b5e31bc0d1c57b65097ac2df238a381fbf067511c575a7b18431e7c43c7';

export const buildM3u8Url = (videoId: string): string => `https://img.coserslove.com/videos/${videoId}/${VIDEO_PATH_TOKEN}/master.m3u8`;

/**
 * Readers play a plain mp4 but will not play an HLS manifest. The site only serves HLS, so
 * the render service remuxes each clip to mp4 on demand (codecs are copied, not re-encoded,
 * and the result is cached).
 *
 * The id goes in the path with a real ".mp4" ending. A player decides what a URL is partly
 * from its extension, and `/mp4?id=...&key=...` ends in a key, which reads as an API call
 * rather than a media file - so the query string form is only kept for ad-hoc probing.
 */
export const buildMp4Url = (videoId: string): string =>
    `${RENDER_SERVICE}/mp4/${videoId}.mp4?key=${encodeURIComponent(RENDER_KEY)}`;

/** The player config (m3u8 + poster) ships inside an `astro-island` props attribute. */
export const parseVideoDetail = (html: string): VideoDetail => {
    const title = load(html)('title')
        .text()
        .replace(/\s*-\s*Cosers爱\s*$/, '')
        .trim();
    const m3u8 = html.match(/https:\/\/img\.coserslove\.com\/videos\/[^\s"'<>&\\]+\.m3u8/)?.[0];
    // The poster lives in the player's props island, whose quotes arrive HTML-escaped, so try
    // the escaped form first. og:image is an equivalent fallback; a bare `poster="…"` search is
    // unhelpful because the injected ad players ship an empty poster attribute.
    const poster =
        html.match(/"poster":\[0,&quot;([^&]+)&quot;\]/)?.[1] ??
        html.match(/"poster":\[0,"([^"]+)"\]/)?.[1] ??
        html.match(/<meta property="og:image" content="([^"]+)"/)?.[1];
    // "视频 1/2" in the title tells how many clips this album has.
    const fraction = title.match(/视频\s*(\d+)\s*\/\s*(\d+)/);
    return {
        title,
        m3u8,
        poster,
        index: fraction ? Number(fraction[1]) : undefined,
        videoCount: fraction ? Number(fraction[2]) : undefined,
        parts: parseVideoParts(html),
    };
};

/**
 * The episode selector ("选集") is serialised into an `astro-island` props attribute shaped
 * like `{"videos":[[{"id":[0,"<uuid>"],"duration_seconds":[0,102]}, …]],"currentPart":[0,0]}`.
 * The attribute's quotes arrive HTML-escaped, so the blob is decoded first. Every part page
 * carries the full list, so a single render is enough to enumerate a whole series.
 */
export const parseVideoParts = (html: string): { id: string; durationSeconds?: number }[] => {
    // Many islands carry a `props` attribute; only the part selector holds the `videos` array
    // (the player's props merely contain a URL ending in `/videos/...`).
    let props: string | undefined;
    for (const match of html.matchAll(/props="([^"]*)"/g)) {
        const decoded = match[1].replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>');
        if (decoded.includes('"videos":[1,[[')) {
            props = decoded;
            break;
        }
    }
    if (!props) {
        return [];
    }

    const parts: { id: string; durationSeconds?: number }[] = [];
    const seen = new Set<string>();
    // Each part is `{"id":[0,"<uuid>"],"duration_seconds":[0,<n>]}`; read both in one pass so
    // the duration stays paired with its own id rather than its position.
    for (const match of props.matchAll(/\{"id":\[0,"([0-9a-f-]{36})"\],"duration_seconds":\[0,(\d+)\]\}/g)) {
        const [, id, duration] = match;
        if (!seen.has(id)) {
            seen.add(id);
            parts.push({ id, durationSeconds: Number(duration) });
        }
    }

    // Fall back to bare ids when the duration field is absent.
    if (parts.length === 0) {
        for (const match of props.matchAll(/"id":\[0,"([0-9a-f-]{36})"\]/g)) {
            const id = match[1];
            if (!seen.has(id)) {
                seen.add(id);
                parts.push({ id });
            }
        }
    }

    return parts;
};

/** Collect photo count for an album, taken from the download button label ("… • 148张图片"). */
export const parsePhotoCount = (html: string): number | undefined => {
    const m = html.match(/(\d+)\s*张图片/);
    return m ? Number(m[1]) : undefined;
};

/**
 * Publish time from the page's schema.org block. Albums expose `datePublished`, videos
 * `uploadDate`; both are ISO 8601. Listing pages carry neither, so this is read from the
 * detail page and cached alongside the scraped content.
 */
export const parsePublishDate = (html: string): Date | undefined => {
    const raw = html.match(/"(?:datePublished|uploadDate)":"([^"]+)"/)?.[1];
    if (!raw) {
        return undefined;
    }
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

/** Keys for the cached publish times, shared by the feed routes and the cache warmer. */
export const publishDateKey = (kind: 'album' | 'video', id: string): string => `coserslove:date:${kind}:${id}`;

export const getPublishDate = async (kind: 'album' | 'video', id: string): Promise<Date | undefined> => {
    const raw = await remoteCacheGet(publishDateKey(kind, id));
    if (!raw) {
        return undefined;
    }
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

/**
 * Photo URLs from an album detail page, in page order. The site paginates a large album as
 * `/album/<id>/2`, `/album/<id>/3`… and the caller walks those pages.
 *
 * Only images whose alt starts with the album's own caption (`… Cosplay照片 N`) are kept:
 * every page also renders a related-albums strip whose thumbnails point at *other* albums.
 * Deduplicated because the cover appears again at the top of each page.
 */
export const parseAlbumPhotos = (html: string, albumId: string): string[] => {
    const $ = load(html);
    const seen = new Set<string>();
    const out: string[] = [];

    $('img').each((_, element) => {
        const alt = $(element).attr('alt') ?? '';
        const src = $(element).attr('src') ?? '';
        // The gallery images carry "… Cosplay照片 <n>"; related albums do not.
        if (!/Cosplay照片/.test(alt)) {
            return;
        }
        const m = src.match(new RegExp(`/pic/${albumId}/([0-9a-f-]{36})/(?:md|lg|xl)\\.avif`));
        if (!m || seen.has(m[1])) {
            return;
        }
        seen.add(m[1]);
        out.push(`https://img.coserslove.com/pic/${albumId}/${m[1]}/lg.avif`);
    });

    return out;
};

/**
 * The render service keeps a single Chromium, so the real constraint is the number of
 * renders in flight at once, not the number of albums. Measured: 8 concurrent renders are
 * comfortable, while one album's 10 pages times 8 albums (80 at once) times the service out.
 * This gate caps total in-flight renders regardless of how the callers are batched.
 */
const MAX_INFLIGHT_RENDERS = 8;
let inflightRenders = 0;
const renderWaiters: (() => void)[] = [];

const acquireRenderSlot = async (): Promise<void> => {
    if (inflightRenders < MAX_INFLIGHT_RENDERS) {
        inflightRenders++;
        return;
    }
    // Wait for a slot; the releaser hands its slot straight over, so the count stays exact.
    await new Promise<void>((resolve) => renderWaiters.push(resolve));
};

const releaseRenderSlot = (): void => {
    const next = renderWaiters.shift();
    if (next) {
        // Transfer the slot instead of decrementing, keeping inflightRenders unchanged.
        next();
    } else {
        inflightRenders--;
    }
};

/** Render one page, respecting the global in-flight cap. */
export const renderThrottled = async (url: string): Promise<string> => {
    await acquireRenderSlot();
    try {
        return await renderViaService(url);
    } finally {
        releaseRenderSlot();
    }
};

/**
 * All photo URLs for one album, walking `/album/<id>/<n>` until a page adds nothing new or
 * the page cap is hit. Cached per album because the walk costs up to 10 renders and an
 * album's photos never change once published.
 *
 * An empty result is deliberately NOT cached: a render can fail transiently (the service
 * restarts, or a serverless invocation is cut short), and caching `[]` would pin the album
 * to a cover-only item for a whole day.
 */
export const collectAlbumPhotos = async (album: AlbumSummary): Promise<string[]> => {
    const key = `coserslove:album:${album.id}`;

    // An album's photos are fixed once published, so the persistent copy is trusted first.
    // This is what keeps a refresh fast: only albums never seen before cost renders.
    const remote = await remoteCacheGetJson<string[]>(key);
    if (Array.isArray(remote) && remote.length > 0) {
        return remote;
    }

    // Then the in-process cache, which at least saves work within one invocation.
    // Read by hand rather than via cache.tryGet: an empty result must never be stored, or a
    // transient render failure would pin the album to a cover-only item for a whole day.
    const cached = await cache.get(key);
    if (typeof cached === 'string' && cached) {
        try {
            const parsed = JSON.parse(cached);
            if (Array.isArray(parsed) && parsed.length > 0) {
                return parsed;
            }
        } catch {
            // Corrupt entry: fall through and rebuild it.
        }
    }

    const photos = await walkAlbumPhotos(album);
    if (photos.length > 0) {
        cache.set(key, JSON.stringify(photos), PHOTO_CACHE_SECONDS);
        await remoteCacheSet(key, JSON.stringify(photos), PHOTO_CACHE_SECONDS);
    }

    return photos;
};

const walkAlbumPhotos = async (album: AlbumSummary): Promise<string[]> => {
    // Page 1 tells us the album's real photo count, which decides how many pages to fetch.
    let firstPage: string;
    try {
        firstPage = await renderThrottled(album.link);
    } catch {
        return [];
    }

    const photos: string[] = [];
    const seen = new Set<string>();
    const addPage = (html: string) => {
        for (const photo of parseAlbumPhotos(html, album.id)) {
            if (!seen.has(photo)) {
                seen.add(photo);
                photos.push(photo);
            }
        }
    };
    addPage(firstPage);

    // The site claims `total` photos but only ever exposes 7 per page, so the number of pages
    // worth fetching is `total / 7`, clamped to the site's own 10-page ceiling.
    const total = parsePhotoCount(firstPage);
    const pagesWanted = total === undefined ? MAX_PHOTO_PAGES : Math.min(MAX_PHOTO_PAGES, Math.ceil(total / PHOTOS_PER_PAGE));

    if (pagesWanted > 1) {
        const rest = Array.from({ length: pagesWanted - 1 }, (_, index) => `${album.link}/${index + 2}`);
        // Pages within one album are independent; the global render gate keeps the total
        // number of in-flight requests bounded no matter how many albums run at once.
        const rendered = await Promise.allSettled(rest.map((url) => renderThrottled(url)));
        for (const result of rendered) {
            if (result.status === 'fulfilled') {
                addPage(result.value);
            }
        }
    }

    return photos;
};

export const toDataItem = (album: AlbumSummary, pubDate?: Date): DataItem => {
    // Points at the JPEG-transcoded cover so readers that cannot decode AVIF still show it.
    const cover = toReadableImage(album.cover);
    return {
        title: album.coser ? `${album.title} (@${album.coser})` : album.title,
        link: album.link,
        description: cover ? toImageTag(album.cover) : album.title,
        image: cover || undefined,
        enclosure_url: cover || undefined,
        enclosure_type: cover ? 'image/jpeg' : undefined,
        media: cover
            ? {
                  content: { url: cover, type: 'image/jpeg', medium: 'image' },
                  thumbnail: { url: cover },
              }
            : undefined,
        pubDate,
    };
};

const VIDEO_LIST_CACHE_KEY = 'coserslove:listing:video';
// The listing only gains items, so the last good copy stays useful for days. The warmer
// refreshes it whenever the render host is awake.
const VIDEO_LIST_CACHE_SECONDS = 7 * 24 * 60 * 60;

/** One entry of the "albums with video" listing. */
export type VideoListEntry = { id: string; link: string };

/** Cache key for the *parsed* detail of a video, as opposed to the raw HTML. */
export const videoDetailKey = (id: string): string => `coserslove:video:${id}`;

const VIDEO_DETAIL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Keep the parsed detail (parts, m3u8 stream, poster) rather than only the page HTML.
 *
 * The HTML is big and expires in a day, while the detail is a few hundred bytes and never
 * changes once published. Storing it is what lets the video feed keep working for a week even
 * if the render host never wakes up.
 */
export const storeVideoDetail = async (id: string, detail: unknown): Promise<void> => {
    await remoteCacheSet(videoDetailKey(id), JSON.stringify(detail), VIDEO_DETAIL_SECONDS);
};

/**
 * The video listing, from the renderer when it is up and from the last good copy when it is not.
 *
 * The render host is a free box that naps, and letting a napping host throw used to turn the
 * whole video feed into a 503. A slightly stale list is a far better failure mode.
 */
export const getVideoListing = async (): Promise<VideoListEntry[]> => {
    try {
        const html = await renderViaService(`${baseUrl}/albums/with-video`);
        const videos = parseVideoList(html);
        if (videos.length > 0) {
            await remoteCacheSet(VIDEO_LIST_CACHE_KEY, JSON.stringify(videos), VIDEO_LIST_CACHE_SECONDS);
            return videos;
        }
    } catch {
        // Fall back to the stored copy below.
    }
    return (await remoteCacheGetJson<VideoListEntry[]>(VIDEO_LIST_CACHE_KEY)) ?? [];
};
