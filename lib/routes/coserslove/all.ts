import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';
import {
    baseUrl,
    buildM3u8Url,
    collectAlbumPhotos,
    fetchAlbumPage,
    getPublishDate,
    PAGE_SIZE,
    parseAlbumList,
    parsePhotoCount,
    parseVideoDetail,
    parseVideoList,
    renderThrottled,
    toDataItem,
    toImageTag,
    toReadableImage,
} from './utils';

// Albums (48) and videos (24) together are 72 items; a multi-part video adds more on top.
// The default must not cut that in half, or the oldest albums silently vanish from the feed.
const DEFAULT_LIMIT = 72;
const MAX_ITEMS = 120;
const MAX_DETAIL_ITEMS = 48;
// The render host caps concurrent renders at 3 and runs in a container with a 512 process
// limit, so asking for more than a couple in parallel only makes everything slower.
const CONCURRENCY = 2;

export const route: Route = {
    path: '/all',
    categories: ['picture'],
    example: '/coserslove/all',
    name: '全部',
    maintainers: ['tylinux'],
    features: {
        requireConfig: false,
        requirePuppeteer: false,
        antiCrawler: true,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
        nsfw: true,
    },
    radar: [
        {
            source: ['coserslove.com/'],
            target: '/all',
        },
    ],
    handler,
    description: `把图集和视频合并成一个入口，按发布时间倒序排列。

两类内容的发布时间分别来自各自详情页的 schema.org 数据（图集为 \`datePublished\`，视频为 \`uploadDate\`），结果存放在常驻缓存中，由定时预热任务持续更新，因此刷新时无需为取时间重新渲染。

图集条目带全部可公开访问的图片；视频条目为每一集内嵌播放器，直链指向站点原始 HLS，不经转码。`,
};

type Entry = { item: DataItem; pubDate?: Date; fallback: number };

/** Turn one album into a feed item, reusing the same shape as /album. */
const albumItem = (album: Awaited<ReturnType<typeof parseAlbumList>>[number], photos: string[]): DataItem => {
    if (photos.length === 0) {
        return toDataItem(album);
    }
    const cover = toReadableImage(album.cover);
    const gallery = photos.map((photo) => toImageTag(photo)).join('');
    return {
        title: album.coser ? `${album.title} (@${album.coser})` : album.title,
        link: album.link,
        description: `${gallery}<p>共 ${photos.length} 张 · <a href="${album.link}">查看原页面</a></p>`,
        image: cover || undefined,
        media: cover
            ? { content: { url: cover, type: 'image/jpeg', medium: 'image' }, thumbnail: { url: cover } }
            : undefined,
    };
};

/** Turn one video (all its parts) into feed items, as /video does. */
const videoItems = (video: { id: string; link: string }, detail: ReturnType<typeof parseVideoDetail>): DataItem[] => {
    const parts = detail.parts.length > 0 ? detail.parts : [{ id: video.id }];
    const poster = detail.poster ? toReadableImage(detail.poster) : '';
    const base = detail.title
        .replace(/\s*-\s*视频\s*\d+\s*\/\s*\d+\s*$/, '')
        .replace(/\s*-\s*Cosplay视频\s*$/, '')
        .replace(/\s*-\s*\d+\s*$/, '')
        .trim();
    const format = (seconds?: number) => {
        if (!seconds || seconds <= 0) return '';
        return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    };

    return parts.map((part, index) => {
        const stream = buildM3u8Url(part.id);
        const pageLink = `${baseUrl}/video/${part.id}`;
        const label = parts.length > 1 ? `第 ${index + 1} 集` : '';
        const title = [base || video.id, label].filter(Boolean).join(' ');
        const heading = parts.length > 1 ? `<p><strong>${label}${format(part.durationSeconds) ? ` (${format(part.durationSeconds)})` : ''}</strong></p>` : '';
        const player = `<video width="1280" height="720" controls="controls" poster="${poster}" src="${stream}" style="max-width:100%;height:auto;display:block"></video>`;
        const links = `<p><a href="${stream}">视频直链（HLS）</a> · <a href="${pageLink}">查看原页面</a>${parts.length > 1 ? ` · 共 ${parts.length} 集` : ''}</p>`;
        return {
            title,
            link: pageLink,
            description: `${heading}${player}${links}`,
            image: poster || undefined,
            enclosure_url: stream,
            enclosure_type: 'application/vnd.apple.mpegurl',
            media: { content: { url: stream, type: 'application/vnd.apple.mpegurl', medium: 'video' }, thumbnail: poster ? { url: poster } : undefined },
        };
    });
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? DEFAULT_LIMIT) || DEFAULT_LIMIT;
    const limit = Math.min(requested, MAX_ITEMS);
    const entries: Entry[] = [];

    // ---- albums ----
    const albums: ReturnType<typeof parseAlbumList> = [];
    const seenAlbums = new Set<string>();
    for (let page = 1; page <= Math.ceil(limit / PAGE_SIZE); page++) {
        const html = await fetchAlbumPage(page);
        let added = 0;
        for (const album of parseAlbumList(html)) {
            if (!seenAlbums.has(album.id)) {
                seenAlbums.add(album.id);
                albums.push(album);
                added++;
            }
        }
        if (added === 0 || albums.length >= MAX_DETAIL_ITEMS) break;
    }

    for (let i = 0; i < albums.length; i += CONCURRENCY) {
        const batch = albums.slice(i, i + CONCURRENCY);
        const resolved = await Promise.all(
            batch.map(async (album) => {
                let photos: string[] = [];
                try {
                    photos = await collectAlbumPhotos(album);
                } catch {
                    // cover only on failure
                }
                return { album, photos, pubDate: await getPublishDate('album', album.id) };
            })
        );
        for (const { album, photos, pubDate } of resolved) {
            // pubDate has to go on the item itself, not just the sort key, or readers show no
            // date and the ordering looks arbitrary.
            entries.push({ item: { ...albumItem(album, photos), pubDate }, pubDate, fallback: entries.length });
        }
    }

    // ---- videos ----
    const listHtml = await renderThrottled(`${baseUrl}/albums/with-video`);
    const videos = parseVideoList(listHtml).slice(0, 24);
    for (let i = 0; i < videos.length; i += CONCURRENCY) {
        const batch = videos.slice(i, i + CONCURRENCY);
        const resolved = await Promise.all(
            batch.map(async (video) => {
                let detail: ReturnType<typeof parseVideoDetail> | undefined;
                try {
                    detail = parseVideoDetail(await renderThrottled(video.link));
                } catch {
                    // keep the id as a minimal item
                }
                return { video, detail, pubDate: await getPublishDate('video', video.id) };
            })
        );
        for (const { video, detail, pubDate } of resolved) {
            const items = detail ? videoItems(video, detail) : [{ title: video.id, link: video.link, description: `<p><a href="${video.link}">查看原页面</a></p>` }];
            for (const item of items) {
                entries.push({ item: { ...item, pubDate }, pubDate, fallback: entries.length });
            }
        }
    }

    // Newest first; anything without a timestamp keeps its original relative order at the end.
    entries.sort((a, b) => {
        if (a.pubDate && b.pubDate) return b.pubDate.getTime() - a.pubDate.getTime();
        if (a.pubDate) return -1;
        if (b.pubDate) return 1;
        return a.fallback - b.fallback;
    });

    return {
        title: 'Cosers爱 - 全部',
        link: baseUrl,
        description: 'Cosers爱 - 图集与视频',
        language: 'zh-CN',
        item: entries.slice(0, limit).map((e) => e.item),
        allowEmpty: true,
    };
}
