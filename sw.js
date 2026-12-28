/**
 * 手書きの Service Worker。mitsukete-pon から持ってきたもの。
 * 外部依存を増やさないため、ビルドツールのプラグインは使わない。
 * 満たすべきは「一度開けば機内モードでも起動する」と「新しい版を公開しても真っ白にならない」の2点。
 */
// ビルドの時に版とハッシュに書きかわる（vite.config.ts）。公開のたびに SW が入れかわり、古いファイルが掃除される
const CACHE = 'manabi-tamago-0.6.0-bf2b23039d';
/**
 * 消してよいキャッシュは、この名前の物だけ。
 *
 * Cache Storage は、同じ公開先（github.io）に置いた全部のゲームで共用になる。
 * 前は自分の今の物以外を全部消していて、これを初めて開いた時と新しい版に入れかわった時に
 * TOMCAT FLIGHT などのキャッシュまで消え、そちらが機内モードで起動しなくなっていた。
 * `CACHE` の頭を変えたら、ここに足す。前の頭も残す
 * （残さないと、古いキャッシュが消えずに溜まり、ハッシュの付かない絵は前の物が出続ける）。
 */
const OWN = /^manabi-tamago-/;
/** 名前にハッシュが付かない物。index.html は、指している部品とそろえて別に入れる（gather） */
const SHELL = [
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './icon-512-maskable.png',
];
/** 部品（本体 JS と CSS）の置き場。掃除で消してよいのも、ここの物だけ */
const ASSETS = `${self.registration.scope}assets/`;
/** 開く時に、新しい版がそろうのを待つ長さ（ms）。過ぎたら、保存してある版で始める */
const WAIT = 3000;
const wait = () => new Promise((done) => setTimeout(done, WAIT));

/**
 * Vary を無視して照合する。
 *
 * サーバーが `Vary: Origin` を返すと（vite preview がそう）、
 * SW が保存した実体（no-cors、Origin ヘッダなし）と、ブラウザが投げてくる
 * モジュールスクリプトの要求（Origin あり）が一致せず、キャッシュを外す。
 * 単一オリジンの静的アプリなので Vary を見る意味がない。
 * これを外さないと、オフライン起動が本体 JS のところで静かに失敗する。
 */
const MATCH = { ignoreVary: true };

/**
 * index.html が指す部品（本体 JS と CSS）。
 *
 * ビルド出力のファイル名にはハッシュが付くので、リストを固定で書けない。
 * かといってビルド時に生成する仕組みを足すと、依存とビルド手順が増える。
 * index.html を読んで参照先を拾えば、どちらも要らない。
 */
function partsOf(html) {
  const urls = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => new URL(m[1], self.registration.scope).href);
  return urls.filter((u) => u.startsWith(ASSETS));
}

/**
 * 公開先の index.html と、それが指す部品をそろえて返す。1つでも取れなければ投げる。
 *
 * 前の版の部品は、新しい版を公開した時に公開先から消える。
 * だから index.html と部品が別々の版になると、本体 JS が 404 になり、画面が真っ白になる。
 * 保存するのも画面に出すのも、これでそろえてからにする。
 */
async function gather(res) {
  const urls = partsOf(await res.clone().text());
  // 503 などのページや、このゲームではないページを、index.html として扱わない
  if (!res.ok || !urls.length) throw new Error(`index.html ${res.status}`);
  const c = await caches.open(CACHE);
  const parts = await Promise.all(
    urls.map(async (u) => {
      if (await c.match(u, MATCH)) return null;
      const part = await fetch(u);
      if (!part.ok) throw new Error(`${u} ${part.status}`);
      await part.clone().blob(); // 途中で切れたら、ここで投げる
      return [u, part];
    }),
  );
  return [...parts.filter(Boolean), ['./', res.clone()], ['./index.html', res]];
}

