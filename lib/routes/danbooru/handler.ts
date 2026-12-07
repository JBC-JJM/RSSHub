import type { Context } from 'hono';

import type { DataItem } from '@/types';
import cache from '@/utils/cache';
import ofetch from '@/utils/ofetch';

import { apiUrl, baseUrl, HEADERS, PER_SOURCE_LIMIT, SOURCES } from './const';
import { toDataItem } from './render';
import type { DanbooruPost } from './types';

// A published post is editable and its score keeps moving, so the list is not immutable, but a
// few minutes of staleness beats a request per reader refresh.
const CACHE_SECONDS = 10 * 60;

/**
 * One source's posts.
 *
 * The JSON endpoint is used rather than the Atom feed: the feed's `<content>` carries only a
 * 360px JPEG, which flattens animations, hides video behind a still and softens ordinary images,
 * while this endpoint returns the original file URL and its type.
 *
 * Tags are joined with `+` exactly as the site's own Atom links do, and the headers carry an
 * honest user agent: the randomised browser fingerprint RSSHub sends by default is challenged.
 */
const fetchSource = (tags: string, limit: number): Promise<DanbooruPost[]> =>
    cache.tryGet(`danbooru:merged:${tags}`, () => ofetch<DanbooruPost[]>(`${apiUrl}?tags=${tags.split(' ').join('+')}&limit=${limit}`, { headers: { ...HEADERS } }), CACHE_SECONDS) as Promise<DanbooruPost[]>;

async function handler(ctx: Context) {
    const limit = Number(ctx.req.query('limit')) || PER_SOURCE_LIMIT;

    // The three lists are independent, so they are fetched together instead of one after another.
    // A source that fails only costs its own entries.
    const batches = await Promise.all(
        SOURCES.map(async (source) => {
            try {
                return await fetchSource(source.tags, limit);
            } catch {
                return [] as DanbooruPost[];
            }
        })
    );

    const posts: DanbooruPost[] = [];
    const seen = new Set<number>();
    for (const batch of batches) {
        for (const post of batch) {
            // The same post can carry both the animated and the video tag, or rank highly while
            // also being an animation; it belongs in the feed once.
            if (seen.has(post.id)) {
                continue;
            }
            seen.add(post.id);
            posts.push(post);
        }
    }

    // The player page is addressed on this instance, so the origin has to come from the request:
    // a reader resolves links against the host it fetched the feed from.
    const origin = new URL(ctx.req.url).origin;
    const items: DataItem[] = posts.map((post) => toDataItem(post, origin));

    return {
        title: 'Danbooru - GIFs, ranked and video',
        link: `${baseUrl}/posts?tags=order%3Arank`,
        language: 'en' as const,
        item: items,
        allowEmpty: true,
    };
}

export { handler };
