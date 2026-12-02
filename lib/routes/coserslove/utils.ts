import { load } from 'cheerio';

import type { DataItem } from '@/types';
import { getPlaywrightPage } from '@/utils/playwright';

export const baseUrl = 'https://coserslove.com';

// The site is Astro SSR behind Cloudflare, and every path except the landing page answers a
// plain HTTP client with a 403 challenge, so all reads go through a real browser.
export const PAGE_SIZE = 15;

export type AlbumSummary = {
    id: string;
    title: string;
    cover: string;
    coser: string;
    photoCount?: number;
    videoCount?: number;
    link: string;
};

/** Fetch a page's HTML with a real browser. Cloudflare's challenge solves itself in ~5s. */
export const fetchPage = async (url: string): Promise<string> => {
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
        // Wait for one of the content anchors rather than a fixed delay.
        await page
            .waitForFunction(() => !document.title.includes('Just a moment'), { timeout: 30000 })
            .catch(() => {});
        return await page.content();
    } finally {
        await destroy();
    }
};

/** Collect album links from a listing page. */
export const parseAlbumList = (html: string): AlbumSummary[] => {
    const $ = load(html);
    const seen = new Set<string>();
    const albums: AlbumSummary[] = [];

    $('a[href*="/album/"]').each((_, element) => {
        const href = $(element).attr('href') ?? '';
        const id = href.match(/\/album\/([0-9a-f-]{36})/)?.[1];
        if (!id || seen.has(id)) {
            return;
        }

        const img = $(element).find('img').first();
        // The card text is "标题 @Coser 148"; the img alt holds a clean title.
        const cardText = $(element).text().replaceAll(/\s+/g, ' ').trim();
        const alt = img.attr('alt')?.trim();
        const coser = cardText.match(/@([^\s\d]\S*?)(?=\s|$)/)?.[1] ?? '';
        const title = alt || cardText.replace(/^视频\s*/, '').replace(/@.*$/, '').trim();
        if (!title) {
            return;
        }

        seen.add(id);
        albums.push({
            id,
            title,
            cover: img.attr('src') ?? '',
            coser,
            link: `${baseUrl}/album/${id}`,
        });
    });

    return albums;
};

/** Collect `/video/<uuid>` links from the with-video listing. */
export const parseVideoList = (html: string): { id: string; link: string }[] => {
    const ids = [...new Set([...html.matchAll(/\/video\/([0-9a-f-]{36})/g)].map((m) => m[1]))];
    return ids.map((id) => ({ id, link: `${baseUrl}/video/${id}` }));
};

export type VideoDetail = {
    title: string;
    m3u8?: string;
    poster?: string;
    videoCount?: number;
    index?: number;
};

/** The player config (m3u8 + poster) ships inside an `astro-island` props attribute. */
export const parseVideoDetail = (html: string): VideoDetail => {
    const title = load(html)('title').text().replace(/\s*-\s*Cosers爱\s*$/, '').trim();
    const m3u8 = html.match(/https:\/\/img\.coserslove\.com\/videos\/[^\s"'<>&\\]+\.m3u8/)?.[0];
    const poster = html.match(/poster="([^"]+)"/)?.[1];
    // "视频 1/2" in the title tells how many clips this album has.
    const fraction = title.match(/视频\s*(\d+)\s*\/\s*(\d+)/);
    return {
        title,
        m3u8,
        poster,
        index: fraction ? Number(fraction[1]) : undefined,
        videoCount: fraction ? Number(fraction[2]) : undefined,
    };
};

/** Photo count for an album, taken from the download button label ("… • 148张图片"). */
export const parsePhotoCount = (html: string): number | undefined => {
    const m = html.match(/(\d+)\s*张图片/);
    return m ? Number(m[1]) : undefined;
};

export const toDataItem = (album: AlbumSummary, pubDate?: Date): DataItem => ({
    title: album.coser ? `${album.title} (@${album.coser})` : album.title,
    link: album.link,
    description: album.cover ? `<img src="${album.cover}">` : album.title,
    image: album.cover || undefined,
    enclosure_url: album.cover || undefined,
    enclosure_type: album.cover ? 'image/avif' : undefined,
    media: album.cover
        ? {
              content: { url: album.cover, type: 'image/avif', medium: 'image' },
              thumbnail: { url: album.cover },
          }
        : undefined,
    pubDate,
});
