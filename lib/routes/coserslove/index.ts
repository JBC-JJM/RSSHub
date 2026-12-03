import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';
import { baseUrl, collectAlbumPhotos, fetchAlbumPage, PAGE_SIZE, parseAlbumList, toDataItem, toReadableImage } from './utils';

const MAX_ITEMS = 50;
// Detail mode renders every photo page of every album. A serverless invocation cannot do
// that for 50 albums (each needs up to 10 renders), so the album count is capped; the
// per-album cache then makes later refreshes cheap.
const MAX_DETAIL_ITEMS = 12;

export const route: Route = {
    path: '/album',
    categories: ['picture'],
    example: '/coserslove/album',
    name: '图集',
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
    parameters: {
        detail: '设为 1 时进入每个图集抓取图片（较慢，受渲染时间限制最多 12 套，结果缓存一天）；默认只输出封面',
    },
    radar: [
        {
            source: ['coserslove.com/'],
            target: '/album',
        },
    ],
    handler,
    description: `抓取 coserslove.com 的图集列表，每次刷新取前 50 条（每页 24 套，自动翻页）。

列表本身通过 Astro 的兜底渲染从 \`/sw.js\` 取回；加 \`?detail=1\` 时再逐套进入详情页抓取图片（受 Cloudflare 保护，经自建渲染服务），结果按图集缓存一天。

**关于图片数量**：站点把一套图集分页为 \`/album/<id>/2\`、\`/3\`…，每页展示 7 张，其余图片需要点击「继续阅读」并通过 Cloudflare Turnstile 验证后才会由 \`/api/reading/continue\` 返回。该接口被 \`robots.txt\` 明确禁止抓取，因此本路由只抓取公开可见的部分：每页 7 张、最多 10 页，即单套图集最多 70 张。完整图片请到原页面查看。`,
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? MAX_ITEMS) || MAX_ITEMS;
    const withDetail = ctx.req.query('detail') === '1';
    // Detail mode is bounded by render time, not by the feed length.
    const limit = Math.min(requested, withDetail ? MAX_DETAIL_ITEMS : MAX_ITEMS);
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

    const selected = albums.slice(0, limit);

    if (!withDetail) {
        return {
            title: 'Cosers爱 - 图集',
            link: baseUrl,
            description: 'Cosers爱 - 精选 Cosplay 图库',
            language: 'zh-CN',
            item: selected.map((album) => toDataItem(album)),
            allowEmpty: true,
        };
    }

    // detail mode: the render service handles 8 concurrent renders fine (measured 12 renders
    // in 3.2s), and each album's own pages are fetched in parallel inside the walker.
    const CONCURRENCY = 6;
    const items: DataItem[] = [];
    for (let i = 0; i < selected.length; i += CONCURRENCY) {
        const batch = selected.slice(i, i + CONCURRENCY);
        const resolved = await Promise.all(
            batch.map(async (album) => {
                let photos: string[] = [];
                try {
                    photos = await collectAlbumPhotos(album);
                } catch {
                    // Fall back to the cover only.
                }
                return { album, photos };
            })
        );

        for (const { album, photos } of resolved) {
            if (photos.length === 0) {
                items.push(toDataItem(album));
                continue;
            }
            const cover = toReadableImage(album.cover);
            const gallery = photos.map((photo) => `<img src="${toReadableImage(photo)}">`).join('');
            items.push({
                title: album.coser ? `${album.title} (@${album.coser})` : album.title,
                link: album.link,
                description: `${gallery}<p>共 ${photos.length} 张 · <a href="${album.link}">查看原页面</a></p>`,
                image: cover || undefined,
                media: cover
                    ? {
                          content: { url: cover, type: 'image/jpeg', medium: 'image' },
                          thumbnail: { url: cover },
                      }
                    : undefined,
            });
        }
    }

    return {
        title: 'Cosers爱 - 图集（含图片）',
        link: baseUrl,
        description: 'Cosers爱 - 精选 Cosplay 图库',
        language: 'zh-CN',
        item: items,
        allowEmpty: true,
    };
}
