export const baseUrl = 'https://danbooru.donmai.us';
export const apiUrl = `${baseUrl}/posts.json`;

/**
 * The smallest thumbnail the CDN publishes.
 *
 * Only two sizes exist - `180x180` and `360x360` - and both are single-frame JPEG; there is no
 * downscaled animation. So this is used for covers and stills, while an animated GIF has to keep
 * pointing at its original file.
 */
export const THUMBNAIL_SIZE = '180x180';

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
