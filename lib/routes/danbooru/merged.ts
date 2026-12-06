import type { Route } from '@/types';

import { SOURCES } from './const';
import { handler } from './handler';

export const route: Route = {
    path: '/merged',
    categories: ['anime'],
    example: '/danbooru/merged',
    features: {
        requireConfig: false,
        requirePuppeteer: false,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
        nsfw: true,
    },
    radar: [
        {
            source: ['danbooru.donmai.us/posts'],
            target: '/merged',
        },
    ],
    name: 'Animated GIFs, ranked and video posts, merged',
    maintainers: ['tylinux'],
    handler,
    description: `合并 Danbooru 的三个信息流，按顺序拼接并去重：

| 来源 | 标签 |
| ---- | ---- |
${SOURCES.map((source) => `| ${source.label} | \`${source.tags}\` |`).join('\n')}

各取 20 条（可用 \`limit\` 调整），每个来源保留自己的排序：热榜按分数，另外两个按时间。

内容取自站点的 JSON 接口而不是 Atom feed —— Atom 的正文里只有一张 360px 的 JPEG 缩略图，动图会丢帧、视频只剩静帧、静态图也被压到模糊。因此这里按文件类型分别渲染：动图与视频内嵌原文件，静态图使用站点的高清 sample。

少数帖子站点未公开提供文件地址，这类条目只保留标题与链接。`,
};
