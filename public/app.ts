import type { ApiError, ApiResponseFor, ClientType, ConnectionInput, HubMeta, HubState, HubTorrent, PublicConnection, SessionInfo } from '../src/types';

declare global {
  interface Window {
    thStats: { polls: number; changed: number; removed: number; renderMs: number; full?: boolean };
  }
}

interface Controls {
  '#loginPassword': HTMLInputElement;
  '#search': HTMLInputElement;
  '#selectAll': HTMLInputElement;
  '#deleteData': HTMLInputElement;
  '#fileInput': HTMLInputElement;
  '#addTags': HTMLInputElement;
  '#addPaused': HTMLInputElement;
  '#addSequential': HTMLInputElement;
  '#addSkipCheck': HTMLInputElement;
  '#addFirstLast': HTMLInputElement;
  '#magnets': HTMLTextAreaElement;
  '#stateFilter': HTMLSelectElement;
  '#labelFilter': HTMLSelectElement;
  '#trackerFilter': HTMLSelectElement;
  '#sortBy': HTMLSelectElement;
  '#removeDialog': HTMLDialogElement;
  '#addDialog': HTMLDialogElement;
  '#connDialog': HTMLDialogElement;
  '#connEdit': HTMLDialogElement;
  '#connForm': HTMLFormElement;
  '#loginForm': HTMLFormElement;
  '#addForm': HTMLFormElement;
  '#addSubmit': HTMLButtonElement;
  '#connSave': HTMLButtonElement;
  '#connDelete': HTMLButtonElement;
  '.path': HTMLInputElement;
  '.cat': HTMLInputElement;
  'input[type=checkbox]': HTMLInputElement;
}
interface ConnectionFields {
  type: HTMLSelectElement;
  paths: HTMLTextAreaElement;
  name: HTMLInputElement;
  url: HTMLInputElement;
  username: HTMLInputElement;
  password: HTMLInputElement;
  clearPassword: HTMLInputElement;
  color: HTMLInputElement;
  group: HTMLInputElement;
  timeoutMs: HTMLInputElement;
  rpcPath: HTMLInputElement;
  fullSyncMs: HTMLInputElement;
  daemonHost: HTMLInputElement;
}
interface RowRefs {
  cb: HTMLInputElement;
  name: HTMLElement;
  badge: HTMLElement;
  state: HTMLElement;
  pct: HTMLElement;
  lbl: HTMLElement;
  bar: HTMLElement;
  fill: HTMLElement;
  size: HTMLElement;
  dl: HTMLElement;
  ul: HTMLElement;
  eta: HTMLElement;
  ratio: HTMLElement;
  details: HTMLElement;
}
type TorrentRow = HTMLDivElement & { refs: RowRefs; cache: Record<string, unknown> };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function eventTarget(event: Event): HTMLElement {
  if (!(event.target instanceof HTMLElement)) throw new Error('Expected an HTML event target');
  return event.target;
}

