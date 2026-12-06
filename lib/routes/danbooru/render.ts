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
 * Videos keep the same shape as the other routes in this instance (a `<video>` with a `poster`),
 * but the CDN answers any request carrying a browser user agent for `original/*.mp4` with a
 * Cloudflare challenge - regardless of referer - so the player may fail to start. The poster
 * keeps a failure from showing as a broken image, and the link beside it always works: opening
 * it hands the URL to the browser, which is what makes playback succeed there.
 *
 * Stills use the smallest thumbnail, and any post whose file is withheld is only linked.
 */
const renderMedia = (post: DanbooruPost, link: string): string => {
    const extension = extensionOf(post);

    if (!post.file_url) {
        return `<p><a href="${link}">原帖</a>（该文件未公开提供，请到原页面查看）</p>`;
    }

    const preview = thumbnailOf(post);

    if (ANIMATED_EXTENSIONS.has(extension)) {
        return `<p><img src="${post.file_url}" alt="" style="max-width:100%;height:auto"></p>`;
    }

    const mediaType = MEDIA_TYPE[extension];
    if (mediaType) {
        const poster = preview ? ` poster="${preview}"` : '';
        const size = (post.file_size / 1024 / 1024).toFixed(1);
        return (
            `<p><video width="${post.image_width || 1280}" height="${post.image_height || 720}" controls="controls" ` +
            `preload="none"${poster} src="${post.file_url}" style="max-width:100%;height:auto;display:block"></video></p>` +
            `<p><a href="${post.file_url}">视频直链</a>（${size} MB）</p>`
        );
    }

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
    // Playable media is declared as the enclosure so a reader can start it from the list,
    // matching the other video routes here; the poster makes a failed start look like a still.
    const playableGif = ANIMATED_EXTENSIONS.has(extension) && Boolean(post.file_url);
    const playableVideo = MEDIA_TYPE[extension] && Boolean(post.file_url);

    let enclosure: string | undefined = cover;
    let enclosureType: string | undefined = cover ? 'image/jpeg' : undefined;
    if (playableGif) {
        enclosure = post.file_url;
        enclosureType = 'image/gif';
    } else if (playableVideo) {
        enclosure = post.file_url;
        enclosureType = MEDIA_TYPE[extension];
    }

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
