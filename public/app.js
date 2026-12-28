'use strict';

const EMOJI = [['👍', 'いいね'], ['💡', 'なるほど'], ['😮', '驚き'], ['🤔', '疑問'], ['😂', '笑った'], ['😢', '悲しい']];
const app = document.getElementById('app');
let me = null;
let unread = 0;

// ---------- 共通 ----------

async function api(path, body, method) {
  const res = await fetch(path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'エラーが発生しました');
  return data;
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
  toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
}

// ボタン連打を防ぎつつ、失敗したらメッセージを出す
function guard(fn) {
  return async (ev) => {
    ev.preventDefault();
    const btn = ev.submitter || ev.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    try { await fn(ev); } catch (e) { toast(e.message); } finally { btn.disabled = false; }
  };
}

function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'たった今';
  if (s < 3600) return `${Math.floor(s / 60)}分前`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間前`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}日前`;
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('コピーしました');
  } catch {
    window.prompt('コピーしてください', text);
  }
}

// ---------- 既読の記録 ----------

const seenQueue = new Set();
let seenTimer;
const seenObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    seenObserver.unobserve(e.target);
    seenQueue.add(Number(e.target.dataset.id));
  }
  clearTimeout(seenTimer);
  seenTimer = setTimeout(() => {
    const ids = [...seenQueue];
    seenQueue.clear();
    if (ids.length) api('/api/seen', { ids }).catch(() => {});
  }, 800);
}, { threshold: 0.6 });

// ---------- 投稿カード ----------

