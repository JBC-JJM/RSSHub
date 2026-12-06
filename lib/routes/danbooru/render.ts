import type { DataItem } from '@/types';

import { baseUrl } from './const';
import type { DanbooruPost } from './types';

const ANIMATED_EXTENSIONS = new Set(['gif']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm']);

const MEDIA_TYPE: Record<string, string> = {
    mp4: 'video/mp4',
    webm: 'video/webm',
};

const extensionOf = (post: DanbooruPost): string => (post.file_ext ?? '').toLowerCase();

/**
 * The image to show for a still picture.
 *
 * `large_file_url` is the site's sample: a ~1500px JPEG, far smaller than the original and sharp
 * enough to fill a reading column. It is only used for stills - converting an animation to JPEG
 * would drop every frame after the first, which is exactly the problem this route exists to fix.
 */
const stillOf = (post: DanbooruPost): string | undefined => {
    if (!post.file_url) {
        return post.preview_file_url || undefined;
    }
    return post.has_large && post.large_file_url ? post.large_file_url : post.file_url;
};

/** Media that has to be played rather than shown: an animated image or a video. */
const isPlayable = (post: DanbooruPost): boolean => {
    const extension = extensionOf(post);
    return ANIMATED_EXTENSIONS.has(extension) || VIDEO_EXTENSIONS.has(extension);
};

/** Images and videos are embedded from their original file; everything else is left to the post page. */
const renderMedia = (post: DanbooruPost, link: string): string => {
    const extension = extensionOf(post);

    // Without file_url the site is withholding the bytes, so the post is named and linked only.
    if (!post.file_url) {
        return `<p><a href="${link}">原帖</a>（该文件未公开提供，请到原页面查看）</p>`;
    }

    if (ANIMATED_EXTENSIONS.has(extension)) {
        // An animated GIF has to keep its original bytes: the sample above is a single-frame JPEG.
        return `<p><img src="${post.file_url}" alt="" style="max-width:100%;height:auto"></p>`;
    }

    const mediaType = MEDIA_TYPE[extension];
    if (mediaType) {
        // Explicit width/height let a reader lay the player out instead of collapsing it; the
        // inline style then caps the box so it cannot overflow a phone.
        return (
            `<p><video width="${post.image_width || 1280}" height="${post.image_height || 720}" controls="controls" ` +
            `src="${post.file_url}" style="max-width:100%;height:auto;display:block"></video></p>` +
            `<p><a href="${post.file_url}">视频直链</a></p>`
        );
    }

    return `<p><img src="${stillOf(post)}" alt="" style="max-width:100%;height:auto"></p>`;
};

/**
 * One feed item.
 *
 * The still image is also declared as the item image, but a playable file is offered as the
 * enclosure so a reader that understands video can start it from the list.
 */
const toDataItem = (post: DanbooruPost): DataItem => {
    const link = `${baseUrl}/posts/${post.id}`;
    const extension = extensionOf(post);
    const playable = isPlayable(post) && Boolean(post.file_url);
    const preview = playable ? post.preview_file_url || undefined : stillOf(post);

    const tags = (post.tag_string_artist || post.tag_string_character || post.tag_string_copyright || '').split(' ').filter(Boolean);

    return {
        title: `#${post.id} ${tags.slice(0, 3).join(' / ') || 'post'}`,
        // A post id is stable and unique, so a post that appears in two source lists collapses
        // into one entry in the reader instead of being delivered twice.
        guid: `danbooru:post:${post.id}`,
        link,
        description: renderMedia(post, link) + `<p><a href="${link}">查看原帖</a></p>`,
        image: preview,
        pubDate: post.created_at ? new Date(post.created_at) : undefined,
        author: post.tag_string_artist || undefined,
        category: ['danbooru', extension],
        enclosure_url: playable ? post.file_url : preview,
        enclosure_type: playable ? MEDIA_TYPE[extension] : preview ? 'image/jpeg' : undefined,
    };
};

export { toDataItem };
