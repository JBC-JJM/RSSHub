import type { Context } from 'hono';

import type { Data, Route } from '@/types';
import ofetch from '@/utils/ofetch';

import { HEADERS } from './const';

/**
 * A page whose only content is a video.
 *
 * A feed item links to the post file directly, but a link that ends in `.mp4` does not open in
 * the reader: the app or the OS recognises the extension and hands it to the system video player,
 * leaving the reader for the photo gallery. No markup can change that, because the destination is
 * chosen from the URL.
 *
 * This route is that middle step. It answers a normal HTML page - something a reader opens inside
 * its own browser - whose body holds nothing but the player, the way a resource sniffer shows a
 * media file it has pulled out of a page. The file itself is fetched from the site's CDN.
 */

/** The post id in the path, so the page can look the file up itself. */
const POST_PATH = /^\/(\d+)$/;

type PostFile = {
    file_url?: string;
    file_ext?: string;
    file_size?: number;
    image_width?: number;
    image_height?: number;
};

const page = (title: string, body: string): string => `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>
    :root { color-scheme: dark; }
    html, body { margin: 0; height: 100%; background: #111; }
    body { display: flex; align-items: center; justify-content: center; }
    video { max-width: 100vw; max-height: 100vh; width: auto; height: auto; display: block; }
    .note { color: #aaa; font: 14px/1.6 system-ui, sans-serif; padding: 2em; text-align: center; }
    .note a { color: #6cf; }
</style>
</head>
<body>
${body}
</body>
</html>`;

const escapeHtml = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export const route: Route = {
    path: '/play/:id',
    categories: ['anime'],
    example: '/danbooru/play/12712732',
    parameters: { id: 'Post id, the trailing number in a post URL' },
    features: {
        requireConfig: false,
        requirePuppeteer: false,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
        nsfw: true,
    },
    name: 'Video-only player page',
    maintainers: ['tylinux'],
    handler,
    description: `把一条视频帖渲染成一个**只有播放器**的页面：打开后是全屏视频框，没有列表、正文或其它元素，适合在阅读器的内嵌浏览器里直接看。

阅读器不会在内嵌浏览器里打开 \`.mp4\` 这类链接（系统会把它交给相册等视频应用），所以视频条目指向这里，再由本页去加载站点的视频文件。`,
};

async function handler(ctx: Context): Promise<Data | Response> {
    const match = POST_PATH.exec(`/${ctx.req.param('id') ?? ''}`);
    if (!match) {
        return new Response(page('未找到', '<p class="note">缺少帖子 id。</p>'), { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    const id = match[1];

    let post: PostFile;
    try {
        // The site answers a plain request from here; the browser later fetches the mp4 itself.
        post = await ofetch<PostFile>(`https://danbooru.donmai.us/posts/${id}.json`, { headers: { ...HEADERS } });
    } catch {
        return new Response(page('加载失败', `<p class="note">读取帖子 ${id} 失败，请稍后再试。</p>`), {
            status: 502,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
    }

    if (!post?.file_url) {
        return new Response(page('无可用文件', `<p class="note">帖子 ${id} 没有公开提供的文件。<br><a href="https://danbooru.donmai.us/posts/${id}">前往原帖</a></p>`), {
            status: 404,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
    }

    const isVideo = post.file_ext === 'mp4' || post.file_ext === 'webm';
    if (!isVideo) {
        // A still or an animation needs no player, so the file is shown as it is.
        const body = `<img src="${escapeHtml(post.file_url)}" alt="" style="max-width:100vw;max-height:100vh">`;
        return new Response(page(`Post ${id}`, body), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=600' } });
    }

    // preload="auto" because this page exists to play the file; muted is left off so the user
    // gets sound, which is what opening the original page would have done.
    const body = `<video src="${escapeHtml(post.file_url)}" controls="controls" autoplay playsinline preload="auto"></video>`;
    return new Response(page(`Post ${id}`, body), {
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            // A published post barely changes, but the file behind it can be replaced.
            'Cache-Control': 'public, max-age=600',
        },
    });
}
