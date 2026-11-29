// Chiphell's mixed-forum RSS is dominated by two kinds of traffic this feed is not for:
// hardware-help requests ("请问大佬…有救吗？") and the buy/sell threads of the official
// merchandise section ("出2018款MA-1，绿色S码" / "求购m绿色"). A batch-posted template also
// floods the ACG board with a dozen near-identical driver-download questions.
// Every rule below decides from the title alone.

/** One template posted across many boards, e.g. 12 near-identical ACG threads. */
const spamPattern = /主板页面.{0,12}驱动程序下载链接/;

/**
 * Buy / sell / wanted threads. The verb has to open the title (optionally behind a status
 * bracket) so that 出现 / 收到 / 收藏 inside a sentence never match, while 出 / 收 / 求 /
 * 求购 / 已售 / 已出封贴 do.
 */
const tradePattern = /^[[【（(]?\s*(?:出(?![现口去过门])|收(?![到藏入据])|求)|已售|已出[封贴)）\]】]/;

/** Unambiguous help wording, anywhere in the title. */
const helpKeywords = [
    '求助',
    '求指导',
    '求教',
    '求问',
    '请问',
    '求解',
    '有没有人懂',
    '有无大佬',
    '有人懂',
    '有救吗',
    '能修吗',
    '还能修',
    '怎么整',
    '咋回事',
    '咋办',
    '怎么处理',
    '求推荐',
    '求支招',
    '怎么选择',
    '怎么选',
    '换个',
    '不能上网',
    '连不上',
    '无法上网',
    '上不了网',
    '打不开',
];

/**
 * Titles that are questions by shape. A double question mark (`？？`) is used as emphasis
 * in ordinary posts ("…竟然是CPU散热器太重？？"), so it is deliberately not matched.
 */
const questionPattern = /[吗呢么][？?]?\s*$|(?<![？?])[？]\s*$/;

const normalize = (title: string) => title.toLowerCase().replaceAll(/\s+/g, ' ').trim();

export type ChiphellVerdict = {
    skip: boolean;
    reason?: string;
};

export function classifyChiphellTitle(rawTitle: string): ChiphellVerdict {
    const title = normalize(rawTitle);

    if (spamPattern.test(title)) {
        return { skip: true, reason: 'spam' };
    }

    if (tradePattern.test(title)) {
        return { skip: true, reason: 'trade' };
    }

    const helpHit = helpKeywords.find((keyword) => title.includes(keyword));
    if (helpHit) {
        return { skip: true, reason: `help:${helpHit}` };
    }

    if (questionPattern.test(title)) {
        return { skip: true, reason: 'question' };
    }

    return { skip: false };
}
