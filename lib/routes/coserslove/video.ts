import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';
import { baseUrl, fetchPage, parseVideoDetail, parseVideoList } from './utils';

const MAX_ITEMS = 50;

export const route: Route = {
    path: '/video',
    categories: ['picture'],
    example: '/coserslove/video',
    name: '视频',
    maintainers: ['tylinux'],
    features: {
        requireConfig: false,
        requirePuppeteer: true,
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

每条进入视频详情页，取出 HLS 播放列表（\`master.m3u8\`）与封面，并以 \`<video>\` 内嵌到正文；
HLS 在多数阅读器里不能直接播放，因此同时给出 m3u8 直链和详情页链接。`,
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? MAX_ITEMS) || MAX_ITEMS;
    const limit = Math.min(requested, MAX_ITEMS);

    const listHtml = await fetchPage(`${baseUrl}/albums/with-video`);
    const videos = parseVideoList(listHtml).slice(0, limit);

    // Each detail page is a separate browser load; keep concurrency modest so Cloudflare
    // does not treat the burst as abuse.
    const items: DataItem[] = [];
    for (const video of videos) {
        const html = await fetchPage(video.link);
        const detail = parseVideoDetail(html);
        const m3u8 = detail.m3u8;

        // `<video>` with an HLS source plays in Safari and the feed reader's built-in
        // player where supported; `poster` carries the cover for readers that cannot play it.
        const videoTag = m3u8
            ? `<video controls poster="${detail.poster ?? ''}" style="max-width:100%" src="${m3u8}"></video>`
            : '';
        const fallback = m3u8
            ? `<p><a href="${m3u8}">视频直链 (HLS)</a> · <a href="${video.link}">查看原页面</a></p>`
            : `<p><a href="${video.link}">查看原页面</a></p>`;
        const poster = detail.poster ? `<p><img src="${detail.poster}"></p>` : '';

        items.push({
            title: detail.title || video.id,
            link: video.link,
            description: `${videoTag}${poster}${fallback}`,
            image: detail.poster,
            // HLS playlists are not a downloadable video file, so no enclosure is emitted;
            // `media:content` still exposes the cover for gallery-style readers.
            media: detail.poster
                ? {
                      content: { url: detail.poster, type: 'image/avif', medium: 'image' },
                      thumbnail: { url: detail.poster },
                  }
                : undefined,
        });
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
