const { test } = require('node:test');
const assert = require('node:assert/strict');

global.addEventListener = () => {};
const { handleRequest } = require('./cloudflare-worker');

function request(path) {
    return handleRequest(new Request('https://news.naal.org.tr' + path));
}

function setup(t, age) {
    const timestamp = new Date(Date.now() - age * 1000).toISOString();
    const data = [1, 2].map(id => ({
        id, baslik: 'Haber ' + id, url: 'https://nevzatayazal.meb.k12.tr/' + id,
        tarih: timestamp, cekilmeTarihi: timestamp, resimler: []
    }));
    const store = new Map([['news_cache_40_detailed', { data, timestamp }]]);
    global.NEWS_CACHE = {
        get: async key => store.get(key),
        put: async (key, value) => store.set(key, JSON.parse(value))
    };
    t.after(() => { delete global.NEWS_CACHE; });
    t.mock.method(global, 'fetch', async () => new Response('', { status: 525 }));
    return store;
}

test('Taze liste daha küçük istekte MEB bağlantısı gerektirmez', async t => {
    setup(t, 60);
    const response = await request('/api/haberler?limit=1');
    assert.equal((await response.json()).count, 1);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(response.headers.get('X-News-Stale'), null);
});

test('Kesintide son geçerli liste zaman damgası değişmeden sunulur', async t => {
    const store = setup(t, 360);
    const { timestamp } = store.get('news_cache_40_detailed');
    const response = await request('/api/haberler?limit=1');
    assert.equal(fetch.mock.callCount(), 2);
    const { data } = await response.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].cekilmeTarihi, timestamp);
    for (const path of ['/rss', '/api/haberler?format=xml']) {
        const feed = await request(path);
        assert.equal(feed.status, 200);
        assert.equal(feed.headers.get('X-News-Stale'), 'true');
        assert.equal(feed.headers.get('Cache-Control'), 'no-store');
        assert.match(await feed.text(), /Haber 1/);
    }
    assert.equal(store.size, 1);
});

test('Boş kaynak yanıtı yedeği silmez ve listeler karışmaz', async t => {
    setup(t, 360);
    fetch.mock.mockImplementation(async () => Response.json({ data: [] }));
    assert.equal((await request('/rss')).headers.get('X-News-Stale'), 'true');
    assert.equal((await request('/api/haberler?detay=false')).status, 500);
});

test('Yedi günü aşmış yedek sunulmaz', async t => {
    setup(t, 8 * 86400);
    assert.equal((await request('/rss')).status, 500);
});

test('Yeniden deneme başarılıysa yeni liste kaydedilir', async t => {
    const store = setup(t, 360);
    fetch.mock.mockImplementationOnce(async () => Response.json({ data: [{
        SIRAID: '3', BASLIK: 'Yeni', LINK: '/3.pdf', BASLANGICTARIHI: '15/12/2026'
    }] }), 1);
    const response = await request('/api/haberler');
    assert.equal(response.headers.get('X-News-Stale'), null);
    assert.equal((await response.json()).data[0].id, 3);
    assert.equal(store.get('news_cache_20_detailed').data[0].id, 3);
});

test('Fotoğrafı eksik haber önce çekilir, süre dolunca diğerleri önceki fotoğrafını korur', async t => {
    const store = setup(t, 360);
    const { data } = store.get('news_cache_40_detailed');
    const rows = Array.from({ length: 12 }, (_, i) => ({ SIRAID: String(i + 1), BASLIK: 'Haber', LINK: `/${i + 1}.html`, BASLANGICTARIHI: '15/12/2026' }));
    const url = id => `https://nevzatayazal.meb.k12.tr/${id}.html`;
    // Son haber dışında hepsinin fotoğrafı var; canlıdaki gibi metinleri boş
    data.splice(0, data.length, ...rows.slice(0, 11).map((_, i) => ({ id: i + 1, url: url(i + 1), icerik: null, resim: url(i + 1) + '.jpg', resimler: [] })), { id: 12, url: url(12), icerik: null, resim: null, resimler: [] });
    const pages = [];
    fetch.mock.mockImplementation(async (target, init) => {
        if (init.method === 'POST') return Response.json({ data: rows });
        pages.push(String(target));
        if (pages.length > 1) throw new Error('süre doldu');
        return new Response('<meta property="og:image" content="/yeni.jpg">');
    });
    const { data: haberler } = await (await request('/api/haberler?limit=40')).json();
    assert.equal(pages[0], url(12));
    assert.deepEqual(haberler.map(h => h.id), rows.map(r => Number(r.SIRAID)));
    assert.equal(haberler[0].resim, url(1) + '.jpg');
    assert.equal(haberler[11].resim, 'https://nevzatayazal.meb.k12.tr/yeni.jpg');
});
