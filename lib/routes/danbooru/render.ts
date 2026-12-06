import type { DataItem } from '@/types';

import { baseUrl, THUMBNAIL_SIZE } from './const';
import type { DanbooruPost } from './types';

const ANIMATED_EXTENSIONS = new Set(['gif']);

const MEDIA_TYPE: Record<string, string> = {
    mp4: 'video/mp4',
    webm: 'video/webm',
};

/** Short badge naming the kind of media, so a reader can tell entries apart at a glance. */
const KIND: Record<string, string> = {
    gif: 'GIF',
    mp4: 'VIDEO',
    webm: 'VIDEO',
};

const extensionOf = (post: DanbooruPost): string => (post.file_ext ?? '').toLowerCase();

const kindOf = (post: DanbooruPost): string => KIND[extensionOf(post)] ?? 'IMAGE';

/**
 * The thumbnail, used for covers and for every entry body.
 *
 * The original file is never embedded: the CDN answers a request that carries a browser user
 * agent for `original/*.gif` and `original/*.mp4` with a Cloudflare challenge, so a reader shows
 * a broken image, while the same URL downloads fine without one. `THUMBNAIL_SIZE` is the middle
 * of the two published sizes - sharp enough to read, small enough to load on every refresh.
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
 * The body: the thumbnail, then a link to the original file when there is one.
 *
 * A thumbnail is a still, so an animation loses its movement - that is the accepted trade for a
 * feed that loads instantly and never shows a broken frame. The link is what plays it.
 */
const renderMedia = (post: DanbooruPost, link: string): string => {
    const preview = thumbnailOf(post);

    if (!post.file_url) {
        return `<p><a href="${link}">原帖</a>（该文件未公开提供，请到原页面查看）</p>`;
    }

    const extension = extensionOf(post);
    const kind = kindOf(post);
    const image = preview ? `<p><img src="${preview}" alt="" style="max-width:100%;height:auto"></p>` : '';

    if (ANIMATED_EXTENSIONS.has(extension)) {
        return `${image}<p><a href="${post.file_url}">${kind} 动图原文件</a>（${(post.file_size / 1024 / 1024).toFixed(1)} MB）</p>`;
    }

    if (Object.hasOwn(MEDIA_TYPE, extension)) {
        return `${image}<p><a href="${post.file_url}">${kind} 原视频</a>（${(post.file_size / 1024 / 1024).toFixed(1)} MB）</p>`;
    }
    return `${image}<p><a href="${post.file_url}">原图</a>（${(post.file_size / 1024 / 1024).toFixed(1)} MB）</p>`;
};

/** Tag lists are space separated; the first few are enough for a caption. */
const tagList = (value: string | undefined, count: number): string[] => (value ?? '').split(' ').filter(Boolean).slice(0, count);

/**
 * One feed item.
 *
 * The title stays short - a kind badge and the artist, falling back to the character and then
 * the copyright - because the tag lists belong in the body, not in a list preview.
 */
const toDataItem = (post: DanbooruPost): DataItem => {
    const link = `${baseUrl}/posts/${post.id}`;
    const extension = extensionOf(post);

    const artists = tagList(post.tag_string_artist, 3);
    const characters = tagList(post.tag_string_character, 3);
    const copyrights = tagList(post.tag_string_copyright, 3);

    const subject = artists[0] || characters[0] || copyrights[0] || `post ${post.id}`;
    const title = `${kindOf(post)} · ${subject}`;

    const details = [
        artists.length ? `Artist: ${artists.join(', ')}` : '',
        characters.length ? `Character: ${characters.join(', ')}` : '',
        copyrights.length ? `Copyright: ${copyrights.join(', ')}` : '',
        `Rating: ${post.rating}`,
    ].filter(Boolean);

    const cover = thumbnailOf(post);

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
        // Only the thumbnail is ever declared: the original is challenge-protected to a reader.
        enclosure_url: cover,
        enclosure_type: cover ? 'image/jpeg' : undefined,
    };
};

export { toDataItem };