(() => {
  function $<S extends string>(s: S, r: ParentNode = document): S extends keyof Controls ? Controls[S] : HTMLElement {
    const el = r.querySelector(s);
    if (!el) throw new Error(`Missing UI element: ${s}`);
    return el as S extends keyof Controls ? Controls[S] : HTMLElement;
  }
  const $$ = (s: string, r: ParentNode = document) => [...r.querySelectorAll<HTMLElement>(s)];
  const POLL_MS = 2000;
  // Theme-aware defaults; see --inst-1..8 in style.css.
  const PALETTE = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `var(--inst-${n})`);
  const STATES = [
    ['all', 'All'], ['active', 'Active'], ['downloading', 'Downloading'], ['seeding', 'Seeding'],
    ['completed', 'Completed'], ['paused', 'Paused'], ['queued', 'Queued'], ['checking', 'Checking'],
    ['metadata', 'Fetching metadata'], ['error', 'Error'],
  ];
  const STATE_LABEL: Record<string, string> = { downloading: 'Downloading', seeding: 'Seeding', completed: 'Completed', paused: 'Paused', queued: 'Queued', checking: 'Checking', metadata: 'Metadata', moving: 'Moving', error: 'Error', unknown: 'Unknown' };

  // ---------- persisted UI prefs ----------
  const store = {
    get<T>(k: string, d: T): T { try { const v = localStorage.getItem('th.' + k); return v === null ? d : JSON.parse(v) as T; } catch { return d; } },
    set(k: string, v: unknown) { try { localStorage.setItem('th.' + k, JSON.stringify(v)); } catch { /* ignore */ } },
  };

  const ui = {
    search: '',
    state: store.get<string>('state', 'all'),
    label: store.get<string>('label', ''),     // '' = any, NONE = no label
    tracker: store.get<string>('tracker', ''), // '' = any, NONE = no tracker
    sortBy: store.get<keyof HubTorrent>('sortBy', 'addedAt'),
    sortDir: store.get<string>('sortDir', 'desc'),
    tab: (location.hash.match(/^#tab=([\w~-]+)/) || [])[1] || store.get('tab', 'all'),
    excluded: new Set(store.get<string[]>('excluded', [])), // instances hidden from the merged "All" tab
    selected: new Set<string>(),
    open: new Set<string>(),
    lastIndex: -1,
  };
  let data: Pick<HubState, 'instances' | 'torrents'> = { instances: [], torrents: [] };
  let visible: HubTorrent[] = [];
  let colors: Record<string, string> = {};
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingMagnet: string | null = null;
  const rows = new Map<string, TorrentRow>();
  const metaCache = new Map<string, { at: number; data: HubMeta | null }>(); // instanceId -> { at, data }

  // ---------- tabs model ----------
  /**
   * Tabs: All, then one tab per group (connections sharing a "Tab group"), then one per instance.
   * Group tabs aggregate their members; the members keep their own tabs too.
   */
  interface View { id: string; kind: 'all' | 'group' | 'inst'; name: string; members: HubState['instances'] }
  const groupId = (name: string) => '~' + name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  function views(): View[] {
    const groups = new Map<string, View>();
    for (const inst of data.instances) {
      if (!inst.group) continue;
      const id = groupId(inst.group);
      if (!groups.has(id)) groups.set(id, { id, kind: 'group', name: inst.group, members: [] });
      groups.get(id)!.members.push(inst);
    }
    return [
      { id: 'all', kind: 'all', name: 'All', members: data.instances.filter((i) => !ui.excluded.has(i.id)) },
      ...groups.values(),
      ...data.instances.map((i): View => ({ id: i.id, kind: 'inst', name: i.name, members: [i] })),
    ];
  }
  let current: View = { id: 'all', kind: 'all', name: 'All', members: [] };
  let shown = new Set<string>();
  /** Recompute the current tab and which instances it shows; call after data, tab or "Show in All" changes. */
  function syncView() {
    const all = views();
    const found = all.find((v) => v.id === ui.tab);
    if (!found && data.instances.length) ui.tab = 'all'; // tab's instance or group is gone
    current = found || all[0];
    shown = new Set(current.members.map((m) => m.id));
    return all;
  }
  /** Which instances the current tab shows. */
  const inView = (id: string) => shown.has(id);

  // ---------- formatting ----------
  const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  function bytes(n: number) {
    if (!n || n < 0) return '0 B';
    const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), UNITS.length - 1);
    const v = n / 1024 ** i;
    return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${UNITS[i]}`;
  }
  const speed = (n: number) => (n > 0 ? bytes(n) + '/s' : '');
  function eta(s: number | null) {
    if (s == null || s < 0) return '';
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    const d = Math.floor(s / 86400);
    return d > 365 ? '∞' : `${d}d ${Math.floor((s % 86400) / 3600)}h`;
  }
  const pct = (p: number) => `${(Math.floor((p || 0) * 1000) / 10).toFixed(p >= 1 ? 0 : 1)}%`;
  const date = (t: number) => (t ? new Date(t * 1000).toLocaleString() : '–');

  // ---------- API ----------
  /** api(path) = GET; api(path, body) = POST; api(path, body, 'PUT'|'DELETE'). */
  async function api<const P extends string, T = ApiResponseFor<P>>(path: P, body?: unknown, method?: string): Promise<T> {
    const opts: RequestInit = body === undefined && !method
      ? { headers: {} }
      : { method: method || 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub': '1' }, body: JSON.stringify(body ?? {}) };
    opts.credentials = 'same-origin';
    const res = await fetch(path, opts);
    const json: unknown = await res.json();
    const error = json as Partial<ApiError>;
    if (res.status === 401 && path !== '/api/login') { needLogin(error.loginUrl); throw new Error('not authenticated'); }
    if (!res.ok) throw new Error(error.error || `HTTP ${res.status}`);
    return json as T;
  }

  function toast(msg: string, bad = false) {
    const el = document.createElement('div');
    el.className = 'toast' + (bad ? ' bad' : '');
    el.textContent = msg;
    $('#toasts').append(el);
    setTimeout(() => el.remove(), bad ? 7000 : 3500);
  }

  // ---------- auth ----------
  let session: SessionInfo = { mode: 'none', admin: true, canLogout: false, authenticated: false, user: null, loginUrl: null };

  /** Not signed in: OIDC goes to Authentik, password shows the form, proxy explains. */
  function needLogin(loginUrl?: string | null) {
    clearTimeout(pollTimer);
    if (session.mode === 'oidc' || loginUrl) {
      if (pendingMagnet) { try { sessionStorage.setItem('th.magnet', pendingMagnet); } catch { /* ignore */ } }
      location.href = `${loginUrl || '/auth/login'}?return=${encodeURIComponent(location.pathname + location.hash)}`;
      return;
    }
    showLogin();
  }

  function showLogin() {
    clearTimeout(pollTimer);
    $('#app').hidden = true;
    $('#login').hidden = false;
    const proxy = session.mode === 'proxy';
    $('#loginPassword').hidden = proxy;
    $('#loginSubmit').hidden = proxy;
    $('#loginInfo').hidden = !proxy;
    $('#loginInfo').textContent = proxy ? 'Not signed in. Open ItsyBitsy through your Authentik-protected address.' : '';
    if (!proxy) $('#loginPassword').focus();
  }

  function showApp() {
    $('#login').hidden = true;
    $('#app').hidden = false;
    $('#logoutItem').hidden = !session.canLogout;
    $('#connectionsItem').hidden = !session.admin;
    $('#menuUser').hidden = !session.user || session.mode === 'none';
    $('#menuUser').innerHTML = session.user ? `Signed in as <b>${esc(session.user)}</b>${session.admin ? ' · admin' : ''}` : '';
    poll();
    if (pendingMagnet) {
      const magnet = pendingMagnet;
      pendingMagnet = null;
      const wait = () => (data.instances.length ? openAdd({ magnets: magnet }) : setTimeout(wait, 200));
      wait();
    }
  }

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#loginError').textContent = '';
    try {
      await api('/api/login', { password: $('#loginPassword').value });
      $('#loginPassword').value = '';
      session = await api('/api/session');
      showApp();
    } catch (err) {
      $('#loginError').textContent = errorMessage(err);
    }
  });

  // ---------- polling ----------
  let cursor: string | null = null;
  const torrentMap = new Map<string, HubTorrent>();
  // Exposed for debugging/benchmarks: how much the last poll changed and how long rendering took.
  window.thStats = { polls: 0, changed: 0, removed: 0, renderMs: 0 };

  async function poll() {
    clearTimeout(pollTimer);
    if (document.hidden) return;
    try {
      // Changes-only: send our cursor, get back just the torrents that changed since then.
      const res = await api(`/api/state${cursor ? `?since=${encodeURIComponent(cursor)}` : ''}`);
      if (res.full) torrentMap.clear();
      for (const t of res.torrents) torrentMap.set(t.id, t);
      for (const id of res.removed) torrentMap.delete(id);
      cursor = res.cursor;
      const listChanged = res.full || res.torrents.length > 0 || res.removed.length > 0;
      data = { instances: res.instances, torrents: listChanged ? [...torrentMap.values()] : data.torrents };
      const t0 = performance.now();
      render(listChanged);
      Object.assign(window.thStats, { polls: window.thStats.polls + 1, changed: res.torrents.length, removed: res.removed.length, full: res.full, renderMs: performance.now() - t0 });
    } catch (e) {
      if (errorMessage(e) === 'not authenticated') return;
      $('#totals').textContent = 'Hub unreachable – retrying…';
    }
    pollTimer = setTimeout(poll, POLL_MS);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#app').hidden) poll(); });

  // ---------- rendering ----------
  function render(listChanged = true) {
    colors = {};
    data.instances.forEach((inst, i) => { colors[inst.id] = inst.color || PALETTE[i % PALETTE.length]; });
    const all = syncView();
    renderTotals();
    renderTabs(all);
    renderTabInfo();
    if (listChanged) {
      renderStateFilter();
      renderFacet('label');
      renderFacet('tracker');
      renderList();
    }
  }

  function renderTotals() {
    let dl = 0, ul = 0;
    const shown = data.instances.filter((i) => inView(i.id));
    for (const i of shown) { dl += i.dlSpeed; ul += i.ulSpeed; }
    const online = shown.filter((i) => i.online).length;
    const count = data.torrents.filter((t) => inView(t.instance)).length;
    const el = $('#totals');
    el.innerHTML = '';
    const mk = (cls: string, txt: string) => { const s = document.createElement('span'); s.className = cls; s.textContent = txt; el.append(s); };
    mk('dl', `↓ ${bytes(dl)}/s`);
    mk('ul', `↑ ${bytes(ul)}/s`);
    mk('', `${count} torrents · ${online}/${shown.length} online`);
    document.title = `↓ ${bytes(dl)}/s ↑ ${bytes(ul)}/s · ItsyBitsy`;
  }

  // ---------- tabs ----------
  function tabEl(id: string, kind: View['kind']) {
    const tab = document.createElement('button');
    tab.className = `tab ${kind}`;
    tab.dataset.id = id;
    tab.setAttribute('role', 'tab');
    tab.innerHTML = '<span class="dot"></span><span class="title"><span class="n"></span><small class="t"></small></span><span class="sub"></span>';
    if (id === 'all') {
      const gear = document.createElement('span');
      gear.className = 'gear';
      gear.textContent = '⚙';
      gear.title = 'Choose which instances appear in All';
      gear.addEventListener('click', (e) => { e.stopPropagation(); toggleMergePop(); });
      tab.append(gear);
    }
    tab.addEventListener('click', () => switchTab(id));
    return tab;
  }

  function renderTabs(all: View[]) {
    const nav = $('#tabs');
    const existing = new Map($$('.tab', nav).map((t) => [`${t.dataset.kind}:${t.dataset.id}`, t]));
    all.forEach((view, idx) => {
      const { id, kind } = view;
      const key = `${kind}:${id}`;
      let tab = existing.get(key);
      if (!tab) { tab = tabEl(id, kind); tab.dataset.kind = kind; }
      existing.delete(key);
      if (nav.children[idx] !== tab) nav.insertBefore(tab, nav.children[idx] || null);
      tab.classList.toggle('active', ui.tab === id);
      tab.setAttribute('aria-selected', String(ui.tab === id));
      if (id === 'all') {
        const inc = data.instances.filter((i) => !ui.excluded.has(i.id));
        let dl = 0, ul = 0, n = 0;
        inc.forEach((i) => { dl += i.dlSpeed; ul += i.ulSpeed; n += i.count; });
        $('.n', tab).textContent = 'All';
        $('.t', tab).textContent = ui.excluded.size ? `${inc.length}/${data.instances.length}` : '';
        $('.sub', tab).textContent = `↓ ${bytes(dl)}/s  ↑ ${bytes(ul)}/s · ${n}`;
        return;
      }
      if (kind === 'group') {
        const ms = view.members;
        const online = ms.filter((m) => m.online);
        let dl = 0, ul = 0, n = 0;
        online.forEach((m) => { dl += m.dlSpeed; ul += m.ulSpeed; n += m.count; });
        const cs = ms.map((m) => colors[m.id]);
        tab.style.setProperty('--c', cs[0]);
        $('.dot', tab).style.background = cs.length > 1 ? `conic-gradient(${[...cs, cs[0]].join(', ')})` : cs[0];
        tab.classList.toggle('offline', !online.length);
        tab.classList.toggle('excluded', ms.every((m) => ui.excluded.has(m.id)));
        $('.n', tab).textContent = view.name;
        $('.t', tab).textContent = `${ms.length} client${ms.length === 1 ? '' : 's'}`;
        const off = ms.length - online.length;
        $('.sub', tab).textContent = online.length
          ? `↓ ${bytes(dl)}/s  ↑ ${bytes(ul)}/s · ${n}${off ? ` · ${off} offline` : ''}`
          : 'offline';
        tab.title = `${view.name}: ${ms.map((m) => m.name).join(', ')}`;
        return;
      }
      const inst = data.instances.find((i) => i.id === id)!;
      tab.style.setProperty('--c', colors[id]);
      tab.classList.toggle('offline', !inst.online);
      tab.classList.toggle('excluded', ui.excluded.has(id));
      $('.n', tab).textContent = inst.name;
      $('.t', tab).textContent = inst.type;
      $('.sub', tab).textContent = inst.online ? `↓ ${bytes(inst.dlSpeed)}/s  ↑ ${bytes(inst.ulSpeed)}/s · ${inst.count}` : inst.error;
      tab.title = `${inst.name}${ui.excluded.has(id) ? ' (hidden from All)' : ''}`;
    });
    existing.forEach((t) => t.remove());
  }

  function switchTab(id: string) {
    if (ui.tab === id) return;
    ui.tab = id;
    ui.selected.clear();
    store.set('tab', id);
    history.replaceState(null, '', id === 'all' ? location.pathname : `#tab=${id}`);
    render();
    $('#tabs .tab.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }

  function toggleMergePop() {
    const pop = $('#mergePop');
    pop.hidden = !pop.hidden;
    if (pop.hidden) return;
    const list = $('#mergeList');
    list.innerHTML = '';
    data.instances.forEach((inst) => {
      const lab = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !ui.excluded.has(inst.id);
      cb.addEventListener('change', () => {
        cb.checked ? ui.excluded.delete(inst.id) : ui.excluded.add(inst.id);
        store.set('excluded', [...ui.excluded]);
        render();
      });
      const sw = document.createElement('span');
      sw.className = 'sw';
      sw.style.background = colors[inst.id];
      const name = document.createElement('span');
      name.textContent = `${inst.name} (${inst.type})`;
      lab.append(cb, sw, name);
      list.append(lab);
    });
  }
  document.addEventListener('click', (e) => {
    const pop = $('#mergePop');
    if (!pop.hidden && !eventTarget(e).closest('#mergePop, .gear')) pop.hidden = true;
  });

  async function loadMeta(id: string, fresh = false) {
    const c = metaCache.get(id);
    if (!fresh && c?.data && Date.now() - c.at < 60000) return c.data;
    const m = await api(`/api/meta?instance=${encodeURIComponent(id)}${fresh ? '&fresh' : ''}`);
    metaCache.set(id, { at: Date.now(), data: m });
    return m;
  }

  const loadingTabInfo = new Set<string>();
  /** Default folder / free space for an instance, refreshed about once a minute while its tab is open. */
  function tabMeta(inst: HubState['instances'][number]) {
    const cached = metaCache.get(inst.id);
    if (inst.online && (!cached || Date.now() - cached.at > 60000) && !loadingTabInfo.has(inst.id)) {
      loadingTabInfo.add(inst.id);
      loadMeta(inst.id).catch(() => metaCache.set(inst.id, { at: Date.now(), data: null }))
        .finally(() => { loadingTabInfo.delete(inst.id); renderTabInfo(); });
    }
    return cached && cached.data;
  }

  function renderTabInfo() {
    const box = $('#tabInfo');
    document.body.classList.toggle('single', current.kind === 'inst'); // one instance: hide the row badges
    if (current.kind === 'all' || !current.members.length) { box.hidden = true; return; }
    box.hidden = false;
    if (current.kind === 'group') {
      // One entry per member: colour, name, latency, free space (or why it's offline).
      // Built with DOM calls: the CSP forbids inline style attributes, and the swatch colour is per instance.
      const items = current.members.map((inst) => {
        const m = tabMeta(inst);
        const text = inst.online
          ? `<b>${esc(inst.name)}</b> ${inst.latencyMs} ms${m && m.freeSpace != null ? ` · <b>${bytes(m.freeSpace)}</b> free` : ''}`
          : `${esc(inst.name)} offline: ${esc(inst.error)}`;
        return { inst, text };
      });
      const sig = items.map(({ inst, text }) => `${colors[inst.id]}|${inst.online}|${text}`).join('\n');
      if (box.dataset.html !== sig) {
        box.dataset.html = sig;
        box.replaceChildren(...items.map(({ inst, text }) => {
          const span = document.createElement('span');
          if (!inst.online) span.className = 'err';
          const sw = document.createElement('i');
          sw.className = 'sw';
          sw.style.background = colors[inst.id];
          span.append(sw);
          span.insertAdjacentHTML('beforeend', text);
          return span;
        }));
      }
      return;
    }
    const inst = current.members[0];
    const m = tabMeta(inst);
    const parts = inst.online
      ? [
        `<span><b>${esc(inst.type)}</b> ${esc(inst.version || '')}</span>`,
        `<span>${inst.latencyMs} ms</span>`,
        m && m.defaultPath ? `<span>Default folder <b>${esc(m.defaultPath)}</b></span>` : '',
        m && m.freeSpace != null ? `<span><b>${bytes(m.freeSpace)}</b> free</span>` : '',
        ui.excluded.has(inst.id) ? '<span>Hidden from All</span>' : '',
      ]
      : [`<span class="err">Offline: ${esc(inst.error)}</span>`];
    const html = parts.join('');
    if (box.dataset.html !== html) { box.dataset.html = html; box.innerHTML = html; }
  }

  const isActive = (t: HubTorrent) => t.dlSpeed > 0 || t.ulSpeed > 0;
  function matchState(t: HubTorrent, s: string) {
    if (s === 'all') return true;
    if (s === 'active') return isActive(t);
    return t.state === s;
  }

  function renderStateFilter() {
    const sel = $('#stateFilter');
    const base = data.torrents.filter((t) => inView(t.instance));
    if (!sel.options.length) {
      for (const [v] of STATES) sel.add(new Option('', v));
      sel.value = ui.state;
    }
    STATES.forEach(([v, label], i) => {
      const n = base.filter((t) => matchState(t, v)).length;
      sel.options[i].textContent = `${label} (${n})`;
    });
  }

  // ---------- label / tracker filters ----------
  /** Option value for "torrents without a label/tracker" – can't clash with a real (trimmed) name. */
  const NONE = '\u0000none';
  const FACETS = {
    label: { el: '#labelFilter', any: 'Any label', none: 'No label', values: (t: HubTorrent) => t.labels || [] },
    tracker: { el: '#trackerFilter', any: 'Any tracker', none: 'No tracker', values: (t: HubTorrent) => (t.tracker ? [t.tracker] : []) },
  } as const;
  type Facet = keyof typeof FACETS;

  function matchFacet(t: HubTorrent, f: Facet) {
    const want = ui[f];
    if (!want) return true;
    const vals = FACETS[f].values(t);
    return want === NONE ? vals.length === 0 : vals.includes(want);
  }

  /**
   * Fill a facet dropdown from the torrents in the current tab, with counts. It is hidden while no torrent
   * there has a value, unless a filter is still set (so it can be cleared). Options are only rebuilt when the
   * set of values changes, so an open dropdown isn't reset by a poll.
   */
  function renderFacet(f: Facet) {
    const { el, any, none, values } = FACETS[f];
    const sel = $(el);
    const base = data.torrents.filter((t) => inView(t.instance));
    const counts = new Map<string, number>();
    let without = 0;
    for (const t of base) {
      const vals = values(t);
      if (!vals.length) without++;
      for (const v of vals) counts.set(v, (counts.get(v) || 0) + 1);
    }
    const names = [...counts.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    if (ui[f] && ui[f] !== NONE && !counts.has(ui[f])) names.push(ui[f]); // keep a stale choice visible, with (0)
    sel.hidden = !names.length && !ui[f];
    if (sel.hidden) return;

    const opts: [string, string][] = [['', `${any} (${base.length})`], ...names.map((n): [string, string] => [n, `${n} (${counts.get(n) || 0})`])];
    if (without || ui[f] === NONE) opts.push([NONE, `${none} (${without})`]);
    const sig = opts.map(([v]) => v).join('\n');
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.replaceChildren(...opts.map(([v, text]) => new Option(text, v)));
    } else {
      opts.forEach(([, text], i) => { if (sel.options[i].textContent !== text) sel.options[i].textContent = text; });
    }
    sel.value = ui[f];
    sel.classList.toggle('active', !!ui[f]);
  }

  for (const f of Object.keys(FACETS) as Facet[]) {
    const sel = $(FACETS[f].el);
    sel.addEventListener('change', () => { ui[f] = sel.value; store.set(f, ui[f]); renderFacet(f); renderList(); });
  }

  function computeVisible() {
    const q = ui.search.trim().toLowerCase();
    const terms = q ? q.split(/\s+/) : [];
    const list = data.torrents.filter((t) => {
      if (!inView(t.instance)) return false;
      if (!matchState(t, ui.state)) return false;
      if (!matchFacet(t, 'label') || !matchFacet(t, 'tracker')) return false;
      if (terms.length) {
        const hay = `${t.name} ${(t.labels || []).join(' ')} ${t.tracker} ${t.savePath} ${t.hash}`.toLowerCase();
        return terms.every((w) => hay.includes(w));
      }
      return true;
    });
    const key = ui.sortBy;
    const dir = ui.sortDir === 'asc' ? 1 : -1;
    const names = Object.fromEntries(data.instances.map((i) => [i.id, i.name]));
    list.sort((a, b) => {
      let x = a[key], y = b[key];
      if (key === 'instance') { x = names[a.instance]; y = names[b.instance]; }
      if (key === 'eta') { x = Number(x) < 0 ? Infinity : x; y = Number(y) < 0 ? Infinity : y; }
      const r = typeof x === 'string' ? x.localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' }) : Number(x || 0) - Number(y || 0);
      return r * dir || a.name.localeCompare(b.name);
    });
    return list;
  }

  function createRow(id: string): TorrentRow {
    const el = document.createElement('div');
    el.className = 'row';
    el.dataset.id = id;
    el.innerHTML = `
      <input type="checkbox" aria-label="Select">
      <div class="main">
        <div class="name"></div>
        <div class="meta"><span class="badge"></span><span class="state"></span><span class="pct"></span><span class="lbl"></span></div>
        <div class="bar"><i></i></div>
      </div>
      <div class="stats"><span class="size"></span><span class="dl"></span><span class="ul"></span><span class="eta"></span><span class="ratio"></span></div>
      <div class="details"></div>`;
    const refs: RowRefs = {
      cb: $('input[type=checkbox]', el), name: $('.name', el), badge: $('.badge', el), state: $('.state', el),
      pct: $('.pct', el), lbl: $('.lbl', el), bar: $('.bar', el), fill: $('.bar i', el),
      size: $('.size', el), dl: $('.dl', el), ul: $('.ul', el), eta: $('.eta', el), ratio: $('.ratio', el),
      details: $('.details', el),
    };
    return Object.assign(el, { refs, cache: {} });
  }

  /** Only touch the DOM when a value actually changed – keeps large lists cheap to refresh. */
  function set(el: TorrentRow, key: string, node: HTMLElement, value: string, prop: 'textContent' | 'title' | 'className' | 'innerHTML' = 'textContent') {
    if (el.cache[key] === value) return;
    el.cache[key] = value;
    node[prop] = value;
  }

  function updateRow(el: TorrentRow, t: HubTorrent, instName: string) {
    const r = el.refs;
    if (el.cache.color !== colors[t.instance]) { el.cache.color = colors[t.instance]; el.style.setProperty('--c', colors[t.instance]); }
    set(el, 'name', r.name, t.name);
    set(el, 'title', r.name, t.name, 'title');
    set(el, 'badge', r.badge, instName);
    set(el, 'state', r.state, STATE_LABEL[t.state] || t.state);
    set(el, 'stateCls', r.state, `state s-${t.state}`, 'className');
    set(el, 'pct', r.pct, pct(t.progress));
    set(el, 'lbl', r.lbl, (t.labels || []).join(', '));
    const w = `${Math.min(100, (t.progress || 0) * 100)}%`;
    if (el.cache.w !== w) { el.cache.w = w; r.fill.style.width = w; }
    const barCls = 'bar' + (t.error ? ' err' : t.progress >= 1 ? ' done' : (t.state === 'paused' ? ' paused' : ''));
    set(el, 'barCls', r.bar, barCls, 'className');
    set(el, 'size', r.size, bytes(t.size));
    set(el, 'dl', r.dl, speed(t.dlSpeed) ? '↓ ' + speed(t.dlSpeed) : '');
    set(el, 'ul', r.ul, speed(t.ulSpeed) ? '↑ ' + speed(t.ulSpeed) : '');
    set(el, 'eta', r.eta, t.progress < 1 ? eta(t.eta) : '');
    set(el, 'ratio', r.ratio, (t.ratio || 0).toFixed(2));
    const sel = ui.selected.has(t.id);
    if (r.cb.checked !== sel) r.cb.checked = sel;
    el.classList.toggle('selected', sel);
    const open = ui.open.has(t.id);
    el.classList.toggle('open', open);
    if (open) {
      const html = [
        ['Path', t.savePath], ['Hash', t.hash], ['Added', date(t.addedAt)],
        ...(t.tracker ? [['Tracker', t.tracker]] : []),
        ['Downloaded', bytes(t.downloaded)], ['Uploaded', bytes(t.uploaded)],
        ['Seeds / peers', `${t.seeds ?? 0} / ${t.peers ?? 0}`],
      ].map(([k, v]) => `<span>${k}: <b>${esc(v)}</b></span>`).join('') + (t.error ? `<span class="err">⚠ ${esc(t.error)}</span>` : '');
      set(el, 'details', r.details, html, 'innerHTML');
    }
  }

  function renderList() {
    visible = computeVisible();
    const list = $('#list');
    const names = Object.fromEntries(data.instances.map((i) => [i.id, i.name]));
    const alive = new Set(data.torrents.map((t) => t.id));
    for (const id of ui.selected) if (!alive.has(id)) ui.selected.delete(id);

    const keep = new Set<string>();
    visible.forEach((t, i) => {
      let el = rows.get(t.id);
      if (!el) { el = createRow(t.id); rows.set(t.id, el); }
      keep.add(t.id);
      updateRow(el, t, names[t.instance]);
      if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
    });
    for (const [id, el] of rows) {
      if (!keep.has(id)) { el.remove(); if (!alive.has(id)) rows.delete(id); }
    }

    const empty = $('#empty');
    empty.hidden = visible.length > 0;
    $('#emptyConn').hidden = !(data.instances.length === 0 && session.admin);
    if (!visible.length) {
      const allOffline = current.kind !== 'all' && current.members.length > 0 && current.members.every((m) => !m.online);
      const inTab = data.torrents.filter((t) => inView(t.instance)).length;
      $('#emptyText').textContent = data.instances.length === 0
        ? (session.admin ? 'No connections yet.' : 'No connections yet – ask an admin to add some.')
        : allOffline ? `${current.name} is offline.`
          : ui.tab === 'all' && ui.excluded.size === data.instances.length ? 'All instances are hidden from this tab – use ⚙ to include some.'
            : inTab === 0 ? 'No torrents yet. Tap “＋ Add” to add some.' : 'Nothing matches the current filters.';
    }
    renderSelection();
  }

  function renderSelection() {
    const n = ui.selected.size;
    $('#selbar').hidden = n === 0;
    $('#selCount').textContent = `${n} selected`;
    const visSel = visible.filter((t) => ui.selected.has(t.id)).length;
    const all = $('#selectAll');
    all.checked = visible.length > 0 && visSel === visible.length;
    all.indeterminate = visSel > 0 && visSel < visible.length;
  }

  function esc(s: unknown) {
    const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(s ?? '').replace(/[&<>"']/g, (c) => entities[c]);
  }

  // ---------- list interaction ----------
  $('#list').addEventListener('click', (e) => {
    const target = eventTarget(e);
    const el = target.closest<HTMLElement>('.row');
    if (!el) return;
    const id = el.dataset.id!;
    const idx = visible.findIndex((t) => t.id === id);
    if (target instanceof HTMLInputElement && target.type === 'checkbox') {
      const on = target.checked;
      if (e.shiftKey && ui.lastIndex >= 0) {
        const [a, b] = [Math.min(ui.lastIndex, idx), Math.max(ui.lastIndex, idx)];
        for (let i = a; i <= b; i++) on ? ui.selected.add(visible[i].id) : ui.selected.delete(visible[i].id);
      } else {
        on ? ui.selected.add(id) : ui.selected.delete(id);
      }
      ui.lastIndex = idx;
    } else if (eventTarget(e).closest('.details')) {
      return; // allow selecting text in details
    } else {
      ui.open.has(id) ? ui.open.delete(id) : ui.open.add(id);
    }
    renderList();
  });

  $('#selectAll').addEventListener('change', () => {
    for (const t of visible) $('#selectAll').checked ? ui.selected.add(t.id) : ui.selected.delete(t.id);
    renderList();
  });

  $('#search').addEventListener('input', () => { ui.search = $('#search').value; renderList(); });
  $('#stateFilter').addEventListener('change', () => { ui.state = $('#stateFilter').value; store.set('state', ui.state); renderList(); });
  $('#sortBy').value = ui.sortBy;
  $('#sortBy').addEventListener('change', () => { ui.sortBy = $('#sortBy').value as keyof HubTorrent; store.set('sortBy', ui.sortBy); renderList(); });
  const sortDirBtn = $('#sortDir');
  sortDirBtn.textContent = ui.sortDir === 'asc' ? '↑' : '↓';
  sortDirBtn.addEventListener('click', () => {
    ui.sortDir = ui.sortDir === 'asc' ? 'desc' : 'asc';
    sortDirBtn.textContent = ui.sortDir === 'asc' ? '↑' : '↓';
    store.set('sortDir', ui.sortDir);
    renderList();
  });

  // ---------- bulk actions ----------
  $('#selbar').addEventListener('click', async (e) => {
    const btn = eventTarget(e).closest<HTMLButtonElement>('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act!;
    if (act === 'clear') { ui.selected.clear(); renderList(); return; }
    const ids = [...ui.selected];
    let deleteData = false;
    if (act === 'remove') {
      const ok = await confirmRemove(ids.length);
      if (!ok) return;
      deleteData = $('#deleteData').checked;
    }
    btn.disabled = true;
    try {
      const { results } = await api('/api/action', { action: act, ids, deleteData });
      const failed = results.filter((r) => !r.ok);
      const okCount = results.filter((r) => r.ok).reduce((n, r) => n + r.count, 0);
      if (okCount) toast(`${btn.textContent.replace(/^\S+\s/, '')}: ${okCount} torrent(s)`);
      const names = Object.fromEntries(data.instances.map((i) => [i.id, i.name]));
      failed.forEach((r) => toast(`${names[r.instance] || r.instance}: ${r.error}`, true));
      if (act === 'remove') ui.selected.clear();
    } catch (err) {
      toast(errorMessage(err), true);
    } finally {
      btn.disabled = false;
      setTimeout(poll, 400);
    }
  });

  function confirmRemove(n: number): Promise<boolean> {
    const dlg = $('#removeDialog');
    $('#removeTitle').textContent = `Remove ${n} torrent${n === 1 ? '' : 's'}?`;
    $('#removeText').textContent = 'They will be removed from their clients.';
    $('#deleteData').checked = false;
    dlg.returnValue = '';
    dlg.showModal();
    return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
  }

  // ---------- add dialog ----------
  const addDlg = $('#addDialog');
  let pendingFiles: File[] = [];
  let targets = new Set(store.get<string[]>('targets', []));

  function openAdd({ magnets = '', files = [] }: { magnets?: string; files?: File[] } = {}) {
    $('#addResults').innerHTML = '';
    if (magnets) $('#magnets').value = ($('#magnets').value ? $('#magnets').value.trim() + '\n' : '') + magnets;
    addFiles(files);
    // From an instance tab, default to sending there. From a group tab, use the last selection within the
    // group (or its first online member); from All, the last selection.
    if (current.kind === 'inst') targets = new Set([current.id]);
    else if (current.kind === 'group') {
      const members = current.members.map((m) => m.id);
      const saved = store.get<string[]>('targets', []).filter((id) => members.includes(id));
      const first = current.members.find((m) => m.online) || current.members[0];
      targets = new Set(saved.length ? saved : first ? [first.id] : []);
    }
    renderTargets();
    if (!addDlg.open) addDlg.showModal();
    // Fetch folders/categories/capabilities for every instance in the background.
    data.instances.filter((i) => i.online).forEach((i) => loadMeta(i.id).then(() => addDlg.open && renderTargetMeta(i.id)).catch(() => {}));
  }

  const targetOpts: Record<string, { savePath: string; category: string }> = {}; // instanceId -> { savePath, category } typed in this dialog session

  function renderTargets() {
    const box = $('#targets');
    box.innerHTML = '';
    const known = data.instances.map((i) => i.id);
    targets = new Set([...targets].filter((t) => known.includes(t)));
    if (!targets.size && data.instances.length === 1) targets.add(data.instances[0].id);
    data.instances.forEach((inst) => {
      const o = targetOpts[inst.id] || (targetOpts[inst.id] = { savePath: '', category: '' });
      const card = document.createElement('div');
      card.className = 'target' + (inst.online ? '' : ' off') + (targets.has(inst.id) ? ' on' : '');
      card.dataset.id = inst.id;
      card.style.setProperty('--c', colors[inst.id]);
      card.innerHTML = `
        <label class="target-head"><input type="checkbox"> <span>${esc(inst.name)} <small>${esc(inst.type)}${inst.online ? '' : ' · offline'}</small></span><span class="free"></span></label>
        <div class="target-opts">
          <input class="path" type="text" list="paths-${esc(inst.id)}" placeholder="Default folder" autocomplete="off" aria-label="Download folder for ${esc(inst.name)}">
          <input class="cat" type="text" list="cats-${esc(inst.id)}" placeholder="Category" autocomplete="off" hidden>
          <datalist id="paths-${esc(inst.id)}"></datalist>
          <datalist id="cats-${esc(inst.id)}"></datalist>
        </div>`;
      const cb = $('input[type=checkbox]', card);
      cb.checked = targets.has(inst.id);
      cb.addEventListener('change', () => {
        cb.checked ? targets.add(inst.id) : targets.delete(inst.id);
        card.classList.toggle('on', cb.checked);
        if (current.kind !== 'inst') store.set('targets', [...targets]);
        updateOptionHints();
      });
      const path = $('.path', card);
      const cat = $('.cat', card);
      path.value = o.savePath;
      cat.value = o.category;
      path.addEventListener('input', () => { o.savePath = path.value; });
      cat.addEventListener('input', () => { o.category = cat.value; applyCategoryPath(inst.id); });
      box.append(card);
      renderTargetMeta(inst.id);
    });
    updateOptionHints();
  }

  /** Fill folder/category suggestions and free space once the instance's meta has loaded. */
  function renderTargetMeta(id: string) {
    const card = document.querySelector<HTMLElement>(`#targets .target[data-id="${CSS.escape(id)}"]`);
    const m = (metaCache.get(id) || {}).data;
    if (!card || !m) return;
    const fill = (dl: HTMLElement, values: string[]) => {
      dl.innerHTML = '';
      values.forEach((v) => dl.append(new Option(v, v)));
    };
    fill($('datalist[id^="paths-"]', card), m.paths || []);
    fill($('datalist[id^="cats-"]', card), m.categories || []);
    const path = $('.path', card);
    if (m.defaultPath) path.placeholder = `Default: ${m.defaultPath}`;
    const cat = $('.cat', card);
    cat.hidden = !m.supports.category;
    cat.placeholder = m.supports.category || '';
    path.classList.toggle('one', !m.supports.category);
    $('.free', card).textContent = m.freeSpace != null ? `${bytes(m.freeSpace)} free` : '';
    applyCategoryPath(id);
    updateOptionHints();
  }

  /** qBittorrent categories can carry their own folder: show it as the placeholder. */
  function applyCategoryPath(id: string) {
    const card = document.querySelector<HTMLElement>(`#targets .target[data-id="${CSS.escape(id)}"]`);
    const m = (metaCache.get(id) || {}).data;
    if (!card || !m) return;
    const catPath = m.categoryPaths && m.categoryPaths[$('.cat', card).value.trim()];
    $('.path', card).placeholder = catPath ? `Category folder: ${catPath}` : (m.defaultPath ? `Default: ${m.defaultPath}` : 'Default folder');
  }

  /** Grey out options none of the selected targets support, and offer known tags. */
  function updateOptionHints() {
    const metas = [...targets].map((id) => metaCache.get(id)?.data).filter((m): m is HubMeta => !!m);
    const supported = (k: keyof HubMeta['supports']) => !metas.length || metas.some((m) => m.supports[k]);
    const hint = (k: keyof HubMeta['supports']) => {
      const names = [...targets].filter((id) => { const m = (metaCache.get(id) || {}).data; return m && !m.supports[k]; })
        .map((id) => (data.instances.find((i) => i.id === id) || {}).name);
      return names.length ? `Not supported by: ${names.join(', ')}` : '';
    };
    ([['addSequential', 'sequential'], ['addSkipCheck', 'skipCheck'], ['addFirstLast', 'firstLast']] as const).forEach(([el, k]) => {
      const label = $(`#${el}`).closest('label')!;
      label.style.opacity = supported(k) ? '' : '.45';
      label.title = hint(k);
    });
    $('#tagsField').style.opacity = supported('tags') ? '' : '.45';
    $('#tagsField').title = hint('tags');
    const tags = new Set(metas.flatMap((m) => m.tags || []));
    const dl = $('#tagSuggestions');
    dl.innerHTML = '';
    tags.forEach((t) => dl.append(new Option(t, t)));
  }

  $('#targetsAll').addEventListener('click', () => { data.instances.forEach((i) => targets.add(i.id)); store.set('targets', [...targets]); renderTargets(); });
  $('#targetsNone').addEventListener('click', () => { targets.clear(); store.set('targets', []); renderTargets(); });

  function readB64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
  }

  function addFiles(files: File[]) {
    for (const f of files) {
      if (!/\.torrent$/i.test(f.name) && f.type !== 'application/x-bittorrent') { toast(`Skipped ${f.name} (not a .torrent)`, true); continue; }
      if (!pendingFiles.some((p) => p.name === f.name && p.size === f.size)) pendingFiles.push(f);
    }
    renderFiles();
  }
  function renderFiles() {
    const ul = $('#fileList');
    ul.innerHTML = '';
    pendingFiles.forEach((f, i) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = `${f.name} (${bytes(f.size)})`;
      const rm = document.createElement('button');
      rm.type = 'button'; rm.className = 'link'; rm.textContent = 'remove';
      rm.addEventListener('click', () => { pendingFiles.splice(i, 1); renderFiles(); });
      li.append(name, rm);
      ul.append(li);
    });
  }

  $('#addBtn').addEventListener('click', () => openAdd());
  $('#addCancel').addEventListener('click', () => addDlg.close());
  $('#pickFiles').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', () => { addFiles([...($('#fileInput').files || [])]); $('#fileInput').value = ''; });

  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove('over')));
  drop.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); addFiles([...(e.dataTransfer?.files || [])]); });

  // Drop .torrent files or magnet text anywhere on the page.
  document.addEventListener('dragover', (e) => { if (!$('#app').hidden) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    if ($('#app').hidden) return;
    e.preventDefault();
    const files = [...(e.dataTransfer?.files || [])];
    const text = e.dataTransfer?.getData('text/plain') || '';
    if (files.length || /magnet:\?/.test(text)) openAdd({ files, magnets: /magnet:\?/.test(text) ? text : '' });
  });
  // Paste a magnet link anywhere (outside inputs) to add it.
  document.addEventListener('paste', (e) => {
    if ($('#app').hidden || eventTarget(e).closest('input, textarea')) return;
    const text = e.clipboardData?.getData('text') || '';
    if (/magnet:\?/.test(text)) { e.preventDefault(); openAdd({ magnets: text.trim() }); }
  });

  $('#addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const magnets = $('#magnets').value.split(/\s*\n\s*/).map((s) => s.trim()).filter(Boolean);
    if (!magnets.length && !pendingFiles.length) { toast('Add a magnet link or a .torrent file first', true); return; }
    if (!targets.size) { toast('Pick at least one target instance', true); return; }
    const btn = $('#addSubmit');
    btn.disabled = true;
    btn.textContent = 'Adding…';
    try {
      const files = await Promise.all(pendingFiles.map(async (f) => ({ name: f.name, data: await readB64(f) })));
      const { results } = await api('/api/add', {
        targets: [...targets].map((id) => ({ id, savePath: (targetOpts[id] || {}).savePath || '', category: (targetOpts[id] || {}).category || '' })),
        magnets,
        files,
        tags: $('#addTags').value,
        paused: $('#addPaused').checked,
        sequential: $('#addSequential').checked,
        skipCheck: $('#addSkipCheck').checked,
        firstLast: $('#addFirstLast').checked,
      });
      const names = Object.fromEntries(data.instances.map((i) => [i.id, i.name]));
      const box = $('#addResults');
      box.innerHTML = '';
      results.forEach((r) => {
        const d = document.createElement('div');
        const isNote = r.item === 'options';
        d.className = !r.ok ? 'bad' : isNote || r.note ? 'note' : r.duplicate ? 'dup' : 'ok';
        d.textContent = isNote
          ? `⚠ ${names[r.instance] || r.instance}: ${r.note}`
          : `${r.ok ? (r.duplicate ? '≈' : '✓') : '✕'} ${names[r.instance] || r.instance}: ${r.name || r.item}${r.duplicate ? ' (already there)' : ''}${r.error ? ' – ' + r.error : ''}${r.note ? ' – ' + r.note : ''}`;
        box.append(d);
      });
      const failed = results.filter((r) => !r.ok).length;
      const notes = results.some((r) => r.item === 'options' || r.note);
      const added = results.filter((r) => r.ok && r.item !== 'options').length;
      data.instances.forEach((i) => targets.has(i.id) && metaCache.delete(i.id)); // new categories/tags may exist
      if (!failed) {
        toast(`Added ${added} item(s)`);
        $('#magnets').value = '';
        pendingFiles = [];
        renderFiles();
        if (!notes) setTimeout(() => { if (addDlg.open && !$('#magnets').value && !pendingFiles.length) addDlg.close(); }, 1200);
      }
      setTimeout(poll, 500);
    } catch (err) {
      toast(errorMessage(err), true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Add';
    }
  });

  // ---------- menu ----------
  const menu = $('#menu');
  $('#menuBtn').addEventListener('click', (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; });
  document.addEventListener('click', (e) => { if (!menu.hidden && !eventTarget(e).closest('#menu')) menu.hidden = true; });
  menu.addEventListener('click', async (e) => {
    const b = eventTarget(e).closest<HTMLElement>('[data-menu]');
    if (!b) return;
    menu.hidden = true;
    if (b.dataset.menu === 'logout') {
      const r = await api('/api/logout', {}).catch((error: unknown) => { toast(errorMessage(error), true); return { ok: false, redirect: null }; });
      if (r.redirect) { location.href = r.redirect; return; }
      if (session.mode === 'password') showLogin(); else location.reload();
    }
    if (b.dataset.menu === 'connections') openConnections();
    if (b.dataset.menu === 'compact') { document.body.classList.toggle('compact'); store.set('compact', document.body.classList.contains('compact')); }
    if (b.dataset.menu === 'magnet') {
      try {
        navigator.registerProtocolHandler('magnet', `${location.origin}${location.pathname}?magnet=%s`);
        toast('Magnet links will now open in ItsyBitsy (confirm in your browser if asked)');
      } catch (err) {
        toast(`Your browser refused: ${errorMessage(err)}. This usually needs HTTPS.`, true);
      }
    }
  });
  if (store.get('compact', false)) document.body.classList.add('compact');

  // ---------- theme (applied before paint by theme.ts) ----------
  const themeButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]')];
  const showTheme = () => {
    const current = window.itsyTheme.get();
    for (const b of themeButtons) {
      const on = b.dataset.themeChoice === current;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1; // radio group: one tab stop, arrow keys move within it
    }
  };
  const chooseTheme = (b: HTMLButtonElement) => {
    window.itsyTheme.set(b.dataset.themeChoice as ThemeChoice);
    showTheme();
  };
  for (const b of themeButtons) {
    b.addEventListener('click', () => chooseTheme(b)); // keeps the menu open, so the change is visible
    b.addEventListener('keydown', (e) => {
      const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      const next = themeButtons[(themeButtons.indexOf(b) + step + themeButtons.length) % themeButtons.length];
      chooseTheme(next);
      next.focus();
    });
  }
  showTheme();

  // ---------- keyboard ----------
  document.addEventListener('keydown', (e) => {
    if ($('#app').hidden || document.querySelector('dialog[open]') || eventTarget(e).closest('input, textarea, select')) return;
    if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
    else if (e.key === 'a' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); openAdd(); }
    else if (e.key === 'Escape') { ui.selected.clear(); renderList(); }
    else if (/^[0-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const id = e.key === '0' ? 'all' : (views().slice(1)[Number(e.key) - 1] || {}).id; // groups, then instances
      if (id) switchTab(id);
    }
  });

  // ---------- connections (admin) ----------
  const URL_HINTS: Record<ClientType, [string, string]> = {
    transmission: ['http://transmission-movies:9091', 'container name + internal port; /transmission/rpc is added'],
    qbittorrent: ['http://qbittorrent:8080', 'the Web UI address'],
    deluge: ['http://deluge:8112', 'the Web UI address; uses the web UI password'],
  };
  let connections: PublicConnection[] = [];
  let editing: PublicConnection | null = null; // connection being edited, or null for a new one

  async function openConnections() {
    try {
      const r = await api('/api/connections');
      connections = r.connections;
      renderConnList();
      if (!$('#connDialog').open) $('#connDialog').showModal();
    } catch (e) { toast(errorMessage(e), true); }
  }

  function renderConnList() {
    const box = $('#connList');
    box.innerHTML = '';
    if (!connections.length) { box.innerHTML = '<p class="conn-empty">No connections yet.</p>'; return; }
    connections.forEach((c, i) => {
      const live = data.instances.find((x) => x.id === c.id);
      const row = document.createElement('div');
      row.className = 'conn';
      row.style.setProperty('--c', colors[c.id] || c.color || PALETTE[i % PALETTE.length]);
      const status = !live ? '' : live.online ? `<span class="good">● online</span> · ` : `<span class="bad">● ${esc(live.error)}</span> · `;
      row.innerHTML = `<div class="t">${esc(c.name)}<small>${esc(c.type)}</small></div>
        <div class="u">${status}${esc(c.url)}${c.username ? ` · ${esc(c.username)}` : ''}${c.hasPassword ? ' · 🔒' : ''}${c.group ? ` · tab group <b>${esc(c.group)}</b>` : ''}</div>
        <div class="acts">
          <button class="btn" data-a="up" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button class="btn" data-a="down" title="Move down" ${i === connections.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="btn" data-a="edit">Edit</button>
        </div>`;
      row.addEventListener('click', async (e) => {
        const a = eventTarget(e).closest<HTMLElement>('[data-a]');
        if (!a) return;
        if (a.dataset.a === 'edit') return openEditor(c);
        const ids = connections.map((x) => x.id);
        const j = a.dataset.a === 'up' ? i - 1 : i + 1;
        [ids[i], ids[j]] = [ids[j], ids[i]];
        try {
          connections = (await api('/api/connections/order', { ids })).connections;
          renderConnList();
          poll();
        } catch (err) { toast(errorMessage(err), true); }
      });
      box.append(row);
    });
  }

  const form = $('#connForm');
  function field<K extends keyof ConnectionFields>(name: K): ConnectionFields[K] {
    const control = form.elements.namedItem(name);
    if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement)) {
      throw new Error(`Missing form control: ${name}`);
    }
    return control as ConnectionFields[K];
  }
  const fval = (name: keyof ConnectionFields) => field(name).value.trim();

  function applyTypeUi() {
    const type = field('type').value as ClientType;
    $$('[data-only]', form).forEach((el) => { el.hidden = el.dataset.only !== type; });
    $('#userField').hidden = type === 'deluge';
    field("url").placeholder = URL_HINTS[type][0];
    $('#urlHint').textContent = `(${URL_HINTS[type][1]})`;
  }
  field("type").addEventListener('change', applyTypeUi);

  function openEditor(conn: PublicConnection | null) {
    editing = conn;
    form.reset();
    $('#connTestResult').innerHTML = '';
    $('#connEditTitle').textContent = conn ? `Edit ${conn.name}` : 'Add connection';
    field("type").disabled = !!conn;
    $('#connDelete').hidden = !conn;
    $('#connDelete').textContent = 'Delete';
    delete $('#connDelete').dataset.armed;
    $('#clearPwRow').hidden = !(conn && conn.hasPassword);
    field("password").placeholder = conn && conn.hasPassword ? 'Saved – leave empty to keep' : '';
    if (conn) {
      for (const k of ['type', 'name', 'url', 'username', 'color', 'group', 'timeoutMs', 'rpcPath', 'fullSyncMs', 'daemonHost'] as const) {
        field(k).value = String(conn[k] ?? '');
      }
      field("paths").value = (conn.paths || []).join('\n');
    }
    const groups = [...new Set(connections.map((c) => c.group).filter((g): g is string => !!g))].sort();
    $('#groupSuggestions').replaceChildren(...groups.map((g) => new Option(g, g)));
    form.querySelector('details')!.open = !!(conn && (conn.color || conn.paths?.length || conn.rpcPath || conn.daemonHost || conn.timeoutMs || conn.fullSyncMs));
    applyTypeUi();
    $('#connEdit').showModal();
    field("name").focus();
  }

  function formBody(): ConnectionInput {
    const body: ConnectionInput = {
      type: field("type").value,
      name: fval('name'),
      url: fval('url'),
      username: field("type").value === 'deluge' ? '' : fval('username'),
      color: fval('color'),
      group: fval('group'),
      paths: field("paths").value.split('\n').map((x) => x.trim()).filter(Boolean),
      timeoutMs: fval('timeoutMs'),
    };
    if (body.type === 'transmission') { body.rpcPath = fval('rpcPath'); body.fullSyncMs = fval('fullSyncMs'); }
    if (body.type === 'deluge') body.daemonHost = fval('daemonHost');
    const pw = field("password").value;
    if (field("clearPassword").checked) body.password = null;
    else if (pw || !editing) body.password = pw;
    return body;
  }

  $('#connTest').addEventListener('click', async () => {
    const out = $('#connTestResult');
    out.innerHTML = '<div>Testing…</div>';
    try {
      const body = formBody();
      if (editing) body.id = editing.id;
      if (body.password === null) body.password = '';
      const r = await api('/api/connections/test', body);
      out.innerHTML = '';
      const d = document.createElement('div');
      d.className = r.ok ? 'ok' : 'bad';
      d.textContent = r.ok ? `✓ Connected: ${r.version} · ${r.torrents} torrents · ${r.latencyMs} ms` : `✕ ${r.error}`;
      out.append(d);
    } catch (e) {
      out.innerHTML = '';
      const d = document.createElement('div');
      d.className = 'bad';
      d.textContent = `✕ ${errorMessage(e)}`;
      out.append(d);
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#connSave');
    btn.disabled = true;
    try {
      const body = formBody();
      if (editing) { delete body.type; await api(`/api/connections/${encodeURIComponent(editing.id)}`, body, 'PUT'); }
      else await api('/api/connections', body);
      toast(editing ? `Saved ${body.name}` : `Added ${body.name}`);
      metaCache.clear();
      $('#connEdit').close();
      await openConnections();
      setTimeout(poll, 100);
    } catch (err) {
      $('#connTestResult').innerHTML = '';
      const d = document.createElement('div');
      d.className = 'bad';
      d.textContent = `✕ ${errorMessage(err)}`;
      $('#connTestResult').append(d);
    } finally {
      btn.disabled = false;
    }
  });

  $('#connDelete').addEventListener('click', async () => {
    if (!editing) return;
    const btn = $('#connDelete');
    if (!btn.dataset.armed) { btn.dataset.armed = '1'; btn.textContent = 'Really delete?'; return; } // two-step confirm
    try {
      await api(`/api/connections/${encodeURIComponent(editing.id)}`, undefined, 'DELETE');
      toast(`Deleted ${editing.name} (torrents in the client are untouched)`);
      if (ui.tab === editing.id) switchTab('all');
      $('#connEdit').close();
      await openConnections();
      setTimeout(poll, 100);
    } catch (err) { toast(errorMessage(err), true); }
  });

  $('#connCancel').addEventListener('click', () => $('#connEdit').close());
  $('#connAdd').addEventListener('click', () => openEditor(null));
  $('#connClose').addEventListener('click', () => $('#connDialog').close());
  $('#emptyConn').addEventListener('click', () => { openConnections().then(() => { if (!connections.length) openEditor(null); }); });

  // ---------- boot ----------
  (async () => {
    try { session = await api('/api/session'); } catch { /* keep defaults */ }
    const params = new URLSearchParams(location.search);
    pendingMagnet = params.get('magnet');
    if (!pendingMagnet) { try { pendingMagnet = sessionStorage.getItem('th.magnet'); sessionStorage.removeItem('th.magnet'); } catch { /* ignore */ } }
    if (params.has('magnet')) history.replaceState(null, '', location.pathname + location.hash);
    if (!session.authenticated) { needLogin(session.loginUrl); return; }
    showApp();
  })();
})();
