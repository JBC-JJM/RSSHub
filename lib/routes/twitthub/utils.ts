import { load } from 'cheerio';
import Redis from 'ioredis';

import { config } from '@/config';
import type { DataItem } from '@/types';
import logger from '@/utils/logger';
import ofetch from '@/utils/ofetch';

export const baseUrl = 'https://www.twitthub.com';

// twitthub.com is a Next.js app behind a Vercel Security Checkpoint, so pages are fetched
// through a self-hosted Chromium renderer (the same one the coserslove route uses, because
// Vercel has no browser binary). That host is reached through an Altare tunnel.
const RENDER_SERVICE = 'https://3000-agrdo3niil5z6els4cr2psspcq.instabox.tech';
const RENDER_KEY = 'csr_1ba63d9d9c27c20c0385b4e2353d391780ece3100a8960d0';

// Shared cache, same Redis the coserslove route uses: reading through the tunnel costs seconds
// per key, while Redis answers in milliseconds.
const redisUrl = config.redis?.url ?? '';
const redis = redisUrl
    ? new Redis(redisUrl, {
          maxRetriesPerRequest: 2,
          connectTimeout: 10000,
      })
    : null;

if (redis) {
    // An unhandled ioredis error event floods the log on every reconnect attempt. A cache
    // outage should degrade to a cache miss, not spam.
    redis.on('error', () => {});
} else {
    // Vercel's build step imports this module without runtime-only secrets. Without the guard
    // ioredis would fall back to 127.0.0.1:6379 and log ECONNREFUSED for the whole build.
    logger.warn('Twitthub route: REDIS_URL is not set, the shared cache is disabled.');
}

const remoteCacheGet = async (key: string): Promise<string | null> => {
    if (!redis) {
        return null;
    }
    try {
        const value = await redis.get(key);
        return typeof value === 'string' && value ? value : null;
    } catch {
        return null;
    }
};

const remoteCacheSet = async (key: string, value: string, ttlSeconds: number): Promise<void> => {
    if (!redis) {
        return;
    }
    try {
        await redis.set(key, value, 'EX', Math.max(1, Math.floor(ttlSeconds)));
    } catch {
        // A cache write failure must never fail the feed.
    }
};

const remoteCacheGetJson = async <T>(key: string): Promise<T | null> => {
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
 * Retried because the link to the renderer occasionally drops a slow request.
 *
 * Failures are counted: three in a row mean the renderer is down, and further calls fail
 * immediately for a few minutes instead of spending the whole retry budget per refresh.
 */
const HTML_LISTING_TTL = 3 * 60 * 60;
const HTML_DETAIL_TTL = 24 * 60 * 60;

const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 3 * 60 * 1000;

let renderFailures = 0;
let renderBlockedUntil = 0;

export const renderViaService = async (url: string): Promise<string> => {
    const isListing = /\/$/.test(new URL(url).pathname);
    const cacheKey = `render:html:${url}`;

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
            const html = await ofetch<string>(endpoint, { responseType: 'text', timeout: 120000, retry: 0 });
            if (html && html.length > 5000 && !/Just a moment|Security Checkpoint/i.test(html.slice(0, 2000))) {
                await remoteCacheSet(cacheKey, html, isListing ? HTML_LISTING_TTL : HTML_DETAIL_TTL);
            }
            renderFailures = 0;
            renderBlockedUntil = 0;
            return html;
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
        }
    }
    renderFailures++;
    if (renderFailures >= BREAKER_THRESHOLD) {
        renderBlockedUntil = Date.now() + BREAKER_COOLDOWN_MS;
        renderFailures = 0;
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
};

// ---------------------------------------------------------------------------
// Twitter direct video
//
// twitthub is only an index: every card links to /v/<tweetId>, and the clip itself lives on
// Twitter. Twitter publishes a plain mp4 on video.twimg.com that needs no cookie, no signed
// token and no transcoding, and its CDN answers a range request in ~30ms. That is far better
// than relaying bytes through the render host, which costs a browser session and gets rate
// limited.
//
// The lookup is done once per tweet and cached, since a published tweet's media never changes.
// If Twitter has dropped the tweet (Tombstone / BounceDeleted) the caller falls back to the
// relay so the item still plays.
// ---------------------------------------------------------------------------

const TWITTER_BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
const TWITTER_QUERY_ID = '559hs_YZNV4IgA3Z6zIIuw';
const TWITTER_VIDEO_CACHE_TTL = 7 * 24 * 60 * 60;
const TWITTER_VIDEO_CACHE_KEY = (tweetId: string): string => `twitter:video:${tweetId}`;

