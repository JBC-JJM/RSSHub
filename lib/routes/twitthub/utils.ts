import { load } from 'cheerio';

import type { DataItem } from '@/types';
import ofetch from '@/utils/ofetch';

export const baseUrl = 'https://www.twitthub.com';

// twitthub.com is a Next.js app behind a Vercel Security Checkpoint, so pages are fetched
// through a self-hosted Chromium renderer (the same one the coserslove route uses, because
// Vercel has no browser binary). That host is reached through an Altare tunnel.
const RENDER_SERVICE = 'https://t-gkd36h98.go.altare.global';
const RENDER_KEY = 'csr_1ba63d9d9c27c20c0385b4e2353d391780ece3100a8960d0';

/** Read/write the render host's persistent cache. Failures never fail the request. */
const remoteCacheGet = async (key: string): Promise<string | null> => {
    try {
        const res = await ofetch<{ hit: boolean; value?: string }>(
            `${RENDER_SERVICE}/cache?k=${encodeURIComponent(key)}&key=${encodeURIComponent(RENDER_KEY)}`,
            { timeout: 15000, ignoreResponseError: true }
        );
        return res?.hit && typeof res.value === 'string' ? res.value : null;
    } catch {
        return null;
    }
};

const remoteCacheSet = async (key: string, value: string, ttlSeconds: number): Promise<void> => {
    try {
        await ofetch(`${RENDER_SERVICE}/cache?k=${encodeURIComponent(key)}&key=${encodeURIComponent(RENDER_KEY)}`, {
            method: 'PUT',
            body: { value, ttl: ttlSeconds },
            timeout: 15000,
            ignoreResponseError: true,
        });
    } catch {
        // A cache write failure must never fail the feed.
    }
};

export type VideoItem = {
    tweetId: string;
    /** Path on twitthub, `/v/<tweetId>`. */
    link: string;
    title: string;
    author: string;
    thumbnail: string;
    durationText: string;
    publishedAt?: Date;
};

/**
 * Render a checkpoint-protected page to HTML.
 *
 * Cached on the render host: a refresh lists 20 videos and each detail render is a browser
 * round trip, so re-rendering the whole set per refresh is both slow and wasteful. The listing
 * expires sooner than a detail page, which is fixed once published.
 *
 * Retried because the tunnel ahead of the service drops about one slow request in three with
 * an immediate 502 from its edge, even though the service is healthy.
 */
const HTML_LISTING_TTL = 30 * 60;
const HTML_DETAIL_TTL = 6 * 60 * 60;

export const renderViaService = async (url: string): Promise<string> => {
    const isListing = /\/$/.test(new URL(url).pathname);
    const cacheKey = `render:html:${url}`;

    const cached = await remoteCacheGet(cacheKey);
    if (cached) {
        return cached;
    }

    const endpoint = `${RENDER_SERVICE}/render?url=${encodeURIComponent(url)}&key=${encodeURIComponent(RENDER_KEY)}`;
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const html = await ofetch<string>(endpoint, { responseType: 'text', timeout: 120000, retry: 0 });
            if (html && html.length > 5000 && !/Just a moment|Security Checkpoint/i.test(html.slice(0, 2000))) {
                await remoteCacheSet(cacheKey, html, isListing ? HTML_LISTING_TTL : HTML_DETAIL_TTL);
            }
            return html;
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
};

/**
 * Playable mp4 for one tweet, proxied through the render service.
 *
 * Unlike coserslove (whose HLS stream can be pointed at directly), twitthub gives no usable
 * direct url: `media.twitthub.com` mints a signed link from `POST /token` that only resolves
 * for the browser session that created it, and expires. A plain fetch with a valid token
 * still returns `invalid_media_token`, so the relay is the only way to expose the clip.
 */
export const toPlaybackUrl = (tweetId: string): string => `${RENDER_SERVICE}/th/${tweetId}.mp4?key=${encodeURIComponent(RENDER_KEY)}`;

/** Thumbnails come from Supabase storage; they are webp and readers handle it fine. */
export const toThumbnail = (url: string): string => url;

const cleanText = (value: string): string => value.replaceAll(/\s+/g, ' ').trim();

/**
 * Videos on the listing page. Each card is `<article>` holding a `/v/<id>` anchor, a
 * thumbnail `<img>`, an author link and a duration badge.
 */
