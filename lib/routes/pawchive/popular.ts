import pMap from 'p-map';

import type { DataItem, Route } from '@/types';
import cache from '@/utils/cache';
import ofetch from '@/utils/ofetch';
import { parseDate } from '@/utils/parse-date';

import { apiBaseUrl, baseUrl, thumbnailUrl } from './const';
import type { PawchivePost } from './types';

// The site counts a week as the seven days from a reference date and answers a redirect to the
// Tuesday that starts that week, so the handler resolves the Tuesday itself rather than paying
// for a hop.
const PERIOD = 'week';
// The identifying attributes sit on the <article> tag itself, so the whole match is read
// rather than only the enclosed block.
const CARD_PATTERN = /<article[^>]*class="post-card[^"]*"[^>]*>[\s\S]*?<\/article>/g;

export const route: Route = {
    path: '/popular',
    categories: ['anime'],
    example: '/pawchive/popular',
    features: {
        requireConfig: false,
        requirePuppeteer: false,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
        nsfw: true,
    },
    radar: [
        {
            source: ['pawchive.pw/posts/popular'],
            target: '/popular',
        },
    ],
    name: 'Popular posts of the week',
    maintainers: ['tylinux'],
    handler,
    description: `每週热门帖子榜（Patreon / Pixiv Fanbox 存档），取前 50 条。

榜单是**滚动的一周**（站点从基准日往后数 7 天）而非自然周，因此这个路由每次刷新都代表「当前这一周」，无需参数。

每条帖子会带上正文与全部可公开访问的附件：图片以原站缩略图内嵌（站点未提供直链的文件，其临时签名地址会过期，故仅内嵌长期有效的缩略图），其余文件给出原帖链接。`,
};

type Card = {
    service: string;
    id: string;
    user: string;
};

/** The listing is server-rendered HTML, and it is the only place the weekly ranking exists. */
const parseListing = (html: string): Card[] => {
    const cards: Card[] = [];
    const seen = new Set<string>();
    for (const match of html.matchAll(CARD_PATTERN)) {
        const block = match[0];
        const service = block.match(/data-service="([^"]+)"/)?.[1];
        const id = block.match(/data-id="([^"]+)"/)?.[1];
        const user = block.match(/data-user="([^"]+)"/)?.[1];
        if (!service || !id || !user || seen.has(id)) {
            continue;
        }
        seen.add(id);
        cards.push({ service, id, user });
    }
    return cards;
};

/**
 * The listing only carries a title and a thumbnail, so the body and the files need the post
 * endpoint. It answers in about 700 bytes, while rendering the post page costs 40-100 KB, and
 * a published post barely changes - hence the cache.
 */
const fetchPost = (card: Card): Promise<PawchivePost> => cache.tryGet(`pawchive:popular:post:${card.service}:${card.user}:${card.id}`, () => ofetch<PawchivePost>(`${apiBaseUrl}/${card.service}/user/${card.user}/post/${card.id}`));

/**
 * The thumbnail host answers every stored file with a stable, long-cached image, which is what
 * makes it usable in a feed: the archive withholds a direct link for some files and hands out a
 * per-request signed URL instead, and that URL expires within days.
 */
const thumbnailOf = (path: string): string => `${thumbnailUrl}${path}`;

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'jfif']);

/** Images are embedded from the thumbnail host; anything else is named and left to the post page. */
const renderFiles = (post: PawchivePost): string => {
    const files = [post.file, ...(post.attachments ?? [])];
    const seen = new Set<string>();
    const images: string[] = [];
    const others: string[] = [];
    for (const file of files) {
        if (!file?.name && !file?.path) {
            continue;
        }
        const key = file.path ?? file.name;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        // A deferred attachment is known to the archive but not imported yet, so it has no path
        // and therefore no thumbnail - only a name to show.
        const extension = (file.path?.split('.').pop() ?? '').toLowerCase();
        if (file.path && IMAGE_EXTENSIONS.has(extension)) {
            images.push(`<p><img src="${thumbnailOf(file.path)}" alt="${file.name ?? ''}" style="max-width:100%;height:auto"></p>`);
        } else {
            others.push(`<li>${file.name ?? file.path}</li>`);
        }
    }
    const list = others.length > 0 ? `<p>其他文件（见原帖）</p><ul>${others.join('')}</ul>` : '';
    return images.join('') + list;
};

/**
 * Start of the week containing `date`, as the site defines it: every week runs Tuesday to
 * Tuesday. Asking for any other day answers a 302 to the Tuesday, so evaluating it here keeps
 * the request on one hop and preserves query parameters the redirect would drop.
 */
const weekStart = (date: Date): string => {
    const day = date.getUTCDay();
    // getUTCDay: Sunday 0 ... Saturday 6. The week starts on Tuesday, which is 2.
    const offset = (day - 2 + 7) % 7;
    const start = new Date(date);
    start.setUTCDate(start.getUTCDate() - offset);
    return start.toISOString().slice(0, 10);
};

async function handler() {
    const listingUrl = `${baseUrl}/posts/popular?date=${weekStart(new Date())}&period=${PERIOD}`;
    const html = await ofetch<string, 'text'>(listingUrl, {
        headers: { accept: 'text/html,application/xhtml+xml' },
        responseType: 'text',
    });

    const cards = parseListing(html).slice(0, 50);

    // The archive rate-limits, and a wider pool only makes it throttle us sooner. p-map keeps a
    // fixed number of lookups in flight without awaiting one batch at a time.
    const posts = await pMap(
        cards,
        async (card) => {
            try {
                return { card, post: await fetchPost(card) };
            } catch {
                // A post that vanished from the archive still renders as a title-only entry.
                return { card, post: undefined };
            }
        },
        { concurrency: 4 }
    );

    const items: DataItem[] = posts.map(({ card, post }) => {
        const link = `${baseUrl}/${card.service}/user/${card.user}/post/${card.id}`;
        const thumbnail = post?.file?.path ? thumbnailOf(post.file.path) : undefined;
        const body = post ? renderFiles(post) : '';
        const content = post?.content && post.content !== '<p></p>' ? post.content : '';
        return {
            title: post?.title || 'Untitled Post',
            // The ranking is deliberately not part of the guid: a post that climbs the chart
            // must not reappear in a reader as a new entry.
            guid: `pawchive:${card.service}:${card.user}:post:${card.id}`,
            link,
            description: `${content}${body}<p><a href="${link}">查看原帖</a></p>`,
            image: thumbnail,
            pubDate: post?.published ? parseDate(post.published) : undefined,
            enclosure_url: thumbnail,
            enclosure_type: thumbnail ? 'image/webp' : undefined,
        };
    });

    return {
        title: 'Pawchive - Popular posts this week',
        link: `${baseUrl}/posts/popular`,
        image: `${baseUrl}/static/logo.png`,
        language: 'en' as const,
        item: items,
        allowEmpty: true,
    };
}
