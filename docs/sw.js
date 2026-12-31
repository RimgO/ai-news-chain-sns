'use strict';
// 画面のファイルだけをキャッシュする。通信できるときは常に最新を取り、できないときだけキャッシュを使う。
// GitHub API など他サイトへの通信には手を出さない。

const CACHE = 'news-chain-v1';
const SHELL = ['./', 'app.js', 'style.css', 'manifest.webmanifest', 'icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // 共有メニューから開かれたとき (?url=...) も、同じ画面をキャッシュの鍵にする
  const key = e.request.mode === 'navigate' ? './' : e.request;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) caches.open(CACHE).then((c) => c.put(key, res.clone()));
        return res;
      })
      .catch(() => caches.match(key).then((hit) => hit || Response.error())));
});