export const parseListing = (html: string): VideoItem[] => {
    const $ = load(html);
    const items: VideoItem[] = [];
    const seen = new Set<string>();

    $('article').each((__, element) => {
        const card = $(element);
        const anchor = card.find('a[href^="/v/"]').first();
        const href = anchor.attr('href') ?? '';
        const tweetId = href.match(/^\/v\/(\d+)/)?.[1];
        if (!tweetId || seen.has(tweetId)) {
            return;
        }

        const img = card.find('img').first();
        const thumbnail = img.attr('src') ?? '';

        // The card's accessible label is either "Watch Video shared by @handle" or
        // "Watch <the tweet's own text>" - the latter is a far better title than a handle.
        const label = anchor.attr('aria-label') ?? '';
        const labelBody = label.replace(/^Watch\s+/, '').trim();
        const authorFromLabel = labelBody.match(/shared by @(\S+)/)?.[1] ?? '';
        const tweetText = authorFromLabel ? '' : labelBody.replace(/^Video shared by @\S+\s*/, '').trim();
        const author =
            authorFromLabel ||
            card
                .find('a[href^="https://x.com/"]')
                .first()
                .attr('href')
                ?.replace('https://x.com/', '') ||
            '';

        // A duration badge renders as "9:57"; take it from the card text.
        const durationText = card.text().match(/\b\d{1,2}:\d{2}(?::\d{2})?\b/)?.[0] ?? '';

        seen.add(tweetId);
        items.push({
            tweetId,
            link: `${baseUrl}${href}`,
            // Prefer the tweet's own words; the detail page's generic name is a fallback.
            title: tweetText,
            author,
            thumbnail,
            durationText,
        });
    });

    return items;
};

/**
 * Fill in title and publish time from a detail page. The page ships a schema.org VideoObject
 * in `ld+json`, which carries the upload date and name, plus the author in its React payload.
 */
export const parseDetail = (html: string): { title?: string; publishedAt?: Date; durationText?: string } => {
    const $ = load(html);

    let title: string | undefined;
    let publishedAt: Date | undefined;
    let durationText: string | undefined;

    $('script[type="application/ld+json"]').each((__, element) => {
        const raw = $(element).text();
        try {
            const data = JSON.parse(raw);
            if (data?.['@type'] === 'VideoObject') {
                title = typeof data.name === 'string' ? data.name : undefined;
                if (typeof data.uploadDate === 'string') {
                    const parsed = new Date(data.uploadDate);
                    if (!Number.isNaN(parsed.getTime())) {
                        publishedAt = parsed;
                    }
                }
                // ISO 8601 duration, e.g. "PT597S".
                if (typeof data.duration === 'string') {
                    durationText = isoDurationToClock(data.duration) ?? durationText;
                }
            }
        } catch {
            // A malformed block is not worth failing the whole item over.
        }
    });

    return { title, publishedAt, durationText };
};

/** "PT597S" / "PT1H2M3S" -> "9:57" / "1:02:03". */
export const isoDurationToClock = (iso: string): string | undefined => {
    const m = /^P(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)$/.exec(iso.trim());
    if (!m) {
        return undefined;
    }
    const hours = Number(m[1] ?? 0);
    const minutes = Number(m[2] ?? 0);
    const seconds = Number(m[3] ?? 0);
    if (!hours && !minutes && !seconds) {
        return undefined;
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
};

/**
 * Build the feed item. The player is a plain `<video>` pointing at the proxied mp4 - readers
 * such as Inoreader ignore an HLS manifest but do render an mp4 with an explicit size.
 */
export const toDataItem = (video: VideoItem): DataItem => {
    const title = video.title || (video.author ? `@${video.author} 的视频` : video.tweetId);
    const details = [video.author ? `@${video.author}` : '', video.durationText].filter(Boolean).join(' · ');
    // width/height are what makes readers lay out a player at all, but the literal values
    // would overflow a phone. The inline style caps the rendered box to the column width
    // while keeping the attributes for detection and aspect ratio.
    const playback = toPlaybackUrl(video.tweetId);
    const player = `<video width="1280" height="720" controls="controls" poster="${video.thumbnail}" src="${playback}" style="max-width:100%;height:auto;display:block"></video>`;
    // The origin has no permanent direct URL to hand out: media.twitthub.com issues a signed
    // link per session from POST /token, and that link only works while the session that
    // minted it is alive. So "original video" here is the freshly-remuxed mp4 this service
    // relays - the exact file the player uses, openable on its own in a browser.
    const links =
        `<p><a href="${playback}">原视频（mp4 直链）</a>` +
        ` · <a href="${video.link}">查看原页面</a></p>`;
    const footer = `<p>${details}</p>`;

    return {
        title,
        link: video.link,
        description: `${player}${links}${footer}`,
        author: video.author || undefined,
        image: video.thumbnail || undefined,
        pubDate: video.publishedAt,
        enclosure_url: playback,
        enclosure_type: 'video/mp4',
        media: video.thumbnail
            ? {
                  content: { url: playback, type: 'video/mp4', medium: 'video' },
                  thumbnail: { url: video.thumbnail },
              }
            : undefined,
    };
};
