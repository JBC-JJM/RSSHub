import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';

import {
    baseUrl,
    buildM3u8Url,
    getVideoListing,
    parseVideoDetail,
    remoteCacheGetMany,
    renderViaService,
    storeVideoDetail,
    toReadableImage,
    videoDetailKey,
} from './utils';

const MAX_ITEMS = 50;

export const route: Route = {
    path: '/video',
    categories: ['picture'],
    example: '/coserslove/video',
    name: '视频',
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
            source: ['coserslove.com/albums/with-video'],
            target: '/video',
        },
    ],
    handler,
    description: `抓取 coserslove.com 中「含视频的图集」，每个视频带上它的**全部分集**（P1、P2…）。

页面受 Cloudflare 质询保护，通过自建渲染服务取回 HTML（该服务用真实 Chromium 过挑战）。正文内嵌 \`<video>\` 播放器，直接指向站点自己的 HLS（m3u8）流，不解码不改封装；下方同时给出直链与「查看原页面」。

分集列表来自详情页的「选集」数据，一次渲染即可拿到所有分集；实测流地址的路径 token 全站一致，因此其余分集无需再单独渲染。`,
};

const formatDuration = (seconds?: number): string => {
    if (!seconds || seconds <= 0) {
        return '';
    }
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return `${minutes}:${String(rest).padStart(2, '0')}`;
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? MAX_ITEMS) || MAX_ITEMS;
    // `limit` counts feed entries, and a multi-part video produces one entry per part, so a
    // few more source videos are visited than entries are returned.
    const limit = Math.min(requested, MAX_ITEMS);

    // Never throws: when the render host is down this serves the last good listing, so a
    // napping host costs freshness instead of the whole feed.
    const videos = (await getVideoListing()).slice(0, limit);

    // Pull every detail page's cached HTML in one request, then only render the misses. Asking
    // per page cost a round trip each, which dominated the request time for a list this long.
    const htmlCacheKey = (url: string): string => `render:html:${url}`;
    const cachedHtml = await remoteCacheGetMany([
        ...videos.map((video) => htmlCacheKey(video.link)),
        // The parsed detail outlives the page HTML by a week, so a sleeping render host costs
        // nothing once a video has been seen at least once.
        ...videos.map((video) => videoDetailKey(video.id)),
    ]);

    const items: DataItem[] = [];
    const pending: { video: (typeof videos)[number]; detail: ReturnType<typeof parseVideoDetail> }[] = [];
    for (const video of videos) {
        const stored = cachedHtml.get(videoDetailKey(video.id));
        if (stored) {
            try {
                pending.push({ video, detail: JSON.parse(stored) as ReturnType<typeof parseVideoDetail> });
                continue;
            } catch {
                // A corrupt entry is rebuilt from the page below.
            }
        }
        const html = cachedHtml.get(htmlCacheKey(video.link));
        if (html) {
            try {
                const detail = parseVideoDetail(html);
                pending.push({ video, detail });
                await storeVideoDetail(video.id, detail);
                continue;
            } catch {
                // Fall through and render it.
            }
        }
        pending.push({ video, detail: undefined as unknown as ReturnType<typeof parseVideoDetail> });
    }

    // Only the pages that were not cached need a render. The render host allows three at once,
    // so a wider pool here would only queue.
    const CONCURRENCY = 2;
    const missing = pending.filter((entry) => !entry.detail).map((entry) => entry.video);
    for (let i = 0; i < missing.length; i += CONCURRENCY) {
        const batch = missing.slice(i, i + CONCURRENCY);
        const parsed = await Promise.all(
            batch.map(async (video) => {
                try {
                    const html = await renderViaService(video.link);
                    const detail = parseVideoDetail(html);
                    await storeVideoDetail(video.id, detail);
                    return { video, detail };
                } catch {
                    return { video, detail: undefined };
                }
            })
        );
        for (const { video, detail } of parsed) {
            const slot = pending.find((entry) => entry.video.id === video.id);
            if (slot) {
                slot.detail = detail as ReturnType<typeof parseVideoDetail>;
            }
        }
    }

    {
        for (const { video, detail } of pending) {
            // No detail page and no cached copy: skip the entry. Emitting a player-less stub
            // would just clutter the feed, and the reader will pick the video up on a later
            // refresh once the render host is back.
            if (!detail) {
                continue;
            }

            const posterUrl = detail.poster ? toReadableImage(detail.poster) : '';
            // A page lists every part of the video; fall back to the current page if not.
            const parts = detail.parts.length > 0 ? detail.parts : [{ id: video.id }];

            // The shared clip name, without the "视频 1/2" suffix or the per-part "- N" marker.
            // Strip the type suffix first, otherwise the trailing part marker is not at the end.
            const baseTitle =
                detail.title
                    .replace(/\s*-\s*视频\s*\d+\s*\/\s*\d+\s*$/, '')
                    .replace(/\s*-\s*Cosplay视频\s*$/, '')
                    .replace(/\s*-\s*\d+\s*$/, '')
                    .trim() || video.id;

            // One item per part. Feed readers keep only the first media element in a
            // description, so stacking every part's player into a single item silently lost
            // all but part 1. Separate items give every part its own player and its own page.
            for (const [index, part] of parts.entries()) {
                // Point straight at the site's own HLS stream. Inoreader plays an m3u8 player
                // in an article, which was checked against a controlled comparison - so the
                // earlier mp4 remux detour (and its dependency on a home server) is gone.
                const stream = buildM3u8Url(part.id);
                const pageLink = `${baseUrl}/video/${part.id}`;
                const duration = formatDuration(part.durationSeconds);
                const partLabel = parts.length > 1 ? `第 ${index + 1} 集` : '';
                const title = [baseTitle, partLabel].filter(Boolean).join(' ');
                const heading = parts.length > 1 ? `<p><strong>${partLabel}${duration ? ` (${duration})` : ''}</strong></p>` : '';
                // Explicit width/height make a reader lay the player out rather than collapse
                // it; the inline style then caps the box so it does not overflow a phone.
                const player = `<video width="1280" height="720" controls="controls" poster="${posterUrl}" src="${stream}" style="max-width:100%;height:auto;display:block"></video>`;
                const links =
                    `<p><a href="${stream}">视频直链（HLS）</a>` +
                    ` · <a href="${pageLink}">查看原页面</a>` +
                    `${parts.length > 1 ? ` · 共 ${parts.length} 集` : ''}</p>`;

                items.push({
                    title,
                    link: pageLink,
                    description: `${heading}${player}${links}`,
                    image: posterUrl || undefined,
                    enclosure_url: stream,
                    enclosure_type: 'application/vnd.apple.mpegurl',
                    media: {
                        content: { url: stream, type: 'application/vnd.apple.mpegurl', medium: 'video' },
                        thumbnail: posterUrl ? { url: posterUrl } : undefined,
                    },
                });
            }
        }
    }

    return {
        title: 'Cosers爱 - 视频',
        link: `${baseUrl}/albums/with-video`,
        description: 'Cosers爱 - 含视频的图集',
        language: 'zh-CN',
        item: items,
        allowEmpty: true,
    };
}
