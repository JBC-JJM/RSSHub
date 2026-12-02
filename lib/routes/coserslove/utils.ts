import { load } from 'cheerio';

import type { DataItem } from '@/types';
import ofetch from '@/utils/ofetch';

export const baseUrl = 'https://coserslove.com';

// The site sits behind a Cloudflare challenge that only lets static-asset paths through
// (`/sw.js`, `/favicon.png`, `/ads.js`, `/robots.txt`). Because the site is Astro SSG/SSR,
// any unmatched path renders the home page, so requesting `/sw.js` returns the album
// listing — and `?page=N` still selects the page. Every other route (`/albums/with-video`,
// `/album/<id>`, `/video/<id>`) is challenged and unreachable over plain HTTP.
const BYPASS_PATH = '/sw.js';

export const PAGE_SIZE = 24;

export type AlbumSummary = {
    id: string;
    title: string;
    cover: string;
    coser: string;
    link: string;
};

/**
 * The site serves covers only as AVIF (`md.avif` / `lg.avif` / `xl.avif`; `.jpg` and
 * `.webp` 404). Most feed readers cannot decode AVIF and render a broken/blank image,
 * so covers are passed through a transcode proxy that returns JPEG.
 */
const IMAGE_PROXY = 'https://images.weserv.nl/';

export const toReadableImage = (url: string): string => (url ? `${IMAGE_PROXY}?url=${encodeURIComponent(url)}&output=jpg&w=800` : '');

/**
 * Fetch the album listing for one page through the Cloudflare-bypassing static path.
 * Page 1 needs no query; later pages append `?page=N`.
 */
export const fetchAlbumPage = async (page: number): Promise<string> => {
    const url = page <= 1 ? `${baseUrl}${BYPASS_PATH}` : `${baseUrl}${BYPASS_PATH}?page=${page}`;
    return await ofetch<string>(url, {
        responseType: 'text',
        headers: {
            accept: 'text/html,application/xhtml+xml',
        },
    });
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

export const toDataItem = (album: AlbumSummary, pubDate?: Date): DataItem => {
    // Points at the JPEG-transcoded cover so readers that cannot decode AVIF still show it.
    const cover = toReadableImage(album.cover);
    return {
        title: album.coser ? `${album.title} (@${album.coser})` : album.title,
        link: album.link,
        description: cover ? `<img src="${cover}">` : album.title,
        image: cover || undefined,
        enclosure_url: cover || undefined,
        enclosure_type: cover ? 'image/jpeg' : undefined,
        media: cover
            ? {
                  content: { url: cover, type: 'image/jpeg', medium: 'image' },
                  thumbnail: { url: cover },
              }
            : undefined,
        pubDate,
    };
};
