/**
 * Shared helpers for embedding media in a feed item.
 *
 * Every route that shows a picture, an animation or a video ends up needing the same three
 * decisions, and getting them wrong in the same three ways:
 *
 * 1. Which extension is which kind of media. Keeping one table here stops a route from treating
 *    a GIF as a still and flattening it, or from missing a format that another route handles.
 * 2. Whether an animation may be downscaled. It may not: a downscaled animation is a still.
 *    A route that points an animated file at a thumbnail host gets a single frame back.
 * 3. How to address the bytes. Some hosts redirect (which an image proxy may not follow, leaving
 *    a broken frame), and some refuse a request that looks like a browser. Both look like a
 *    broken image in a reader, so they have to be handled deliberately, not by accident.
 *
 * The helpers below only produce markup and URLs; a route still decides which source URL it
 * feeds them, because that depends on the archive it talks to.
 */

/** Extensions a reader can display as a picture, animated or not. */
export const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'jfif', 'bmp']);

/** Extensions that are very likely animated, so downscaling them would drop every frame. */
export const ANIMATED_EXTENSIONS = new Set(['gif', 'webp', 'apng']);

export const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'mkv', 'm4v']);

export const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'ogg', 'oga', 'wav', 'flac']);

/** Extensions that are archives or documents: linked, never embedded. */
export const ARCHIVE_EXTENSIONS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'pdf', 'txt']);

const MEDIA_TYPE: Record<string, string> = {
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    wav: 'audio/wav',
    flac: 'audio/flac',
    gif: 'image/gif',
    webp: 'image/webp',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    avif: 'image/avif',
};

/** The lower-cased extension of a file name or path, or an empty string. */
export const extensionOf = (nameOrPath: string | undefined): string => {
    if (!nameOrPath) {
        return '';
    }
    const clean = nameOrPath.split('?', 1)[0].split('#', 1)[0];
    const last = clean.split('/').pop() ?? clean;
    return last.includes('.') ? (last.split('.').pop() ?? '').toLowerCase() : '';
};

/** A MIME type for a file name or path, or undefined when it is not something a reader knows. */
export const mimeTypeOf = (nameOrPath: string | undefined): string | undefined => {
    const extension = extensionOf(nameOrPath);
    return Object.hasOwn(MEDIA_TYPE, extension) ? MEDIA_TYPE[extension] : undefined;
};

export type MediaKind = 'image' | 'animation' | 'video' | 'audio' | 'archive' | 'unknown';

/**
 * The kind of a file, decided from its extension.
 *
 * `animated` is reported for `gif` and `webp`; a WebP may be a still, but treating it as an
 * animation is the safe direction: it only means the route keeps the original instead of
 * swapping in a thumbnail that might be a single frame.
 */
export const mediaKindOf = (nameOrPath: string | undefined): MediaKind => {
    const extension = extensionOf(nameOrPath);
    if (ANIMATED_EXTENSIONS.has(extension)) {
        return 'animation';
    }
    if (IMAGE_EXTENSIONS.has(extension)) {
        return 'image';
    }
    if (VIDEO_EXTENSIONS.has(extension)) {
        return 'video';
    }
    if (AUDIO_EXTENSIONS.has(extension)) {
        return 'audio';
    }
    if (ARCHIVE_EXTENSIONS.has(extension)) {
        return 'archive';
    }
    return 'unknown';
};

/** The cap every embedded element shares, so nothing overflows a phone's reading column. */
const INLINE_STYLE = 'max-width:100%;height:auto;display:block';

/**
 * `<img>` for a picture.
 *
 * `src` is whatever the route decided is safe to hand a reader - a proxied URL when the origin
 * refuses a browser-looking request, the real host when a redirect would break an image proxy.
 */
export const imageTag = (src: string, alt = ''): string => `<img src="${src}" alt="${alt}" style="${INLINE_STYLE}">`;

/**
 * `<video>` for a video, in the shape the twitthub and coserslove routes settled on: fixed
 * attributes for layout, a poster for the still, and an inline cap.
 *
 * `src` must already be reachable by a reader. A source that answers a desktop user agent with a
 * challenge cannot be played from an item; see the note on that in the routes that need it.
 */
export const videoTag = (src: string, poster?: string): string => {
    const posterAttribute = poster ? ` poster="${poster}"` : '';
    return `<video width="1280" height="720" controls="controls"${posterAttribute} src="${src}" style="${INLINE_STYLE}"></video>`;
};

/** `<audio>` for an audio file. */
export const audioTag = (src: string): string => `<audio controls="controls" preload="metadata" src="${src}" style="${INLINE_STYLE}"></audio>`;

/** A link to a file that is not embedded, optionally labelled with its size. */
export const fileLink = (url: string, label: string, sizeBytes?: number): string => {
    const size = sizeBytes ? `（${formatBytes(sizeBytes)}）` : '';
    return `<p><a href="${url}">${label}</a>${size}</p>`;
};

/** Bytes as a short human-readable string, for the captions next to a link. */
export const formatBytes = (bytes: number): string =>
    bytes >= 1024 * 1024 * 1024 ? `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * Whether a route may show a downscaled version of a file.
 *
 * An animation may not: every size a thumbnail host publishes is a single frame, so a route that
 * asks for one hands the reader a still where the source had movement. This is the single most
 * repeated bug in this instance's routes.
 */
export const canDownscale = (nameOrPath: string | undefined): boolean => mediaKindOf(nameOrPath) !== 'animation';
