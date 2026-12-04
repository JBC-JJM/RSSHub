import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';

import { baseUrl, getTwitterVideoUrl, parseListing, renderViaService, toDataItem } from './utils';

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

    // Prefer Twitter's own mp4. It needs no cookie and no signature, and its CDN is much faster
    // than relaying through the render host; only a tweet Twitter has dropped falls back to the
    // relay. The lookup is cached per tweet, so this is one request the first time and free
    // afterwards.
    const PLAYBACK_CONCURRENCY = 4;
    const resolved: { video: (typeof videos)[number]; twitterVideoUrl?: string }[] = [];
    for (let i = 0; i < videos.length; i += PLAYBACK_CONCURRENCY) {
        const batch = videos.slice(i, i + PLAYBACK_CONCURRENCY);
        const out = await Promise.all(
            batch.map(async (video) => {
                let twitterVideoUrl: string | undefined;
                try {
                    twitterVideoUrl = await getTwitterVideoUrl(video.tweetId);
                } catch {
                    // Fall back to the relay.
                }
                return { video, twitterVideoUrl };
            })
        );
        resolved.push(...out);
    }

    const items: DataItem[] = resolved.map(({ video, twitterVideoUrl }) => toDataItem(video, twitterVideoUrl));

    return {
        title: 'TwittHub - 最新视频',
        link: baseUrl,
        description: 'TwittHub - Latest Twitter & X Videos',
        language: 'zh-CN',
        item: items,
        allowEmpty: true,
    };
}
