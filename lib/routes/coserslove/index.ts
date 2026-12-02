import type { Context } from 'hono';

import type { Data, Route } from '@/types';
import { baseUrl, fetchAlbumPage, PAGE_SIZE, parseAlbumList, toDataItem } from './utils';

const MAX_ITEMS = 50;

export const route: Route = {
    path: '/album',
    categories: ['picture'],
    example: '/coserslove/album',
    name: '图集',
    maintainers: ['tylinux'],
    features: {
        requireConfig: false,
        requirePuppeteer: false,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
        nsfw: true,
    },
    radar: [
        {
            source: ['coserslove.com/'],
            target: '/album',
        },
    ],
    handler,
    description: `抓取 coserslove.com 的图集列表，每次刷新取前 50 条（每页 24 套，自动翻页）。

站点在 Cloudflare 质询之后，仅静态资源路径放行；本路由借助 Astro 的兜底渲染从 \`/sw.js\` 取回首页数据，因此**只覆盖图集列表**——视频页与详情页受质询保护，纯 HTTP 无法访问。`,
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? MAX_ITEMS) || MAX_ITEMS;
    const limit = Math.min(requested, MAX_ITEMS);
    const pageCount = Math.ceil(limit / PAGE_SIZE);

    const albums = [];
    const seen = new Set<string>();

    for (let page = 1; page <= pageCount; page++) {
        const html = await fetchAlbumPage(page);
        const list = parseAlbumList(html);
        // The site stops paging after page 2; a repeated page means we are done.
        let added = 0;
        for (const album of list) {
            if (!seen.has(album.id)) {
                seen.add(album.id);
                albums.push(album);
                added++;
            }
        }
        if (added === 0 || albums.length >= limit) {
            break;
        }
    }

    return {
        title: 'Cosers爱 - 图集',
        link: baseUrl,
        description: 'Cosers爱 - 精选 Cosplay 图库',
        language: 'zh-CN',
        item: albums.slice(0, limit).map((album) => toDataItem(album)),
        allowEmpty: true,
    };
}
