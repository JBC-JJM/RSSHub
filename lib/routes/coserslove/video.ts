import { load } from 'cheerio';
import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';

import { baseUrl, parseVideoDetail, parseVideoList, renderViaService, toReadableImage } from './utils';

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
    description: `抓取 coserslove.com 中「含视频的图集」，每次刷新取前 50 条。

页面受 Cloudflare 质询保护，通过自建渲染服务取回 HTML（该服务用真实 Chromium 过挑战）。视频为 HLS 流，正文内嵌 \`<video>\` 播放器并附 m3u8 直链。`,
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? MAX_ITEMS) || MAX_ITEMS;
    const limit = Math.min(requested, MAX_ITEMS);

    const listHtml = await renderViaService(`${baseUrl}/albums/with-video`);
    const videos = parseVideoList(listHtml).slice(0, limit);

    // Each detail page is a separate ~5s render. Serial execution would exceed the serverless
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
            const m3u8 = detail.m3u8;
            const posterUrl = detail.poster ? toReadableImage(detail.poster) : '';

            // HLS plays inline in Safari and readers that ship an HLS player; elsewhere the
            // poster plus the direct link still identify the clip.
            const videoTag = m3u8 ? `<video controls poster="${posterUrl}" style="max-width:100%" src="${m3u8}"></video>` : '';
            const poster = posterUrl ? `<p><img src="${posterUrl}"></p>` : '';
            const links = m3u8
                ? `<p><a href="${m3u8}">视频直链 (HLS)</a> · <a href="${video.link}">查看原页面</a></p>`
                : `<p><a href="${video.link}">查看原页面</a></p>`;

            items.push({
                title: detail.title || video.id,
                link: video.link,
                description: `${videoTag}${poster}${links}`,
                image: posterUrl || undefined,
                media: posterUrl
                    ? {
                          content: { url: posterUrl, type: 'image/jpeg', medium: 'image' },
                          thumbnail: { url: posterUrl },
                      }
                    : undefined,
            });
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
