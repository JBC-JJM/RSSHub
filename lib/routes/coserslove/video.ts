import { load } from 'cheerio';
import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';
import { getPlaywrightPage } from '@/utils/playwright';

import { baseUrl, parseVideoDetail, parseVideoList, toReadableImage } from './utils';

// Unlike the album feed, video pages cannot be reached over plain HTTP: the Cloudflare
// challenge only whitelists static asset paths, and `/albums/with-video` plus every
// `/video/<id>` page require a real browser. This route therefore only works where a
// Playwright/Patchright browser is installed (self-hosted or Docker), not on Vercel.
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

**需要在装有浏览器的环境运行**（自建或 Docker）；Vercel 无 Chromium 可用。视频为 HLS 流，正文内嵌 \`<video>\` 播放器并附 m3u8 直链。`,
};

const fetchWithBrowser = async (url: string): Promise<string> => {
    const { page, destroy } = await getPlaywrightPage(url, {
        noGoto: true,
        closeTimeout: 0,
        onBeforeLoad: async (_page, context) => {
            await context!.route('**/*', (route) => {
                const type = route.request().resourceType();
                return type === 'document' || type === 'script' || type === 'xhr' || type === 'fetch' ? route.continue() : route.abort();
            });
        },
    });
    try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForFunction(() => !document.title.includes('Just a moment'), { timeout: 30000 }).catch(() => {});
        return await page.content();
    } finally {
        await destroy();
    }
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? MAX_ITEMS) || MAX_ITEMS;
    const limit = Math.min(requested, MAX_ITEMS);

    const listHtml = await fetchWithBrowser(`${baseUrl}/albums/with-video`);
    const videos = parseVideoList(listHtml).slice(0, limit);

    const items: DataItem[] = [];
    for (const video of videos) {
        const html = await fetchWithBrowser(video.link);
        const detail = parseVideoDetail(html);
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

    return {
        title: 'Cosers爱 - 视频',
        link: `${baseUrl}/albums/with-video`,
        description: 'Cosers爱 - 含视频的图集',
        language: 'zh-CN',
        item: items,
        allowEmpty: true,
    };
}
