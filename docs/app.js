'use strict';
// ニュースチェーン (GitHub版): 記事 = Issue、コメント = Issueコメント、反応 = GitHubのリアクション。
// このページは公開リポジトリの Issue を読んで表示するだけで、書き込みは GitHub の画面で行う。

const REPO = 'RimgO/ai-news-chain-sns';
const API = `https://api.github.com/repos/${REPO}`;
const GH = `https://github.com/${REPO}`;
const REACTIONS = [['+1', '👍'], ['heart', '❤️'], ['laugh', '😄'], ['hooray', '🎉'], ['confused', '😕'], ['eyes', '👀'], ['rocket', '🚀'], ['-1', '👎']];
const PER_PAGE = 20;

const app = document.getElementById('app');

async function gh(path) {
  const res = await fetch(API + path, { headers: { Accept: 'application/vnd.github+json' } });
  if (res.status === 403 || res.status === 429) {
    const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
    const when = reset ? new Date(reset).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : 'しばらく後';
    throw new Error(`GitHubの読み込み回数の上限に達しました。${when} 以降にもう一度開いてください。`);
  }
  if (!res.ok) throw new Error(`GitHubから読み込めませんでした（${res.status}）`);
  return res.json();
}

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid);
  return el;
}

let toastTimer;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

function ago(iso) {
  const ts = new Date(iso).getTime();
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'たった今';
  if (s < 3600) return `${Math.floor(s / 60)}分前`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間前`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}日前`;
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

const isHttp = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

// Issue 本文から記事の情報を取り出す。プレビュー付け (Actions) がまだでもフォームの内容から読む。
function parseIssue(issue) {
  const body = issue.body || '';
  const m = /<!-- news-chain (.*?) -->/s.exec(body);
  if (m) {
    try {
      const d = JSON.parse(m[1]);
      if (isHttp(d.url)) {
        return { url: d.url, title: String(d.title || issue.title), description: String(d.description || ''), image: isHttp(d.image) ? d.image : '', site: String(d.site || hostOf(d.url)), note: String(d.note || '') };
      }
    } catch { /* 壊れていたらフォームの内容から読む */ }
  }
  const url = /https?:\/\/[^\s<>)"']+/.exec(body)?.[0];
  if (!url) return null;
  const note = (/### ひとこと\s+([\s\S]*)$/.exec(body)?.[1] || '').trim();
  return { url, title: hostOf(url) || issue.title, description: '', image: '', site: hostOf(url), note: note === '_No response_' ? '' : note };
}

function avatar(user) {
  return h('img', { class: 'avatar', src: `${user.avatar_url}&s=56`, alt: '', loading: 'lazy' });
}

async function loadDetails(issue, box) {
  box.replaceChildren(h('p', { class: 'muted' }, '読み込み中…'));
  try {
    const [reactions, comments] = await Promise.all([
      issue.reactions.total_count ? gh(`/issues/${issue.number}/reactions?per_page=100`) : [],
      issue.comments ? gh(`/issues/${issue.number}/comments?per_page=100`) : [],
    ]);
    const parts = [];
    if (reactions.length) {
      parts.push(h('h2', {}, 'リアクションした人'), h('ul', { class: 'list' }, REACTIONS
        .map(([key, emoji]) => [emoji, reactions.filter((r) => r.content === key).map((r) => r.user.login)])
        .filter(([, names]) => names.length)
        .map(([emoji, names]) => h('li', {}, `${emoji} ${names.join('、')}`))));
    }
    const human = comments.filter((c) => c.user.type !== 'Bot');
    if (human.length) {
      parts.push(h('h2', {}, `コメント ${human.length}`), h('ul', { class: 'list' }, human.map((c) => h('li', {},
        h('b', {}, c.user.login), h('span', { class: 'meta' }, ` ・ ${ago(c.created_at)}`),
        h('div', { class: 'note' }, c.body || '')))));
    }
    if (!parts.length) parts.push(h('p', { class: 'muted' }, 'まだ反応はありません。'));
    box.replaceChildren(...parts);
  } catch (e) {
    box.replaceChildren(h('p', { class: 'muted' }, e.message));
  }
}

function card(issue) {
  const a = parseIssue(issue);
  if (!a) return null;
  const img = a.image && h('img', { src: a.image, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
  if (img) img.addEventListener('error', () => img.remove());

  const counts = REACTIONS.filter(([key]) => issue.reactions[key]).map(([key, emoji]) => h('span', { class: 'chip' }, `${emoji} ${issue.reactions[key]}`));
  const details = h('div', { class: 'details', hidden: true });
  const hasActivity = issue.reactions.total_count + issue.comments > 0;

  return h('article', { class: 'card' },
    h('div', { class: 'byline' },
      h('span', { class: 'who' }, avatar(issue.user), h('b', {}, issue.user.login)),
      h('a', { href: issue.html_url, target: '_blank', rel: 'noopener' }, ago(issue.created_at))),
    a.note && h('p', { class: 'note' }, a.note),
    h('a', { class: 'link', href: a.url, target: '_blank', rel: 'noopener noreferrer' },
      img,
      h('div', { class: 'link-body' },
        h('div', { class: 'link-title' }, a.title),
        a.description && h('div', { class: 'link-desc' }, a.description),
        h('div', { class: 'link-site' }, a.site))),
    h('div', { class: 'chips' },
      counts.length ? counts : h('span', { class: 'chip none' }, 'まだリアクションなし'),
      h('span', { class: 'chip' }, `💬 ${issue.comments}`)),
    h('div', { class: 'actions' },
      h('a', { href: issue.html_url, target: '_blank', rel: 'noopener' }, 'GitHubで反応・コメントする ↗'),
      hasActivity && h('button', { class: 'textbtn', 'aria-expanded': 'false', onclick: (e) => {
        details.hidden = !details.hidden;
        e.currentTarget.setAttribute('aria-expanded', String(!details.hidden));
        e.currentTarget.textContent = details.hidden ? '誰が反応したか見る' : '閉じる';
        if (!details.hidden && !details.childElementCount) loadDetails(issue, details);
      } }, '誰が反応したか見る')),
    details);
}

// 他のアプリの共有メニューから開かれたとき (?title=&text=&url=) の中身を取り出す。
// アプリによってURLが url ではなく text に入ってくるので、両方から探す。
function takeShared() {
  const q = new URLSearchParams(location.search);
  if (!q.has('url') && !q.has('text') && !q.has('title')) return null;
  history.replaceState(null, '', location.pathname);
  const text = q.get('text') || '';
  const title = q.get('title') || '';
  const url = [q.get('url') || '', text, title].map((s) => /https?:\/\/[^\s<>"']+/i.exec(s)?.[0]).find(Boolean);
  if (!url) return { url: '', note: '' };
  // URLと記事タイトルを除いた残りがあれば、ひとことの下書きにする
  const rest = text.replace(url, '').trim();
  return { url, note: rest && rest !== title.trim() ? rest : '' };
}

function composer(shared) {
  const url = h('input', { class: 'field', type: 'url', inputmode: 'url', required: true, placeholder: '記事のURLを貼る', 'aria-label': '記事のURL', value: shared?.url || null });
  const note = h('textarea', { class: 'field', maxlength: 2000, placeholder: 'ひとこと（任意）— どこが気になった？', 'aria-label': 'ひとこと' }, shared?.note || '');
  if (shared) {
    setTimeout(() => {
      (shared.url ? note : url).focus();
      toast(shared.url ? '記事を受け取りました。ひとことを添えて「シェア」を押してください。' : '共有された内容にURLが見つかりませんでした。');
    });
  }
  return h('form', { class: 'card composer', onsubmit: (e) => {
    e.preventDefault();
    const q = new URLSearchParams({ template: 'news.yml', url: url.value.trim(), note: note.value });
    window.open(`${GH}/issues/new?${q}`, '_blank', 'noopener');
    url.value = '';
    note.value = '';
    toast('GitHubの画面で「Create」を押すと投稿されます。1分ほどでここに出ます。');
  } },
    url, note,
    h('div', { class: 'row' },
      h('span', { class: 'grow muted' }, 'GitHubの画面が開きます（要GitHubアカウント）'),
      h('button', { class: 'btn' }, 'シェア')));
}

async function main() {
  const list = h('div', {});
  const moreBtn = h('button', { class: 'btn ghost more', hidden: true }, 'もっと見る');
  const saved = localStorage.getItem('nc-user') || '';
  const who = h('input', { class: 'field', value: saved, placeholder: 'GitHubユーザー名で絞り込む（自分の投稿だけ見る）', 'aria-label': 'GitHubユーザー名で絞り込む', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  let page = 1;

  const load = async (reset) => {
    if (reset) { page = 1; list.replaceChildren(h('p', { class: 'empty' }, '読み込み中…')); }
    const creator = who.value.trim().replace(/^@/, '');
    localStorage.setItem('nc-user', creator);
    try {
      if (creator && !/^[a-z\d-]{1,39}$/i.test(creator)) throw new Error('GitHubユーザー名の形式が正しくありません。');
      const q = new URLSearchParams({ labels: 'news', state: 'open', per_page: PER_PAGE, page });
      if (creator) q.set('creator', creator);
      const issues = await gh(`/issues?${q}`);
      if (reset) list.replaceChildren();
      const cards = issues.filter((i) => !i.pull_request).map(card).filter(Boolean);
      list.append(...cards);
      if (reset && !cards.length) list.append(h('p', { class: 'empty' }, creator ? `${creator} さんの投稿はまだありません。` : 'まだ投稿がありません。気になった記事のURLを貼ってシェアしてみましょう。'));
      moreBtn.hidden = issues.length < PER_PAGE;
      page += 1;
    } catch (e) {
      if (reset) list.replaceChildren(h('p', { class: 'empty' }, e.message));
      else toast(e.message);
    }
  };
  moreBtn.addEventListener('click', () => load(false));

  app.replaceChildren(
    h('header', { class: 'topbar' }, h('div', { class: 'topbar-inner' },
      h('div', { class: 'brand' }, h('b', {}, 'ニュースチェーン'), h('span', {}, h('a', { href: `${GH}/issues`, target: '_blank', rel: 'noopener' }, 'GitHubで見る ↗'))),
      h('nav', { class: 'tabs' }, h('a', { href: '#', class: 'on', onclick: (e) => { e.preventDefault(); load(true); } }, 'フィード（押すと更新）')))),
    h('main', {},
      composer(takeShared()),
      h('form', { class: 'filter', onsubmit: (e) => { e.preventDefault(); load(true); } },
        who, h('button', { class: 'btn ghost' }, '絞り込む')),
      list, moreBtn));
  await load(true);
}

main();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