function linkCard(p, href) {
  const img = p.image && h('img', { src: p.image, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
  if (img) img.addEventListener('error', () => img.remove());
  return h('a', { class: 'link', href, target: href ? '_blank' : null, rel: 'noopener' },
    img,
    h('div', { class: 'link-body' },
      h('div', { class: 'link-title' }, p.title),
      p.description && h('div', { class: 'link-desc' }, p.description),
      h('div', { class: 'link-site' }, p.site)));
}

function card(p, opts = {}) {
  const el = h('article', { class: 'card', 'data-id': p.id });
  const redraw = (np) => el.replaceWith(card(np, opts));
  const name = (c) => (c.id === me.id ? 'あなた' : c.name);

  if (p.chain.length > 1) el.append(h('div', { class: 'chain' }, '🔁 ' + p.chain.map(name).join(' → ')));
  el.append(h('div', { class: 'byline' },
    h('b', {}, p.is_mine ? `${p.author.name}（あなた）` : p.author.name),
    opts.detail ? h('span', {}, ago(p.created_at)) : h('a', { href: `#/p/${p.id}` }, ago(p.created_at))));
  if (p.note) el.append(h('p', { class: 'note' }, p.note));
  el.append(linkCard(p, `/go/${p.id}`));

  el.append(h('div', { class: 'reacts' }, EMOJI.map(([emoji, label]) => {
    const n = p.reactions[emoji] || 0;
    const on = p.my_reactions.includes(emoji);
    return h('button', {
      class: on ? 'on' : '', title: label, 'aria-label': `${label} ${n}件`, 'aria-pressed': String(on),
      onclick: guard(async () => redraw((await api(`/api/posts/${p.id}/react`, { emoji })).post)),
    }, emoji, n ? h('span', {}, String(n)) : null);
  })));

  const actions = h('div', { class: 'actions' });
  if (!opts.detail) actions.append(h('a', { href: `#/p/${p.id}` }, `💬 コメント ${p.comment_count}`));
  if (p.can_reshare) {
    actions.append(h('button', { class: 'textbtn', onclick: () => reshareDialog(p) }, `🔁 自分の知人にも回す${p.reshare_count ? ` ${p.reshare_count}` : ''}`));
  } else if (p.reshare_count) {
    actions.append(h('span', {}, `🔁 ${p.reshare_count}人が回した`));
  }
  if (p.is_mine) {
    if (opts.detail) {
      actions.append(h('button', { class: 'textbtn', onclick: guard(async () => {
        if (!window.confirm('この投稿を削除しますか？')) return;
        await api(`/api/posts/${p.id}`, null, 'DELETE');
        location.hash = '#/';
      }) }, '削除'));
    }
    actions.append(h('span', { class: 'stats' }, `既読 ${p.seen_count}・開いた ${p.click_count}`));
  }
  el.append(actions);

  if (!p.is_mine) seenObserver.observe(el);
  return el;
}

function reshareDialog(p) {
  const note = h('textarea', { class: 'field', maxlength: 500, placeholder: 'ひとこと（任意）' });
  const dlg = h('dialog', {},
    h('h3', {}, '自分の知人にも回す'),
    h('p', { class: 'muted' }, `「${p.title}」があなたの知人のフィードに届きます。`),
    h('form', { onsubmit: guard(async () => {
      const { post } = await api(`/api/posts/${p.id}/reshare`, { note: note.value });
      dlg.close();
      toast('知人に回しました');
      location.hash = `#/p/${post.id}`;
    }) },
      note,
      h('div', { class: 'row' },
        h('button', { class: 'btn ghost', type: 'button', onclick: () => dlg.close() }, 'やめる'),
        h('button', { class: 'btn' }, '回す'))));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// ---------- 画面 ----------

function shell(tab, ...content) {
  const tabs = [['#/', 'feed', 'フィード'], ['#/activity', 'activity', '反応'], ['#/people', 'people', '知人']];
  app.replaceChildren(
    h('header', { class: 'topbar' }, h('div', { class: 'topbar-inner' },
      h('div', { class: 'brand' }, h('b', {}, 'ニュースチェーン'), h('span', {}, me.name)),
      h('nav', { class: 'tabs' }, tabs.map(([href, key, label]) =>
        h('a', { href, class: key === tab ? 'on' : '' }, label, key === 'activity' && unread ? h('span', { class: 'badge' }, String(unread)) : null))))),
    h('main', {}, content));
}

async function feedView() {
  const list = h('div', {});
  const moreBtn = h('button', { class: 'btn ghost more', hidden: true }, 'もっと見る');
  let last = null;
  const load = async () => {
    const data = await api('/api/feed' + (last ? `?before=${last}` : ''));
    if (!last && !data.posts.length) list.append(h('p', { class: 'empty' }, 'まだ投稿がありません。気になった記事のURLを貼ってシェアしてみましょう。'));
    for (const p of data.posts) list.append(card(p));
    if (data.posts.length) last = data.posts[data.posts.length - 1].id;
    moreBtn.hidden = !data.more;
  };
  moreBtn.addEventListener('click', guard(load));

  // 投稿フォーム
  const urlInput = h('input', { class: 'field', type: 'url', inputmode: 'url', required: true, placeholder: '記事のURLを貼る', 'aria-label': '記事のURL' });
  const note = h('textarea', { class: 'field', maxlength: 500, placeholder: 'ひとこと（任意）— どこが気になった？', 'aria-label': 'ひとこと' });
  const preview = h('div', {});
  let previewTimer;
  urlInput.addEventListener('input', () => {
    clearTimeout(previewTimer);
    const value = urlInput.value.trim();
    preview.replaceChildren();
    if (!/^https?:\/\/\S+\.\S+/.test(value)) return;
    previewTimer = setTimeout(async () => {
      preview.replaceChildren(h('p', { class: 'muted' }, '記事を確認中…'));
      try {
        const meta = await api('/api/preview?url=' + encodeURIComponent(value));
        if (urlInput.value.trim() === value) preview.replaceChildren(linkCard(meta, null));
      } catch (e) {
        if (urlInput.value.trim() !== value) return;
        preview.replaceChildren(
          h('p', { class: 'muted' }, 'このサイトはプレビューを取得できませんでした。タイトルを入れておくと知人に伝わりやすくなります。'),
          h('input', { class: 'field', id: 'manual-title', maxlength: 300, placeholder: '記事のタイトル（任意）', 'aria-label': '記事のタイトル' }));
      }
    }, 500);
  });
  const composer = h('form', { class: 'card composer', onsubmit: guard(async () => {
    const { post } = await api('/api/posts', { url: urlInput.value.trim(), note: note.value, title: preview.querySelector('#manual-title')?.value });
    urlInput.value = '';
    note.value = '';
    preview.replaceChildren();
    list.querySelector('.empty')?.remove();
    list.prepend(card(post));
    toast('シェアしました');
  }) },
    urlInput, preview, note,
    h('div', { class: 'row' }, h('span', { class: 'grow muted' }, 'あなたの知人のフィードに届きます'), h('button', { class: 'btn' }, 'シェア')));

  shell('feed', composer, list, moreBtn);
  await load();
}

function treeNode(n, currentId) {
  const stats = [`反応 ${n.reactions}`, `コメント ${n.comments}`];
  if (n.seen != null) stats.push(`既読 ${n.seen}`, `開いた ${n.clicked}`);
  return h('li', {},
    h('div', { class: n.id === currentId ? 'here' : '' },
      h('b', { class: n.mine ? 'me' : '' }, n.mine ? 'あなた' : n.author),
      h('span', { class: 'muted' }, n.deleted ? ' （削除済み）' : ` ・ ${ago(n.created_at)}`),
      n.note && h('div', { class: 'quote' }, n.note),
      !n.deleted && h('div', { class: 'muted' }, stats.join('・'))),
    n.children.length ? h('ul', {}, n.children.map((c) => treeNode(c, currentId))) : null);
}

async function postView(id) {
  const data = await api(`/api/posts/${id}`);
  const p = data.post;
  const parts = [h('p', {}, h('a', { href: '#/', class: 'muted' }, '← フィードに戻る')), card(p, { detail: true })];

  if (data.reactors.length) {
    const byEmoji = new Map();
    for (const r of data.reactors) byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) || []), r.name]);
    parts.push(h('h2', {}, 'リアクションした人'),
      h('div', { class: 'card' }, h('ul', { class: 'list' }, [...byEmoji].map(([emoji, names]) => h('li', {}, `${emoji} ${names.join('、')}`)))));
  }

  if (data.readers) {
    parts.push(h('h2', {}, `読んだ人（既読 ${data.readers.length}・開いた ${data.readers.filter((r) => r.clicked_at).length}）`),
      h('div', { class: 'card' }, data.readers.length
        ? h('ul', { class: 'list' }, data.readers.map((r) => h('li', {},
          h('b', {}, r.name),
          h('span', { class: 'meta' }, r.clicked_at ? ` ・ 記事を開いた（${ago(r.clicked_at)}）` : ` ・ フィードで見た（${ago(r.seen_at)}）`))))
        : h('p', { class: 'muted' }, 'まだ誰も見ていません。')));
  }

  if (data.tree) {
    parts.push(h('h2', {}, '広がり方（チェーン）'), h('div', { class: 'card' }, h('ul', { class: 'tree' }, treeNode(data.tree, p.id))));
  }

  const body = h('textarea', { class: 'field', maxlength: 1000, required: true, placeholder: '感想を書く', 'aria-label': 'コメント' });
  parts.push(h('h2', {}, `コメント ${data.comments.length}`),
    h('div', { class: 'card' },
      data.comments.length ? h('ul', { class: 'list' }, data.comments.map((c) => h('li', {},
        h('b', {}, c.mine ? `${c.name}（あなた）` : c.name), h('span', { class: 'meta' }, ` ・ ${ago(c.created_at)}`),
        h('div', { class: 'note' }, c.body)))) : null,
      h('form', { onsubmit: guard(async () => {
        await api(`/api/posts/${id}/comments`, { body: body.value });
        await postView(id);
      }) }, body, h('div', { class: 'row' }, h('span', { class: 'grow' }), h('button', { class: 'btn' }, 'コメントする')))));

  shell('', parts);
}

