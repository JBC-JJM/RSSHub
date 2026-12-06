import type { DataItem } from '@/types';

import { baseUrl, THUMBNAIL_SIZE } from './const';
import type { DanbooruPost } from './types';

const ANIMATED_EXTENSIONS = new Set(['gif']);

const MEDIA_TYPE: Record<string, string> = {
    mp4: 'video/mp4',
    webm: 'video/webm',
};

const extensionOf = (post: DanbooruPost): string => (post.file_ext ?? '').toLowerCase();

/**
 * The smallest thumbnail the site publishes: `180x180`, a few kilobytes.
 *
 * It is used for covers and for stills. A cover never needs to be large - it is a list preview -
 * and the reader downloads every one of them on each refresh.
 */
const thumbnailOf = (post: DanbooruPost): string | undefined => {
    const md5 = post.file_url?.match(/\/([0-9a-f]{32})\./)?.[1];
    if (md5) {
        return `https://cdn.donmai.us/${THUMBNAIL_SIZE}/${md5.slice(0, 2)}/${md5.slice(2, 4)}/${md5}.jpg`;
    }
    // The site withholds file_url on some posts, and then only its own preview URL is left.
    return post.preview_file_url || undefined;
};

/**
 * The body. Animations keep their original bytes because nothing else on the CDN is animated -
 * every narrower size is a single-frame JPEG, which is why a GIF must not be pointed at one.
 *
 * Videos are linked instead of embedded: the CDN answers a browser-identified request for an
 * `original/*.mp4` with a Cloudflare challenge, so an embedded player fails to load in a reader
 * even though the same URL plays once opened directly.
 *
 * Stills use the smallest thumbnail, and any post whose file is withheld is only linked.
 */
const renderMedia = (post: DanbooruPost, link: string): string => {
    const extension = extensionOf(post);

    if (!post.file_url) {
        return `<p><a href="${link}">原帖</a>（该文件未公开提供，请到原页面查看）</p>`;
    }

    if (ANIMATED_EXTENSIONS.has(extension)) {
        return `<p><img src="${post.file_url}" alt="" style="max-width:100%;height:auto"></p>`;
    }

    const mediaType = MEDIA_TYPE[extension];
    if (mediaType) {
        const preview = thumbnailOf(post);
        const cover = preview ? `<p><img src="${preview}" alt="" style="max-width:100%;height:auto"></p>` : '';
        return `${cover}<p><a href="${post.file_url}">视频（${(post.file_size / 1024 / 1024).toFixed(1)} MB）</a></p>`;
    }

    const preview = thumbnailOf(post);
    return preview ? `<p><img src="${preview}" alt="" style="max-width:100%;height:auto"></p>` : '';
};

/** Tag lists are space separated; the first few are enough for a caption. */
const tagList = (value: string | undefined, count: number): string[] => (value ?? '').split(' ').filter(Boolean).slice(0, count);

/**
 * One feed item.
 *
 * The cover is always the smallest thumbnail. A playable file is still declared as the enclosure
 * so a reader that understands video can offer it, but only when the CDN will serve it.
 */
const toDataItem = (post: DanbooruPost): DataItem => {
    const link = `${baseUrl}/posts/${post.id}`;
    const extension = extensionOf(post);

    const artists = tagList(post.tag_string_artist, 3);
    const characters = tagList(post.tag_string_character, 3);
    const copyrights = tagList(post.tag_string_copyright, 3);

    // The title names the work, never the numeric id: the id is already the guid and the link.
    const title = [...characters, ...copyrights, ...artists].join(' / ') || `post ${post.id}`;

    const details = [
        artists.length ? `Artist: ${artists.join(', ')}` : '',
        characters.length ? `Character: ${characters.join(', ')}` : '',
        copyrights.length ? `Copyright: ${copyrights.join(', ')}` : '',
        `Rating: ${post.rating}`,
    ].filter(Boolean);

    const cover = thumbnailOf(post);
    // A video is not embedded, so it is not advertised as an enclosure either: a reader would
    // try to fetch the challenge-protected URL and show a broken item.
    const enclosure = ANIMATED_EXTENSIONS.has(extension) && post.file_url ? post.file_url : cover;
    const enclosureType = ANIMATED_EXTENSIONS.has(extension) && post.file_url ? 'image/gif' : cover ? 'image/jpeg' : undefined;

    return {
        title,
        // A post id is stable and unique, so a post that appears in two source lists collapses
        // into one entry in the reader instead of being delivered twice.
        guid: `danbooru:post:${post.id}`,
        link,
        description: `${renderMedia(post, link)}<p>${details.join('<br>')}</p><p><a href="${link}">查看原帖</a></p>`,
        image: cover,
        pubDate: post.created_at ? new Date(post.created_at) : undefined,
        author: artists[0] || undefined,
        category: ['danbooru', extension, post.rating],
        enclosure_url: enclosure,
        enclosure_type: enclosureType,
    };
};

export { toDataItem };
