import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';
import { baseUrl, fetchAlbumPage, PAGE_SIZE, parseAlbumList, parsePhotoCount, parseAlbumPhotos, renderViaService, toDataItem, toReadableImage } from './utils';

const MAX_ITEMS = 50;
// An album's photos are paginated 15 at a time (`/album/<id>/2`, `/3`…). Cap the walk so a
// 148-photo album cannot spin forever.
const MAX_PHOTO_PAGES = 10;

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
        detail: '设为 1 时进入每个图集抓取全部图片（较慢，每套需渲染多页）；默认只输出封面',
    },
    radar: [
        {
            source: ['coserslove.com/'],
            target: '/album',
        },
    ],
    handler,
    description: `抓取 coserslove.com 的图集列表，每次刷新取前 50 条（每页 24 套，自动翻页）。

列表本身通过 Astro 的兜底渲染从 \`/sw.js\` 取回；加 \`?detail=1\` 时再逐套进入详情页，抓取**全部图片**（受 Cloudflare 保护，经自建渲染服务）。`,
};

async function handler(ctx: Context): Promise<Data> {
    const requested = Number(ctx.req.query('limit') ?? MAX_ITEMS) || MAX_ITEMS;
    const limit = Math.min(requested, MAX_ITEMS);
    const withDetail = ctx.req.query('detail') === '1';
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

    // detail mode: walk each album's photo pages. This is the expensive path, so the pool is
    // small and pages stop as soon as one returns no new photos.
    const items: DataItem[] = [];
    const CONCURRENCY = 3;
    for (let i = 0; i < selected.length; i += CONCURRENCY) {
        const batch = selected.slice(i, i + CONCURRENCY);
        const resolved = await Promise.all(
            batch.map(async (album) => {
                const photos: string[] = [];
                const photoSeen = new Set<string>();
                let total: number | undefined;
                try {
                    for (let page = 1; page <= MAX_PHOTO_PAGES; page++) {
                        const url = page === 1 ? album.link : `${album.link}/${page}`;
                        const html = await renderViaService(url);
                        if (page === 1) {
                            total = parsePhotoCount(html);
                        }
                        const found = parseAlbumPhotos(html, album.id);
                        let added = 0;
                        for (const photo of found) {
                            if (!photoSeen.has(photo)) {
                                photoSeen.add(photo);
                                photos.push(photo);
                                added++;
                            }
                        }
                        if (added === 0 || (total !== undefined && photos.length >= total)) {
                            break;
                        }
                    }
                } catch {
                    // Fall back to the cover only.
                }
                return { album, photos };
            })
        );

        for (const { album, photos } of resolved) {
            const cover = toReadableImage(album.cover);
            if (photos.length === 0) {
                items.push(toDataItem(album));
                continue;
            }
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
        title: 'Cosers爱 - 图集（含全部图片）',
        link: baseUrl,
        description: 'Cosers爱 - 精选 Cosplay 图库',
        language: 'zh-CN',
        item: items,
        allowEmpty: true,
    };
}
