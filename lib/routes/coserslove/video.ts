import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';

import { baseUrl, buildM3u8Url, buildMp4Url, parseVideoDetail, parseVideoList, renderViaService, toReadableImage } from './utils';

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
    description: `抓取 coserslove.com 中「含视频的图集」，每个视频带上它的**全部分集**（P1、P2…），每次刷新取前 50 条。

页面受 Cloudflare 质询保护，通过自建渲染服务取回 HTML（该服务用真实 Chromium 过挑战）。站点只提供 HLS（m3u8）流，而多数阅读器不会加载 HLS 播放器，因此正文里给出的是**由渲染服务按需转封装出的 mp4**（复制编码、非重编码，约 1-2 秒，结果缓存），阅读器可以直接内嵌播放。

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

    const listHtml = await renderViaService(`${baseUrl}/albums/with-video`);
    const videos = parseVideoList(listHtml).slice(0, limit);

    // Each detail page is a separate render. Serial execution would exceed the serverless
    // timeout, so run a small pool; the service tolerates a few concurrent tabs.
    const items: DataItem[] = [];
    const CONCURRENCY = 4;
    for (let i = 0; i < videos.length; i += CONCURRENCY) {
        const batch = videos.slice(i, i + CONCURRENCY);
        const parsed = await Promise.all(
            batch.map(async (video) => {
                try {
                    const html = await renderViaService(video.link);
                    return { video, detail: parseVideoDetail(html) };
                } catch {
                    return { video, detail: undefined };
                }
            })
        );

        for (const { video, detail } of parsed) {
            if (!detail) {
                items.push({
                    title: video.id,
                    link: video.link,
                    description: `<p><a href="${video.link}">查看原页面</a></p>`,
                });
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
            // all but part 1 - and the leftover link pointed at master.m3u8, which a browser
            // cannot open. Separate items give every part its own player and its own page.
            for (const [index, part] of parts.entries()) {
                // Readers play mp4 but not an HLS manifest, so the player points at the
                // remuxed mp4. The original HLS stream is linked underneath as well: it is the
                // untouched source (no transcode, no re-encode) for anyone who wants it.
                const mp4 = buildMp4Url(part.id);
                const originalStream = buildM3u8Url(part.id);
                const pageLink = `${baseUrl}/video/${part.id}`;
                const duration = formatDuration(part.durationSeconds);
                const partLabel = parts.length > 1 ? `第 ${index + 1} 集` : '';
                const title = [baseTitle, partLabel].filter(Boolean).join(' ');
                const heading = parts.length > 1 ? `<p><strong>${partLabel}${duration ? ` (${duration})` : ''}</strong></p>` : '';
                // Mirror the attribute shape a known-good feed uses for video that readers do
                // render: explicit width/height and `controls`. A reader decides how to lay
                // the clip out from these, and an unsized element is the kind it leaves
                // collapsed - but the literal 1280 would overflow a phone, so the inline style
                // caps the box to the available width while keeping the aspect ratio.
                const player = `<video width="1280" height="720" controls="controls" poster="${posterUrl}" src="${mp4}" style="max-width:100%;height:auto;display:block"></video>`;
                const links =
                    `<p><a href="${originalStream}">原视频（HLS/m3u8）</a>` +
                    ` · <a href="${pageLink}">查看原页面</a>` +
                    `${parts.length > 1 ? ` · 共 ${parts.length} 集` : ''}</p>`;

                items.push({
                    title,
                    link: pageLink,
                    description: `${heading}${player}${links}`,
                    image: posterUrl || undefined,
                    // A working reference feed (RSSHub's own twitter route) carries no
                    // enclosure and no media:* at all: readers pick the clip out of the
                    // description's <video> tag. Declaring the mp4 as the enclosure is the
                    // same signal in the canonical form, and lets players that only read
                    // enclosures find it too.
                    enclosure_url: mp4,
                    enclosure_type: 'video/mp4',
                    media: {
                        content: { url: mp4, type: 'video/mp4', medium: 'video' },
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
