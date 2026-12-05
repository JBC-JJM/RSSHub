/**
 * Seed the "last good listing" cache keys straight from Redis.
 *
 * Both routes now fall back to a stored listing when the render host is asleep, but those keys
 * are only written by a successful render. This reconstructs them from data already in Redis so
 * a sleeping host does not mean an empty feed in the meantime.
 *
 * Usage: node scripts/seed-listings.cjs
 */
const { load } = require('cheerio');
const Redis = require('ioredis');

const REDIS_URL = process.env.REDIS_URL;
const VIDEO_LIST_KEY = 'coserslove:listing:video';
const TWITTHUB_LIST_KEY = 'twitthub:listing';
const DAYS = 7 * 24 * 60 * 60;

const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 });

const listKeys = async (pattern) => {
    const found = [];
    let cursor = '0';
    do {
        const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
        cursor = next;
        found.push(...batch);
    } while (cursor !== '0');
    return found;
};

const seedVideoListing = async () => {
    const keys = await listKeys('coserslove:date:video:*');
    const ids = keys.map((key) => key.split(':').pop()).filter(Boolean);
    if (ids.length === 0) {
        console.log('video: no cached video ids, nothing to seed');
        return;
    }
    const dates = await redis.mget(keys.map((key) => key));
    const entries = ids
        .map((id, index) => ({ id, link: `https://coserslove.com/video/${id}`, date: dates[index] ?? '' }))
        .sort((a, b) => (a.date < b.date ? 1 : -1))
        .map(({ id, link }) => ({ id, link }));
    await redis.set(VIDEO_LIST_KEY, JSON.stringify(entries), 'EX', DAYS);
    console.log(`video: seeded ${entries.length} entries`);
};

const seedTwitthubListing = async () => {
    const prefix = 'render:html:https://www.twitthub.com/v/';
    const keys = await listKeys(`${prefix}*`);
    if (keys.length === 0) {
        console.log('twitthub: no cached detail pages, nothing to seed');
        return;
    }
    const pages = await redis.mget(keys);

    const items = [];
    keys.forEach((key, index) => {
        const html = pages[index];
        const tweetId = key.slice(prefix.length);
        if (!html || !/^\d+$/.test(tweetId)) {
            return;
        }
        const $ = load(html);
        let title = '';
        let publishedAt;
        $('script[type="application/ld+json"]').each((__, element) => {
            try {
                const data = JSON.parse($(element).text());
                if (data?.['@type'] === 'VideoObject') {
                    title = typeof data.name === 'string' ? data.name : title;
                    if (typeof data.uploadDate === 'string') {
                        const parsed = new Date(data.uploadDate);
                        if (!Number.isNaN(parsed.getTime())) {
                            publishedAt = parsed;
                        }
                    }
                }
            } catch {}
        });
        const thumbnail = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1] ?? '';
        items.push({
            tweetId,
            link: `https://www.twitthub.com/v/${tweetId}`,
            title,
            author: '',
            thumbnail,
            durationText: '',
            publishedAt: publishedAt ? publishedAt.toISOString() : undefined,
        });
    });

    items.sort((a, b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')));
    if (items.length === 0) {
        console.log('twitthub: cached pages were unusable');
        return;
    }
    await redis.set(TWITTHUB_LIST_KEY, JSON.stringify(items), 'EX', DAYS);
    console.log(`twitthub: seeded ${items.length} entries`);
};

(async () => {
    try {
        await seedVideoListing();
        await seedTwitthubListing();
    } finally {
        await redis.quit();
    }
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