/** そろえた物を保存する。index.html は最後なので、途中で止まっても、部品の足りない index.html は残らない */
async function keep(files) {
  const c = await caches.open(CACHE);
  for (const [url, res] of files) {
    await c.put(url, res);
    // Safari は、空きが無くて保存できなくても、できたと答える事がある
    if (!(await c.match(url, MATCH))) throw new Error(`保存できない ${url}`);
  }
}

/** 保存してある index.html。書き直している時にアプリが終わると消える事があるので、2つの名前で入れてある */
async function savedPage() {
  const c = await caches.open(CACHE);
  return (await c.match('./index.html', MATCH)) ?? c.match('./', MATCH);
}

/**
 * 初回訪問では、本体 JS が SW の管理下に入る前に読み込まれる。
 * ここで入れておかないと、そのままオフラインにした時に起動しない。
 */
self.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      const c = await caches.open(CACHE);
      await c.addAll(SHELL);
      // reload：ブラウザが10分ほど覚えている、前の版の index.html を取らない
      await keep(await gather(await fetch('./index.html', { cache: 'reload' })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      const keys = await caches.keys();
      // もっと新しい版が入る途中なら、掃除は、その版が入れかわる時に任せる（途中の物まで消さないように）
      if (self.registration.installing || self.registration.waiting) return self.clients.claim();
      await Promise.all(keys.filter((k) => OWN.test(k) && k !== CACHE).map((k) => caches.delete(k)));

      // 古いビルドの部品を掃除する。放っておくと溜まり続ける（sw.js が変わった公開の時だけ動く）。
      // 残す物は、保存してある index.html で決める（公開先に聞くと、別の版が返る事がある）。
      const c = await caches.open(CACHE);
      const page = await savedPage();
      const live = page ? partsOf(await page.text()) : [];
      for (const req of await c.keys()) {
        if (page && req.url.startsWith(ASSETS) && !live.includes(req.url)) await c.delete(req);
      }

      await self.clients.claim();
    })(),
  );
});

/**
 * 開く時のページ。更新が反映されないのを避けるため、公開先を先に見る。
 * 新しい版は、部品までそろってから出す。
 * 電波が切れた時・公開先がエラーの時・そろうのが遅い時は、保存してある版で始める。
 */
async function openPage(e) {
  // no-store：ブラウザが覚えている index.html を使わず、毎回もらう。
  // no-cache だと、しばらくぶりに開いた時の Chrome で、ブラウザ自身の同じ頼みの後ろに並び、1往復ぶん遅れる。
  const fresh = fetch(e.request.url, { cache: 'no-store', redirect: 'manual' }).then(async (res) => {
    if (res.type === 'opaqueredirect') return res; // 引っ越し先へは、ブラウザが行く
    const files = await gather(res.clone());
    await keep(files).catch(() => {}); // 端末がいっぱいで保存できなくても、部品は取れるので出してよい
    return res;
  });
  // 待ちきれずに前の版で始めた時も、次に開く時のために、最後まで保存する。
  // 出した後も少し仕事中でいるのは、画面が部品を取る前に新しい sw.js に入れかわって、前の版の部品が消えないように。
  e.waitUntil(fresh.catch(() => {}).then(wait));

  const saved = await savedPage().catch(() => undefined); // 読み出せない時も、電波があれば始まるように
  const late = wait().then(() => saved ?? fresh);
  // 保存が無い時だけは、そろえずに、公開先の返事をそのまま出す
  return Promise.race([fresh, late]).catch(() => saved ?? fetch(e.request));
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const { origin, pathname } = new URL(req.url);
  if (req.method !== 'GET' || origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    // このゲームのページだけ。ほかのファイルを直に開いた時は、ブラウザに任せる
    const home = new URL(self.registration.scope).pathname;
    if (pathname === home || pathname === `${home}index.html`) e.respondWith(openPage(e));
    return;
  }

  // それ以外はキャッシュ優先。ビルド出力はハッシュ付きなので古い版が居座らない。
  e.respondWith(
    caches.match(req, MATCH).catch(() => undefined).then((hit) =>
      hit ||
      fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }),
    ),
  );
});
