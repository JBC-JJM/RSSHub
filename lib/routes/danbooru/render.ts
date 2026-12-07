import type { DataItem } from '@/types';
import { canDownscale, formatBytes, imageTag, mediaKindOf, mimeTypeOf, videoTag } from '@/utils/media';

import { baseUrl, proxyImage, THUMBNAIL_EXT, THUMBNAIL_SIZE } from './const';
import type { DanbooruPost } from './types';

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
const inlineImage = (post: DanbooruPost): string => {
    const still = thumbnailOf(post);
    return still ? imageTag(proxyImage(still)) : '';
};

/**
 * The body of an entry.
 *
 * Pictures and animations show their still - this site publishes no downscaled animation, so a
 * still is the only thing an item can display - and a video gets a player with that still as its
 * poster. A video is not proxied, because the image proxy only handles images; the CDN may
 * challenge the player's own request, so the poster keeps a failure from looking broken and the
 * link underneath always opens.
 */
const renderMedia = (post: DanbooruPost, link: string, origin: string): string => {
    if (!post.file_url) {
        return `<p><a href="${link}">原帖</a>（该文件未公开提供，请到原页面查看）</p>`;
    }

    const kind = mediaKindOf(post.file_url);
    const still = thumbnailOf(post);
    const poster = still && canDownscale(post.file_url) ? proxyImage(still) : undefined;

    if (kind === 'video') {
        // The player page leads, the raw file follows. A reader's app decides what to do with a
        // link, and a URL ending in `.mp4` is handed to the system video player - the photo
        // gallery, on a phone - which leaves the reader. The play page is ordinary HTML, so it
        // opens inside the reader's browser and shows nothing but the video.
        const playLink = playUrl(origin, post.id);
        return `${videoTag(post.file_url, poster)}<p><a href="${playLink}">播放</a> · <a href="${post.file_url}">视频直链</a></p><p>${formatBytes(post.file_size)}</p>`;
    }

    const label = kind === 'animation' ? 'GIF 动图原文件' : '原图';
    return `${inlineImage(post)}<p><a href="${post.file_url}">${label}</a>（${formatBytes(post.file_size)}）</p>`;
};

/**
 * The absolute URL of this instance's player page for a post.
 *
 * Built from the request's own origin: a reader addresses the instance it fetched the feed from,
 * which may be a deployment or a local dev server, and a bare path would be resolved against the
 * reader's site instead.
 */
const playUrl = (origin: string, id: number): string => `${origin}/danbooru/play/${id}`;
const tagList = (value: string | undefined, count: number): string[] => (value ?? '').split(' ').filter(Boolean).slice(0, count);

/**
 * One feed item.
 *
 * The title stays short - a kind badge and the artist, falling back to the character and then
 * the copyright - because the tag lists belong in the body, not in a list preview.
 */
const toDataItem = (post: DanbooruPost, origin: string): DataItem => {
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
    const mediaType = mimeTypeOf(post.file_url);
    const isVideo = mediaKindOf(post.file_url) === 'video' && Boolean(post.file_url);

    return {
        title,
        // A post id is stable and unique, so a post that appears in two source lists collapses
        // into one entry in the reader instead of being delivered twice.
        guid: `danbooru:post:${post.id}`,
        link,
        // The post link already sits inside the media block for a video, so the footer only
        // repeats it for the entries that do not carry one.
        description: `${renderMedia(post, link, origin)}<p>${details.join('<br>')}</p>${isVideo ? '' : `<p><a href="${link}">查看原帖</a></p>`}`,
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
