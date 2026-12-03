import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';

import { baseUrl, parseDetail, parseListing, renderViaService, toDataItem } from './utils';

const MAX_ITEMS = 20;

export const route: Route = {
    path: '/',
    categories: ['multimedia'],
    example: '/twitthub',
    name: '最新视频',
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
            source: ['twitthub.com/'],
            target: '/',
        },
    ],
    handler,
    description: `抓取 twitthub.com 首页的最新视频，每次刷新取前 20 条。

站点挂在 Vercel Security Checkpoint 之后，页面通过自建渲染服务取回。视频正文内嵌 \`<video>\` 播放器，地址由渲染服务中转（源站只按浏览器会话下发签名地址，阅读器无法直接播放）。

正文同时给出封面、作者、时长与「查看原页面」链接。`,
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? MAX_ITEMS) || MAX_ITEMS;
    const limit = Math.min(requested, MAX_ITEMS);

    const listingHtml = await renderViaService(`${baseUrl}/`);
    const videos = parseListing(listingHtml).slice(0, limit);

    // The listing carries title-less cards, so a detail render fills in the name and date.
    // Renders are the expensive part; keep the pool small.
    const CONCURRENCY = 3;
    const items: DataItem[] = [];
    for (let i = 0; i < videos.length; i += CONCURRENCY) {
        const batch = videos.slice(i, i + CONCURRENCY);
        const enriched = await Promise.all(
            batch.map(async (video) => {
                try {
                    const html = await renderViaService(video.link);
                    const detail = parseDetail(html);
                    return {
                        ...video,
                        // The detail page's name is often a generic "@handle 的 Twitter 热门视频",
                        // so the card's own tweet text wins when present.
                        title: video.title || detail.title || '',
                        publishedAt: detail.publishedAt,
                        durationText: detail.durationText ?? video.durationText,
                    };
                } catch {
                    // Keep the card as-is when its detail page will not render.
                    return video;
                }
            })
        );
        items.push(...enriched.map((video) => toDataItem(video)));
    }

    return {
        title: 'TwittHub - 最新视频',
        link: baseUrl,
        description: 'TwittHub - Latest Twitter & X Videos',
        language: 'zh-CN',
        item: items,
        allowEmpty: true,
    };
}
