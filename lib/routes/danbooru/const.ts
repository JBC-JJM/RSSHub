export const baseUrl = 'https://danbooru.donmai.us';
export const apiUrl = `${baseUrl}/posts.json`;

/**
 * The size used for stills and covers.
 *
 * The site serves `180x180`, `360x360` and `720x720`; only the last is WebP. All three are
 * single-frame, so an animation shown at any of them is a still.
 */
export const THUMBNAIL_SIZE = '360x360';

/**
 * Image proxy for anything embedded in a feed item.
 *
 * The CDN answers a request that carries a browser user agent - which is what every reader sends
 * - with a Cloudflare challenge, so a hot-linked image renders as a broken frame. Photon is used
 * because weserv, the proxy the coserslove routes use, rejects the whole `.us` TLD.
 */
export const IMAGE_PROXY = 'https://i0.wp.com/';

/** Wrap an absolute CDN URL so a reader can actually fetch it. */
export const proxyImage = (url: string): string => `${IMAGE_PROXY}${url.replace(/^https?:\/\//, '')}`;

/**
 * The site sits behind Cloudflare, which answers the randomised browser fingerprint RSSHub
 * generates by default with a "Just a moment..." challenge. An honest user agent gets through.
 */
export const HEADERS = {
    'user-agent': 'Mozilla/5.0 (compatible; RSSHub/1.0; +https://github.com/JBC-JJM/RSSHub)',
    accept: 'application/json',
} as const;

/** How many posts each of the merged sources contributes. */
export const PER_SOURCE_LIMIT = 20;

/**
 * The three feeds this route merges. Their entries are concatenated in this order, each source
 * keeping its own ranking: the ranked list is ordered by score, the other two by time.
 */
export const SOURCES = [
    { tags: 'animated_gif rating:e', label: 'Animated GIF' },
    { tags: 'order:rank', label: 'Ranked' },
    { tags: 'video rating:explicit', label: 'Video' },
] as const;