const TWITTER_TWEET_FEATURES = {
    rweb_tipjar_consumption_enabled: true,
    responsive_web_graphql_exclude_directive_enabled: true,
    verified_phone_label_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    articles_preview_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    tweet_awards_web_tipping_enabled: false,
    creator_subscriptions_quote_tweet_preview_enabled: false,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    rweb_video_timestamps_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: true,
    responsive_web_enhance_cards_enabled: false,
};

/** Collect the highest-bitrate mp4 url from an arbitrary GraphQL payload. */
const findBestVideo = (payload: unknown): string | undefined => {
    let best: { url: string; bitrate: number } | undefined;
    const walk = (node: unknown): void => {
        if (!node || typeof node !== 'object') {
            return;
        }
        if (Array.isArray(node)) {
            node.forEach(walk);
            return;
        }
        const record = node as Record<string, unknown>;
        const media = (record.extended_entities as { media?: { video_info?: { variants?: { content_type?: string; bitrate?: number; url?: string }[] } }[] } | undefined)?.media;
        if (Array.isArray(media)) {
            for (const entry of media) {
                for (const variant of entry.video_info?.variants ?? []) {
                    if (variant.content_type === 'video/mp4' && variant.url && (variant.bitrate ?? 0) > (best?.bitrate ?? -1)) {
                        best = { url: variant.url, bitrate: variant.bitrate ?? 0 };
                    }
                }
            }
        }
        Object.values(record).forEach(walk);
    };
    walk(payload);
    return best?.url;
};

/**
 * Resolve the direct mp4 for one tweet.
 *
 * Alias of {@link getTwitterVideoUrls} for the single-tweet case.
 */
export const getTwitterVideoUrl = async (tweetId: string): Promise<string | undefined> => {
    const resolved = await getTwitterVideoUrls([tweetId]);
    return resolved.get(tweetId);
};

/**
 * Resolve the direct mp4 for many tweets with one cache read.
 *
 * Upstash bills per command, and a refresh lists 20 tweets, so reading one key at a time made a
 * single feed request cost 20 commands. One MGET covers the whole set; only the tweets missing
 * from the cache reach Twitter.
 */
export const getTwitterVideoUrls = async (tweetIds: string[]): Promise<Map<string, string | undefined>> => {
    const out = new Map<string, string | undefined>();
    if (tweetIds.length === 0) {
        return out;
    }

    let values: (string | null)[] = [];
    try {
        values = redis ? await redis.mget(tweetIds.map((tweetId) => TWITTER_VIDEO_CACHE_KEY(tweetId))) : [];
    } catch {
        // A cache failure only costs a lookup, never the feed.
    }

    const missing: string[] = [];
    tweetIds.forEach((tweetId, index) => {
        const value = values[index];
        if (typeof value === 'string') {
            // An empty string is a deliberate cache entry: "Twitter has no video for this tweet".
            out.set(tweetId, value || undefined);
        } else {
            missing.push(tweetId);
        }
    });

    const LOOKUP_CONCURRENCY = 4;
    for (let i = 0; i < missing.length; i += LOOKUP_CONCURRENCY) {
        const batch = missing.slice(i, i + LOOKUP_CONCURRENCY);
        const resolved = await Promise.all(
            batch.map(async (tweetId) => {
                try {
                    return await fetchTwitterVideoUrl(tweetId);
                } catch {
                    return undefined;
                }
            })
        );
        batch.forEach((tweetId, index) => out.set(tweetId, resolved[index]));
    }

    return out;
};

/**
 * The direct mp4 for one tweet, from Twitter's own API, or undefined when the tweet is gone.
 *
 * Uses the logged-in TweetDetail endpoint: the public syndication endpoint answers
 * `TweetTombstone` for most of the tweets twitthub indexes, while an authenticated session
 * still gets the media for many of them.
 */
async function fetchTwitterVideoUrl(tweetId: string): Promise<string | undefined> {
    const cacheKey = TWITTER_VIDEO_CACHE_KEY(tweetId);

    // config.twitter.authToken is an array (comma-separated in the env), so take the first.
    const token = config.twitter?.authToken?.[0]?.trim();
    if (!token) {
        return undefined;
    }

    const variables = {
        focalTweetId: tweetId,
        with_rux_injections: false,
        rankingMode: 'Relevance',
        includePromotedContent: false,
        withCommunity: false,
        withQuickPromoteEligibilityTweetFields: true,
        withBirdwatchNotes: true,
        withVoice: true,
    };
    // ct0 must match the session but is not otherwise validated; any 32-char value works.
    const csrf = '0123456789abcdef0123456789abcdef';

    try {
        const payload = await ofetch<unknown>(
            `https://x.com/i/api/graphql/${TWITTER_QUERY_ID}/TweetDetail?variables=${encodeURIComponent(JSON.stringify(variables))}&features=${encodeURIComponent(JSON.stringify(TWITTER_TWEET_FEATURES))}`,
            {
                headers: {
                    authorization: `Bearer ${TWITTER_BEARER}`,
                    'x-csrf-token': csrf,
                    cookie: `auth_token=${token}; ct0=${csrf}`,
                    'content-type': 'application/json',
                    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    'x-twitter-active-user': 'yes',
                    'x-twitter-auth-type': 'OAuth2Session',
                    'x-twitter-client-language': 'en',
                },
                timeout: 30000,
                retry: 0,
            }
        );
        const url = findBestVideo(payload);
        await remoteCacheSet(cacheKey, url ?? '', TWITTER_VIDEO_CACHE_TTL);
        return url;
    } catch {
        // Rate limits and transient failures are not cached, so the next refresh retries.
        return undefined;
    }
}

