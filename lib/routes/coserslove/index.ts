import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';
import { baseUrl, collectAlbumPhotos, fetchAlbumPage, PAGE_SIZE, parseAlbumList, toDataItem, toImageTag, toReadableImage } from './utils';

const MAX_ITEMS = 50;
// The site publishes 24 albums per page and stops after the second, so a full refresh is at
// most 48 albums. Rendering every album's photo pages takes ~27s cold (measured), which fits
// the serverless budget; the per-album cache makes later refreshes cheap.
const MAX_DETAIL_ITEMS = 48;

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
    radar: [
        {
            source: ['coserslove.com/'],
            target: '/album',
        },
    ],
    handler,
    description: `抓取 coserslove.com 的图集，每套图集直接带上其全部可公开访问的图片（每页 24 套，自动翻页）。

列表通过 Astro 的兜底渲染从 \`/sw.js\` 取回；每套图集的详情页受 Cloudflare 保护，经自建渲染服务抓取。首次刷新约 30 秒，之后按图集命中缓存。

**关于图片数量**：站点把一套图集分页为 \`/album/<id>/2\`、\`/3\`…，每页展示 7 张，其余图片需要点击「继续阅读」并通过 Cloudflare Turnstile 验证后才会由 \`/api/reading/continue\` 返回。该接口被 \`robots.txt\` 明确禁止抓取，因此本路由只抓取公开可见的部分：每页 7 张、最多 10 页，即单套图集最多 70 张。完整图片请到原页面查看。`,
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? MAX_ITEMS) || MAX_ITEMS;
    const limit = Math.min(requested, MAX_DETAIL_ITEMS);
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

    // Every album carries its own photos, so the feed is useful on its own: readers only ever
    // fetch the URL they were given and will not follow a second "detail" pass.

    // How many albums are prepared at once. This is not the throughput limit: the real cap is
    // MAX_INFLIGHT_RENDERS inside the walker, so a larger number here just keeps the queue fed.
    const CONCURRENCY = 8;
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
            // Capped to the column so a gallery does not blow out a phone viewport.
            const gallery = photos.map((photo) => toImageTag(photo)).join('');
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
        title: 'Cosers爱 - 图集',
        link: baseUrl,
        description: 'Cosers爱 - 精选 Cosplay 图库',
        language: 'zh-CN',
        item: items,
        allowEmpty: true,
    };
}
