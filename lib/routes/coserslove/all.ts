import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';
import {
    baseUrl,
    buildM3u8Url,
    collectAlbumPhotos,
    fetchAlbumPage,
    getVideoListing,
    PAGE_SIZE,
    parseAlbumList,
    parsePhotoCount,
    parseVideoDetail,
    publishDateKey,
    remoteCacheGetMany,
    renderThrottled,
    storeVideoDetail,
    toDataItem,
    toImageTag,
    toReadableImage,
    videoDetailKey,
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

    // Read every cached photo list and publish date in one round trip. Doing this per album
    // cost 1.5-3.5s each over the tunnel, which dominated the request time.
    const albumPhotoKeys = albums.map((album) => `coserslove:album:${album.id}`);
    const albumDateKeys = albums.map((album) => publishDateKey('album', album.id));
    const albumCache = await remoteCacheGetMany([...albumPhotoKeys, ...albumDateKeys]);

    const photoOf = (albumId: string): string[] | undefined => {
        const raw = albumCache.get(`coserslove:album:${albumId}`);
        if (!raw) return undefined;
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
        } catch {
            return undefined;
        }
    };
    const dateOf = (key: string): Date | undefined => {
        const raw = albumCache.get(key);
        if (!raw) return undefined;
        const parsed = new Date(raw);
        return Number.isNaN(parsed.getTime()) ? undefined : parsed;
    };

    for (const album of albums) {
        let photos = photoOf(album.id);
        if (!photos) {
            // Only uncached albums need renders.
            try {
                photos = await collectAlbumPhotos(album);
            } catch {
                photos = [];
            }
        }
        const pubDate = dateOf(publishDateKey('album', album.id));
        // pubDate has to go on the item itself, not just the sort key, or readers show no
        // date and the ordering looks arbitrary.
        entries.push({ item: { ...albumItem(album, photos), pubDate }, pubDate, fallback: entries.length });
    }

    // ---- videos ----
    // Falls back to the stored listing when the render host is asleep, so this half of the
    // merged feed cannot take the whole route down.
    const videos = (await getVideoListing()).slice(0, 24);

    // Same idea for videos: their detail HTML and publish dates come back in one request.
    const videoHtmlKeys = videos.map((video) => `render:html:${video.link}`);
    const videoDateKeys = videos.map((video) => publishDateKey('video', video.id));
    const videoDetailKeys = videos.map((video) => videoDetailKey(video.id));
    const videoCache = await remoteCacheGetMany([...videoHtmlKeys, ...videoDateKeys, ...videoDetailKeys]);

    for (const video of videos) {
        let detail: ReturnType<typeof parseVideoDetail> | undefined;
        // The parsed detail outlives the page HTML by a week and needs no renderer.
        const storedDetail = videoCache.get(videoDetailKey(video.id));
        if (storedDetail) {
            try {
                detail = JSON.parse(storedDetail) as ReturnType<typeof parseVideoDetail>;
            } catch {
                detail = undefined;
            }
        }
        const cachedHtml = videoCache.get(`render:html:${video.link}`);
        if (!detail && cachedHtml) {
            try {
                detail = parseVideoDetail(cachedHtml);
                await storeVideoDetail(video.id, detail);
            } catch {
                detail = undefined;
            }
        }
        if (!detail) {
            try {
                detail = parseVideoDetail(await renderThrottled(video.link));
                await storeVideoDetail(video.id, detail);
            } catch {
                // The video is skipped below rather than emitted as a player-less stub.
            }
        }
        const rawDate = videoCache.get(publishDateKey('video', video.id));
        const parsedDate = rawDate ? new Date(rawDate) : undefined;
        const pubDate = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : undefined;

        if (!detail) {
            continue;
        }
        for (const item of videoItems(video, detail)) {
            entries.push({ item: { ...item, pubDate }, pubDate, fallback: entries.length });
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
