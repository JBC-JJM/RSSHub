import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';

import { baseUrl, getTwitterVideoUrls, parseListing, renderViaService, toDataItem } from './utils';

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
    // relay. One cache read covers the whole page, so a warm refresh costs a single command.
    const twitterVideoUrls = await getTwitterVideoUrls(videos.map((video) => video.tweetId));

    const items: DataItem[] = videos.map((video) => toDataItem(video, twitterVideoUrls.get(video.tweetId)));

    return {
        title: 'TwittHub - 最新视频',
        link: baseUrl,
        description: 'TwittHub - Latest Twitter & X Videos',
        language: 'zh-CN',
        item: items,
        allowEmpty: true,
    };
}