async function activityView() {
  const { items } = await api('/api/activity');
  unread = 0;
  const text = (a) => ({
    react: `${a.name}さんが ${a.detail} とリアクション`,
    comment: `${a.name}さんがコメント`,
    click: `${a.name}さんが記事を開きました`,
    reshare: `${a.name}さんが自分の知人に回しました`,
  }[a.type]);
  shell('activity',
    h('p', { class: 'muted' }, 'あなたがシェアした記事への反応です。'),
    items.length
      ? h('div', { class: 'card' }, h('ul', { class: 'list' }, items.map((a) => h('li', { class: a.unread ? 'unread' : '' },
        h('a', { href: `#/p/${a.post_id}` },
          h('div', {}, text(a)),
          (a.type === 'comment' || a.type === 'reshare') && a.detail ? h('div', { class: 'quote' }, a.detail) : null,
          h('div', { class: 'meta' }, `${a.title} ・ ${ago(a.at)}`))))))
      : h('p', { class: 'empty' }, 'まだ反応はありません。'));
}

async function peopleView() {
  const data = await api('/api/people');
  const inviteUrl = () => `${location.origin}/i/${data.invite_code}`;
  const urlBox = h('input', { class: 'field code', readonly: true, value: inviteUrl(), 'aria-label': '招待リンク', onfocus: (e) => e.target.select() });
  shell('people',
    h('h2', {}, '知人を招待する'),
    h('div', { class: 'card' },
      h('p', { class: 'muted' }, 'このリンクを知人に送ると、名前を入れるだけで参加でき、あなたとつながります。すでに参加している人が開いた場合もつながります。'),
      urlBox,
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => copy(inviteUrl()) }, 'リンクをコピー'),
        h('button', { class: 'btn ghost', onclick: guard(async () => {
          if (!window.confirm('今の招待リンクを無効にして、新しいリンクを作りますか？')) return;
          data.invite_code = (await api('/api/invite/regenerate', {})).invite_code;
          urlBox.value = inviteUrl();
          toast('新しい招待リンクにしました');
        }) }, 'リンクを作り直す'))),
    h('h2', {}, `つながっている知人 ${data.connections.length}人`),
    h('div', { class: 'card' }, data.connections.length
      ? h('ul', { class: 'list' }, data.connections.map((c) => h('li', {}, c.name)))
      : h('p', { class: 'muted' }, 'まだ誰ともつながっていません。上の招待リンクを送ってみましょう。')),
    h('h2', {}, '別の端末でも使う'),
    h('div', { class: 'card' },
      h('p', { class: 'muted' }, 'スマホやPCなど、別の端末で同じアカウントを使うためのリンクです。10分間・1回だけ有効です。他の人には渡さないでください。'),
      h('button', { class: 'btn ghost', onclick: guard(async () => copy(`${location.origin}/l/${(await api('/api/login-code', {})).code}`)) }, 'ログイン用リンクをコピー')));
}