/**
 * Playable mp4 for one tweet, proxied through the render service.
 *
 * Used only when Twitter will not hand over a direct url (its clip is gone and twitthub still
 * holds a copy). `media.twitthub.com` mints a signed link from `POST /token` that resolves only
 * for the browser session that created it, so the bytes have to be relayed.
 */
export const toPlaybackUrl = (tweetId: string): string => `${RENDER_SERVICE}/th/${tweetId}.mp4?key=${encodeURIComponent(RENDER_KEY)}`;

/** Thumbnails come from Supabase storage as webp with `x-robots-tag: none`; some readers
 * refuse both the format and the no-index header, so pass them through the same JPEG proxy the
 * coserslove route uses. */
export const toThumbnail = (url: string): string =>
    url ? `https://images.weserv.nl/?url=${encodeURIComponent(url)}&output=jpg&w=800` : '';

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
 * Build the feed item. The player points at Twitter's own mp4 when the tweet still exists
 * there - that url needs no cookie, no signature and no transcoding, and its CDN is far faster
 * than relaying bytes through this project's server. When Twitter has dropped the tweet, the
 * relayed copy is used so the item still plays.
 */
export const toDataItem = (video: VideoItem, twitterVideoUrl?: string): DataItem => {
    const title = video.title || (video.author ? `@${video.author} 的视频` : video.tweetId);
    const details = [video.author ? `@${video.author}` : '', video.durationText].filter(Boolean).join(' · ');
    // width/height are what makes readers lay out a player at all, but the literal values
    // would overflow a phone. The inline style caps the rendered box to the column width
    // while keeping the attributes for detection and aspect ratio.
    const playback = twitterVideoUrl || toPlaybackUrl(video.tweetId);
    const thumbnail = toThumbnail(video.thumbnail);
    const player = `<video width="1280" height="720" controls="controls" poster="${thumbnail}" src="${playback}" style="max-width:100%;height:auto;display:block"></video>`;
    const source = twitterVideoUrl ? '原视频（Twitter 直链）' : '视频（中转）';
    const links = `<p><a href="${playback}">${source}</a> · <a href="${video.link}">查看原页面</a></p>`;
    const footer = `<p>${details}</p>`;

    return {
        title,
        link: video.link,
        description: `${player}${links}${footer}`,
        author: video.author || undefined,
        image: thumbnail || undefined,
        pubDate: video.publishedAt,
        enclosure_url: playback,
        enclosure_type: 'video/mp4',
        media: thumbnail
            ? {
                  content: { url: playback, type: 'video/mp4', medium: 'video' },
                  thumbnail: { url: thumbnail },
              }
            : undefined,
    };
};

const LISTING_CACHE_KEY = 'twitthub:listing';
// The listing only gains items, so the last good copy stays useful for days.
const LISTING_CACHE_SECONDS = 7 * 24 * 60 * 60;

/** JSON turns the publish date into a string; turn it back before building the feed. */
type StoredVideo = Omit<VideoItem, 'publishedAt'> & { publishedAt?: string };

const reviveItem = (stored: StoredVideo): VideoItem => ({
    ...stored,
    publishedAt: stored.publishedAt ? new Date(stored.publishedAt) : undefined,
});

/**
 * The listing, from the renderer when it is up and from the last good copy when it is not.
 *
 * The render host naps whenever it is idle, and letting it throw turned the whole feed into a
 * 503. Serving the previous listing keeps the feed alive, just a little stale.
 */
export const getListing = async (): Promise<VideoItem[]> => {
    try {
        const html = await renderViaService(`${baseUrl}/`);
        const items = parseListing(html);
        if (items.length > 0) {
            await remoteCacheSet(LISTING_CACHE_KEY, JSON.stringify(items), LISTING_CACHE_SECONDS);
            return items;
        }
    } catch {
        // Fall through to the stored copy.
    }
    const stored = await remoteCacheGetJson<StoredVideo[]>(LISTING_CACHE_KEY);
    return stored ? stored.map(reviveItem) : [];
};
