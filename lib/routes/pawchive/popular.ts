import pMap from 'p-map';

import type { DataItem, Route } from '@/types';
import cache from '@/utils/cache';
import ofetch from '@/utils/ofetch';
import { parseDate } from '@/utils/parse-date';

import { apiBaseUrl, baseUrl, fileUrl, thumbnailUrl } from './const';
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

每条帖子会带上正文与全部附件：图片以原站缩略图内嵌，视频与音频用播放器内嵌其直链，其余文件（压缩包等）给出下载链接。

少数文件站点尚未导入，只提供约 6 小时有效的临时签名地址；这类文件以「临时链接」标注而不内嵌播放器，想看请尽快或到原帖查看。`,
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
 *
 * Entries are refreshed every three hours because a withheld file's signed URL lives for about
 * six: caching for longer would serve links that have already died.
 */
const POST_CACHE_SECONDS = 3 * 60 * 60;

const fetchPost = (card: Card): Promise<PawchivePost> =>
    cache.tryGet(`pawchive:popular:post:${card.service}:${card.user}:${card.id}`, () => ofetch<PawchivePost>(`${apiBaseUrl}/${card.service}/user/${card.user}/post/${card.id}`), POST_CACHE_SECONDS);

/**
 * The thumbnail host answers every stored file with a stable, long-cached image, which is what
 * makes it usable in a feed: the archive withholds a direct link for some files and hands out a
 * short-lived signed URL instead.
 *
 * It flattens animated GIFs to a single frame, though - a 147-frame GIF comes back as one still
 * image of a few kilobytes - so animations must come from the file host instead.
 */
const thumbnailOf = (path: string): string => `${thumbnailUrl}${path}`;

/**
 * Direct file link.
 *
 * The archive splits its bytes over numbered media hosts and `file.pawchive.pw` only redirects to
 * one, keeping the path. That redirect is invisible to a browser but not to every image proxy a
 * reader may route through - several do not follow it and show a broken frame - so the real host
 * is used when the API reports it and the shared host is only the fallback.
 */
const downloadOf = (path: string, server?: string): string => (server ? `${server}/data${path}` : `${fileUrl}${path}`);

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'jfif']);
// A GIF is very likely animated, and the thumbnail host would serve only its first frame.
const ANIMATED_EXTENSIONS = new Set(['gif']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'mkv']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'ogg', 'wav', 'flac']);

/** MIME type for the media a reader can play inline; images keep the host's own label. */
const MEDIA_TYPE: Record<string, string> = {
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    ogg: 'audio/ogg',
    wav: 'audio/wav',
    flac: 'audio/flac',
};

/**
 * One entry per file, mirroring the coserslove video route: media the reader can play is embedded
 * with its direct URL, everything else becomes a link.
 *
 * A `deferred` file has no path: the archive knows of it but has not imported it, so the only
 * reachable form is a signed URL. That signature is good for about six hours, which is shorter
 * than this feed's cache, so it is offered as a link rather than embedded - an expired player
 * looks broken, an expired link is just a link.
 */
const renderFiles = (post: PawchivePost): string => {
    const files = [post.file, ...(post.attachments ?? [])];
    const seen = new Set<string>();
    const blocks: string[] = [];
    for (const file of files) {
        if (!file?.name && !file?.path) {
            continue;
        }
        const key = file.path ?? file.name ?? '';
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        const name = file.name ?? file.path ?? '';
        const extension = (name.split('.').pop() ?? '').toLowerCase();
        const direct = file.path ? downloadOf(file.path, file.server) : undefined;

        if (file.path && ANIMATED_EXTENSIONS.has(extension)) {
            // An animated GIF has to come from the file host: the thumbnail host keeps the first
            // frame only, which is why a still would appear where an animation belongs.
            blocks.push(`<p><img src="${downloadOf(file.path, file.server)}" alt="${name}" style="max-width:100%;height:auto"></p>`);
        } else if (file.path && IMAGE_EXTENSIONS.has(extension)) {
            blocks.push(`<p><img src="${thumbnailOf(file.path)}" alt="${name}" style="max-width:100%;height:auto"></p>`);
        } else if (direct && VIDEO_EXTENSIONS.has(extension)) {
            // Explicit width/height let a reader lay the player out instead of collapsing it; the
            // inline style then caps the box so it cannot overflow a phone.
            blocks.push(`<p><video width="1280" height="720" controls="controls" src="${direct}" style="max-width:100%;height:auto;display:block"></video></p>` + `<p><a href="${direct}">视频直链</a> · ${name}</p>`);
        } else if (direct && AUDIO_EXTENSIONS.has(extension)) {
            blocks.push(`<p><audio controls="controls" preload="metadata" src="${direct}"></audio></p><p><a href="${direct}">音频直链</a> · ${name}</p>`);
        } else if (direct) {
            blocks.push(`<p><a href="${direct}">${name}</a></p>`);
        } else if (file.temp_url) {
            blocks.push(`<p><a href="${file.temp_url}">${name}</a>（临时链接，见原帖）</p>`);
        } else {
            blocks.push(`<p>${name}（尚未导入，见原帖）</p>`);
        }
    }
    return blocks.join('');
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
        const body = post ? renderFiles(post) : '';
        const content = post?.content && post.content !== '<p></p>' ? post.content : '';

        const mainPath = post?.file?.path;
        const mainServer = post?.file?.server;
        const mainExtension = (mainPath?.split('.').pop() ?? '').toLowerCase();
        const mainIsAnimated = Boolean(mainPath) && ANIMATED_EXTENSIONS.has(mainExtension);

        // The cover keeps its animation: a thumbnail would reduce it to the first frame.
        const cover = mainPath ? (mainIsAnimated ? downloadOf(mainPath, mainServer) : thumbnailOf(mainPath)) : undefined;

        // A post whose main file is media should expose that media as the enclosure, so a reader
        // can play it straight from the list; the cover labels itself otherwise.
        const mainType = mainPath ? MEDIA_TYPE[mainExtension] : undefined;
        const enclosure = mainPath && mainType ? downloadOf(mainPath, mainServer) : cover;
        const enclosureType = mainPath && mainType ? mainType : mainPath && mainIsAnimated ? 'image/gif' : cover ? 'image/webp' : undefined;

        return {
            title: post?.title || 'Untitled Post',
            // The ranking is deliberately not part of the guid: a post that climbs the chart
            // must not reappear in a reader as a new entry.
            guid: `pawchive:${card.service}:${card.user}:post:${card.id}`,
            link,
            description: `${content}${body}<p><a href="${link}">查看原帖</a></p>`,
            image: cover,
            pubDate: post?.published ? parseDate(post.published) : undefined,
            enclosure_url: enclosure,
            enclosure_type: enclosureType,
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
