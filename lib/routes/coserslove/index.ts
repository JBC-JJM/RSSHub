import type { Context } from 'hono';

import type { Data, Route } from '@/types';
import { baseUrl, fetchPage, parseAlbumList, toDataItem } from './utils';

// The listing is paginated server-side at 24 albums per page.
const PAGE_ALBUM_COUNT = 24;
const MAX_ITEMS = 50;

export const route: Route = {
    path: '/album',
    categories: ['picture'],
    example: '/coserslove/album',
    name: '图集',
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
            source: ['coserslove.com/'],
            target: '/album',
        },
    ],
    handler,
    description: `抓取 coserslove.com 的图集列表，每次刷新取前 50 条（每页 24 套，自动翻页凑满）。

站点在 Cloudflare 之后，除首页外的路径对普通 HTTP 客户端返回 403 质询，因此必须走浏览器渲染。`,
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? MAX_ITEMS) || MAX_ITEMS;
    const limit = Math.min(requested, MAX_ITEMS);
    const pageCount = Math.ceil(limit / PAGE_ALBUM_COUNT);

    const albums = [];
    const seen = new Set<string>();

    for (let page = 1; page <= pageCount; page++) {
        const url = page === 1 ? `${baseUrl}/` : `${baseUrl}/?page=${page}`;
        const html = await fetchPage(url);
        const list = parseAlbumList(html);
        for (const album of list) {
            if (!seen.has(album.id)) {
                seen.add(album.id);
                albums.push(album);
            }
        }
        if (list.length === 0 || albums.length >= limit) {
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
