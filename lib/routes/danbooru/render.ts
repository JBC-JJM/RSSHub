import type { DataItem } from '@/types';

import { baseUrl, proxyImage, THUMBNAIL_EXT, THUMBNAIL_SIZE } from './const';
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

/** The `md5` the CDN paths are built from. */
const md5Of = (post: DanbooruPost): string | undefined => post.file_url?.match(/\/([0-9a-f]{32})\./)?.[1];

/**
 * A still of the post.
 *
 * Built from the md5 rather than read off `large_file_url`, because the site reports a sample
 * even for animations and that sample is a single frame. The `720x720` variant is WebP, the
 * smaller ones are JPEG, hence the separate extension.
 */
const thumbnailOf = (post: DanbooruPost): string | undefined => {
    const md5 = md5Of(post);
    if (md5) {
        return `https://cdn.donmai.us/${THUMBNAIL_SIZE}/${md5.slice(0, 2)}/${md5.slice(2, 4)}/${md5}.${THUMBNAIL_EXT}`;
    }
    // The site withholds file_url on some posts, and then only its own preview URL is left.
    return post.preview_file_url || undefined;
};

/**
 * The small inline still.
 *
 * Every embedded image goes through the proxy: the CDN answers a browser user agent - what every
 * reader sends - with a Cloudflare challenge, so a hot-linked image renders as a broken frame and
 * the entry collapses to a bare link.
 */
const inlineImage = (post: DanbooruPost, label: string): string => {
    const still = thumbnailOf(post);
    if (!still) {
        return '';
    }
    const caption = label ? `<figcaption>${label}</figcaption>` : '';
    return `<figure style="margin:0 0 .5em"><img src="${proxyImage(still)}" alt="" style="max-width:100%;height:auto;display:block">${caption}</figure>`;
};

/**
 * The body of an entry, mirroring the coserslove routes: pictures are shown, animations are shown
 * as their still, and a video gets a real player with the still as its poster.
 *
 * A video is not proxied - Photon only handles images - so the player fetches the mp4 directly.
 * That request carries a browser user agent and may be challenged; the poster keeps a failure
 * from looking broken, and the link underneath always opens.
 */
const renderMedia = (post: DanbooruPost, link: string): string => {
    const extension = extensionOf(post);

    if (!post.file_url) {
        return `<p><a href="${link}">原帖</a>（该文件未公开提供，请到原页面查看）</p>`;
    }

    const size = (post.file_size / 1024 / 1024).toFixed(1);
    const still = thumbnailOf(post);

    if (ANIMATED_EXTENSIONS.has(extension)) {
        return `${inlineImage(post, '')}<p><a href="${post.file_url}">GIF 动图原文件</a>（${size} MB）</p>`;
    }

    if (Object.hasOwn(MEDIA_TYPE, extension)) {
        // Mirrors the twitthub route exactly, including how the links are grouped: one <p> with
        // the file link and the post link joined by a separator, then one metadata line. A reader
        // that lays that feed out has no reason to treat this differently.
        const poster = still ? ` poster="${proxyImage(still)}"` : '';
        return (
            `<video width="1280" height="720" controls="controls"${poster} src="${post.file_url}" style="max-width:100%;height:auto;display:block"></video>` +
            `<p><a href="${post.file_url}">原视频</a> · <a href="${link}">查看原帖</a></p>` +
            `<p>${size} MB</p>`
        );
    }

    return `${inlineImage(post, '')}<p><a href="${post.file_url}">原图</a>（${size} MB）</p>`;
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

    const still = thumbnailOf(post);
    const cover = still ? proxyImage(still) : undefined;

    // A video entry has to advertise itself as one, the way the twitthub route does: the
    // enclosure must point at the mp4 with a video type and a media:content element must
    // accompany it, or a reader files the entry as a picture and never offers a player. The
    // proxied still is only the poster.
    const mediaType = Object.hasOwn(MEDIA_TYPE, extension) ? MEDIA_TYPE[extension] : undefined;
    const isVideo = Boolean(mediaType) && Boolean(post.file_url);

    return {
        title,
        // A post id is stable and unique, so a post that appears in two source lists collapses
        // into one entry in the reader instead of being delivered twice.
        guid: `danbooru:post:${post.id}`,
        link,
        // The post link already sits inside the media block for a video, so the footer only
        // repeats it for the entries that do not carry one.
        description: `${renderMedia(post, link)}<p>${details.join('<br>')}</p>${isVideo ? '' : `<p><a href="${link}">查看原帖</a></p>`}`,
        image: cover,
        pubDate: post.created_at ? new Date(post.created_at) : undefined,
        author: artists[0] || undefined,
        category: ['danbooru', extension, post.rating],
        enclosure_url: isVideo ? post.file_url : cover,
        enclosure_type: isVideo ? mediaType : cover ? 'image/jpeg' : undefined,
        media:
            isVideo && post.file_url && mediaType
                ? {
                      content: { url: post.file_url, type: mediaType, medium: 'video' },
                      ...(cover && { thumbnail: { url: cover } }),
                  }
                : undefined,
    };
};

export { toDataItem };