function centered(...content) {
  app.replaceChildren(h('div', { class: 'center' }, content));
}

async function joinView(code) {
  const inv = await api(`/api/invite/${encodeURIComponent(code)}`);
  if (me) {
    history.replaceState(null, '', '/');
    if (inv.valid && inv.inviter) {
      const { name } = await api('/api/connect', { code });
      toast(`${name}さんとつながりました`);
    }
    return route();
  }
  if (!inv.valid) return centered(h('h1', {}, '招待リンクが無効です'), h('p', {}, 'リンクが作り直された可能性があります。招待してくれた人に新しいリンクをもらってください。'));
  const name = h('input', { class: 'field', required: true, maxlength: 30, placeholder: '表示する名前（知人にわかる名前で）', 'aria-label': '名前', autocomplete: 'nickname' });
  centered(
    h('h1', {}, 'ニュースチェーン'),
    h('p', {}, inv.inviter ? `${inv.inviter}さんからの招待です。記事をシェアして、知人どうしで反応を見せ合う場所です。` : '最初のユーザーとして登録します。'),
    h('form', { onsubmit: guard(async () => {
      me = (await api('/api/join', { code, name: name.value })).user;
      history.replaceState(null, '', '/');
      await route();
    }) }, name, h('button', { class: 'btn' }, '参加する')));
  name.focus();
}

async function route() {
  try {
    const invite = /^\/i\/([\w-]+)$/.exec(location.pathname);
    if (invite) return await joinView(invite[1]);
    if (!me) return centered(h('h1', {}, 'ニュースチェーン'), h('p', {}, '参加するには、知人から届いた招待リンクを開いてください。'));
    const hash = location.hash || '#/';
    const post = /^#\/p\/(\d+)$/.exec(hash);
    window.scrollTo(0, 0);
    if (post) await postView(post[1]);
    else if (hash === '#/activity') await activityView();
    else if (hash === '#/people') await peopleView();
    else await feedView();
  } catch (e) {
    if (me) shell('', h('p', { class: 'empty' }, e.message), h('p', { class: 'empty' }, h('a', { href: '#/' }, 'フィードに戻る')));
    else centered(h('h1', {}, 'エラー'), h('p', {}, e.message));
  }
}

async function boot() {
  const data = await api('/api/me');
  me = data.user;
  unread = data.unread || 0;
  await route();
}

window.addEventListener('hashchange', async () => {
  if (me) unread = (await api('/api/me').catch(() => ({}))).unread || 0;
  route();
});
boot().catch((e) => centered(h('h1', {}, '読み込めませんでした'), h('p', {}, e.message)));
