import type { Context } from 'hono';

import type { Data, DataItem, Route } from '@/types';

/**
 * A deliberately trivial route that wraps ONE source video in several different ways, so a
 * reader's handling of each can be compared side by side.
 *
 * It exists to answer a practical question: what does Inoreader actually render? The same clip
 * is offered as an HLS manifest, a remuxed mp4, a plain link, an enclosure, and so on. Whichever
 * entries show a player are the shapes worth using in real routes.
 *
 * Not a real feed: it takes no input and always returns the same fixed sample.
 */

// A real, long-lived clip from the coserslove route. Its HLS path token is a site-wide
// constant, so the manifest is stable and needs no scraping.
const SAMPLE_ID = '2670e7c2-5ce6-5217-ae66-0fab8b39507b';
const HLS = `https://img.coserslove.com/videos/${SAMPLE_ID}/ceb06b5e31bc0d1c57b65097ac2df238a381fbf067511c575a7b18431e7c43c7/master.m3u8`;
const POSTER = 'https://images.weserv.nl/?url=https%3A%2F%2Fimg.coserslove.com%2Fpic%2Fe3f5c845-8b74-51b9-9b66-89df1fee500f%2Faeb601c5-34b0-5c9a-a468-2c06d7c5f78f%2Fmd.avif&output=jpg&w=800';

const RENDER_SERVICE = 'https://3000-agrdo3niil5z6els4cr2psspcq.instabox.tech';
const RENDER_KEY = 'csr_0d779862addacd058b82c80abd5e508a05522555cf1a3682';
const MP4 = `${RENDER_SERVICE}/mp4/${SAMPLE_ID}.mp4?key=${encodeURIComponent(RENDER_KEY)}`;

const STYLE = 'max-width:100%;height:auto;display:block';

export const route: Route = {
    path: '/',
    categories: ['multimedia'],
    example: '/videotest',
    name: '视频标签形式对比',
    maintainers: ['tylinux'],
    features: {
        requireConfig: false,
        requirePuppeteer: false,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
    },
    radar: [],
    handler,
    description: `**测试用路由**，把同一个视频用多种方式包装，用来观察阅读器（尤其 Inoreader）能识别出哪几种。

同一个视频依次呈现为：HLS 直链、转封装 mp4、带尺寸的 mp4、无尺寸的 mp4、source 子标签、enclosure 声明、纯链接、Audio 标签等。哪个条目能显示播放器，对应的写法就是该阅读器支持的。`,
};

async function handler(_ctx: Context): Promise<Data> {
    const items: DataItem[] = [];

    // Every item must carry its own link: readers use it as the guid and collapse entries that
    // share one, which would leave only a single variant visible. The `?fmt=N` suffix keeps
    // them distinct while the target page stays the same clip.
    const push = (index: number, title: string, note: string, description: string, extra: Partial<DataItem> = {}) => {
        items.push({
            title,
            link: `https://coserslove.com/video/${SAMPLE_ID}?fmt=${index}`,
            description: `${description}<p><small>${note}</small></p>`,
            ...extra,
        });
    };

    // 1. Raw HLS manifest as the player source.
    push(
        1,
        '1. video src = m3u8（原始 HLS）',
        '浏览器需要 HLS 库才能播，多数阅读器不支持',
        `<video width="1280" height="720" controls="controls" poster="${POSTER}" src="${HLS}" style="${STYLE}"></video>`
    );

    // 2. Remuxed mp4 with explicit size - the shape the coserslove route uses.
    push(
        2,
        '2. video src = mp4 + width/height',
        '当前 coserslove 路由的写法',
        `<video width="1280" height="720" controls="controls" poster="${POSTER}" src="${MP4}" style="${STYLE}"></video>`
    );

    // 3. Same mp4 but with no size attributes.
    push(
        3,
        '3. video src = mp4，无 width/height',
        '看看尺寸属性是不是播放器渲染的必要条件',
        `<video controls="controls" poster="${POSTER}" src="${MP4}" style="${STYLE}"></video>`
    );

    // 4. <source> child element instead of src on the tag.
    push(
        4,
        '4. video + source 子标签',
        '部分阅读器只认 <source>',
        `<video width="1280" height="720" controls="controls" poster="${POSTER}" style="${STYLE}"><source src="${MP4}" type="video/mp4"><source src="${HLS}" type="application/vnd.apple.mpegurl"></video>`
    );

    // 5. mp4 declared as the enclosure.
    push(
        5,
        '5. enclosure = mp4（正文无 video）',
        '仅靠 RSS 媒体声明，看阅读器是否自己生成播放器',
        `<p><img src="${POSTER}" style="${STYLE}"></p>`,
        { enclosure_url: MP4, enclosure_type: 'video/mp4', image: POSTER }
    );

    // 6. HLS declared as the enclosure (the shape that failed before).
    push(
        6,
        '6. enclosure = m3u8',
        '早期写法，已知多数阅读器不认',
        `<p><img src="${POSTER}" style="${STYLE}"></p>`,
        { enclosure_url: HLS, enclosure_type: 'application/vnd.apple.mpegurl', image: POSTER }
    );

    // 7. media:content pointing at the mp4.
    push(
        7,
        '7. media:content = mp4',
        'Yahoo Media RSS 声明，正文只有封面',
        `<p><img src="${POSTER}" style="${STYLE}"></p>`,
        {
            image: POSTER,
            media: {
                content: { url: MP4, type: 'video/mp4', medium: 'video' },
                thumbnail: { url: POSTER },
            },
        }
    );

    // 8. Nothing but a link - the baseline.
    push(
        8,
        '8. 纯链接（无媒体标签）',
        '对照组',
        `<p><img src="${POSTER}" style="${STYLE}"></p><p><a href="${MP4}">打开 mp4</a> · <a href="${HLS}">打开 m3u8</a></p>`
    );

    // 9. <audio> with the mp4 - some readers treat audio differently from video.
    push(
        9,
        '9. audio 标签 = mp4',
        '看阅读器是否走音频播放器路径',
        `<audio controls="controls" src="${MP4}"></audio>`
    );

    // 10. An iframe to the original page, to see whether readers keep iframes at all.
    push(
        10,
        '10. iframe 嵌入原页面',
        '多数阅读器会剥离 iframe',
        `<iframe src="https://coserslove.com/video/${SAMPLE_ID}" width="100%" height="480" style="border:0"></iframe>`
    );

    return {
        title: '视频标签形式对比（测试）',
        link: 'https://coserslove.com/',
        description: '同一个视频的多种包装方式，用于对比阅读器的识别能力',
        language: 'zh-CN',
        item: items,
        allowEmpty: true,
    };
}
