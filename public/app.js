// Dashboard view logic: resolve, render tracks and collections, copy, history, states.

const HISTORY_KEY = 's2y.history';
const HISTORY_LIMIT = 8;
const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  clipboard:
    '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4.5V3h6v1.5"/><path d="M8.5 10h7M8.5 13.5h7M8.5 17h4"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>',
  copy:
    '<rect x="8" y="8" width="11" height="11" rx="1.5"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/>',
  external:
    '<path d="M14 4h6v6"/><path d="M20 4l-8 8"/><path d="M18 14v4.5A1.5 1.5 0 0 1 16.5 20h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10"/>',
  check: '<path d="M4.5 12.5l5 5L19.5 7"/>',
  music:
    '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  reload:
    '<path d="M20 11a8 8 0 1 0-2.3 6.7"/><path d="M20 4v7h-7"/>',
};

const SPOTIFY_INPUT_RE =
  /^(?:spotify:(?:track|album|playlist|artist|episode|show):[0-9A-Za-z]{22}(?:[?#].*)?|(?:https?:\/\/)?(?:open\.spotify\.com|www\.open\.spotify\.com|play\.spotify\.com|spotify\.com|www\.spotify\.com|open\.spotify\.link|spotify\.link)\/\S+|[0-9A-Za-z]{22})$/i;

const YOUTUBE_INPUT_RE =
  /^(?:https?:\/\/)?(?:music\.youtube\.com|www\.youtube\.com|youtube\.com|m\.youtube\.com|youtu\.be)\/\S+$/i;

const els = {
  form: document.getElementById('resolve-form'),
  input: document.getElementById('query'),
  paste: document.getElementById('paste-btn'),
  find: document.getElementById('find-btn'),
  findLabel: document.querySelector('#find-btn .btn-label'),
  progress: document.getElementById('progress'),
  hint: document.getElementById('idle-hint'),
  strip: document.getElementById('strip'),
  cleanLink: document.getElementById('clean-link'),
  stripNote: document.getElementById('strip-note'),
  copyClean: document.getElementById('copy-clean'),
  status: document.getElementById('status'),
  result: document.getElementById('result'),
  collection: document.getElementById('collection'),
  search: document.getElementById('search'),
  historySection: document.getElementById('history-section'),
  historyList: document.getElementById('history-list'),
  clearHistory: document.getElementById('clear-history'),
  copyStatus: document.getElementById('copy-status'),
};

const state = {
  busy: false,
  controller: null,
  requestId: 0,
  debounceTimer: null,
};

let lastPasteAt = 0;

function appendAll(parent, children) {
  const items = Array.isArray(children) ? children.flat(Infinity) : [children];
  for (const child of items) {
    if (child === null || child === undefined || child === false) continue;
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  appendAll(node, children);
  return node;
}

function icon(name, size = 16) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICON_PATHS[name] || '';
  return svg;
}

function button(label, options = {}) {
  const node = el('button', {
    class: options.class || 'btn btn-secondary',
    type: 'button',
    title: options.title || null,
    'aria-label': options.ariaLabel || null,
  });

  if (options.icon) node.append(icon(options.icon, options.iconSize || 16));
  if (label) node.append(el('span', { class: 'btn-label', text: label }));

  if (options.copy) {
    node.dataset.copy = options.copy;
    node.dataset.label = label || 'Copy';
    node.addEventListener('click', () => confirmCopy(node));
  }
  if (options.onClick) node.addEventListener('click', options.onClick);
  return node;
}

function linkButton(label, href, options = {}) {
  const node = el('a', {
    class: options.class || 'btn btn-secondary',
    href,
    target: '_blank',
    rel: 'noopener noreferrer',
    title: options.title || null,
    'aria-label': options.ariaLabel || null,
  });

  if (options.icon) node.append(icon(options.icon, options.iconSize || 16));
  if (label) node.append(el('span', { class: 'btn-label', text: label }));
  return node;
}

async function copyText(text) {
  if (!text) return false;

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based copy below.
  }

  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.left = '0';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  area.remove();
  return copied;
}

async function confirmCopy(node) {
  const labelNode = node.querySelector('.btn-label');
  const original = node.dataset.label || labelNode?.textContent || 'Copy';
  const copied = await copyText(node.dataset.copy || '');
  node.classList.toggle('is-copied', copied);

  if (els.copyStatus) {
    const target = node.getAttribute('aria-label') || original;
    els.copyStatus.textContent = copied ? `Copied: ${target}` : `Copy failed: ${target}`;
  }

  if (!labelNode) {
    // Icon-only control: swap the glyph so the copy still has visible feedback.
    const glyph = node.querySelector('svg.icon');
    if (glyph) {
      if (!node.__glyph) node.__glyph = glyph.innerHTML;
      glyph.innerHTML = copied ? ICON_PATHS.check : node.__glyph;
      clearTimeout(node.__copyTimer);
      node.__copyTimer = setTimeout(() => {
        glyph.innerHTML = node.__glyph;
        node.classList.remove('is-copied');
      }, 1200);
    }
    return;
  }

  labelNode.textContent = copied ? 'Copied' : 'Copy failed';
  node.classList.toggle('is-copied', copied);
  clearTimeout(node.__copyTimer);
  node.__copyTimer = setTimeout(() => {
    labelNode.textContent = original;
    node.classList.remove('is-copied');
  }, 1200);
}

function looksLikeSpotify(value) {
  return SPOTIFY_INPUT_RE.test(String(value || '').trim());
}

function looksLikeYouTube(value) {
  return YOUTUBE_INPUT_RE.test(String(value || '').trim());
}

function looksLikeLink(value) {
  return looksLikeSpotify(value) || looksLikeYouTube(value);
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function musicSearchUrl(query) {
  const cleaned = String(query || '').trim();
  return cleaned
    ? `https://music.youtube.com/search?q=${encodeURIComponent(cleaned)}`
    : 'https://music.youtube.com/';
}

function youtubeSearchUrl(query) {
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(query || '')}`;
}

function escapeSearchUrl(query) {
  const cleaned = String(query || '').trim();
  const isLink =
    /^https?:\/\//i.test(cleaned) ||
    /^spotify:/i.test(cleaned) ||
    /^[0-9A-Za-z]{22}$/.test(cleaned);
  return isLink || !cleaned ? 'https://music.youtube.com/' : musicSearchUrl(cleaned);
}

function setBusy(busy) {
  state.busy = busy;
  els.input.disabled = busy;
  els.paste.disabled = busy;
  els.find.disabled = busy;
  els.findLabel.textContent = busy ? 'Finding…' : 'Find it';
  els.progress.hidden = !busy;
  els.form.setAttribute('aria-busy', busy ? 'true' : 'false');
  if (busy) els.hint.hidden = true;
}

function clearOutputs() {
  for (const node of [els.status, els.result, els.collection, els.search]) {
    node.hidden = true;
    node.replaceChildren();
  }
}

function updateHint() {
  if (state.busy) {
    els.hint.hidden = true;
    return;
  }

  const hasOutput =
    !els.status.hidden ||
    !els.result.hidden ||
    !els.collection.hidden ||
    !els.search.hidden;

  if (hasOutput) {
    els.hint.hidden = true;
    return;
  }

  const value = els.input.value.trim();
  els.hint.hidden = false;

  if (!value) {
    els.hint.textContent =
      'Paste a Spotify or YouTube Music link, or type a song name to search YouTube.';
  } else if (looksLikeLink(value)) {
    els.hint.textContent = 'Press Enter to resolve now, or wait a moment.';
  } else {
    els.hint.textContent = 'Press Enter to search YouTube for this.';
  }
}

function coverNode(url, name, className = 'cover') {
  const wrap = el('div', { class: className });
  if (!url) {
    wrap.classList.add('cover-fallback');
    wrap.append(icon('music', 24));
    return wrap;
  }

  const image = el('img', {
    src: url,
    alt: `Cover art for ${name || 'this item'}`,
    loading: 'lazy',
    decoding: 'async',
  });
  image.addEventListener('error', () => {
    wrap.classList.add('cover-fallback');
    wrap.replaceChildren(icon('music', 24));
  });
  wrap.append(image);
  return wrap;
}

function renderStrip(input) {
  if (!input || !input.clean || (!input.hadTracking && !input.expanded)) {
    els.strip.hidden = true;
    els.cleanLink.textContent = '';
    return;
  }

  els.cleanLink.textContent = input.clean;
  els.stripNote.textContent = input.expanded
    ? 'short link expanded'
    : input.hadIntl
      ? 'locale prefix removed'
      : 'tracking removed';
  els.copyClean.dataset.copy = input.clean;
  els.copyClean.dataset.label = 'Copy';
  const label = els.copyClean.querySelector('.btn-label');
  if (label) label.textContent = 'Copy';
  els.strip.hidden = false;
}

function altRow(alt) {
  const main = el('div', { class: 'alt-main' });
  main.append(el('p', { class: 'alt-title', text: alt.title || 'Untitled' }));

  const meta = [alt.channel, alt.duration].filter(Boolean).join(' · ');
  if (meta) main.append(el('p', { class: 'alt-meta', text: meta }));

  const row = el('li', { class: 'alt-row' });
  row.append(main);
  if (alt.ytMusicUrl) {
    const name = `Copy YouTube Music link for ${alt.title || 'this track'}`;
    row.append(
      button('Copy', {
        class: 'btn btn-compact btn-secondary',
        copy: alt.ytMusicUrl,
        icon: 'copy',
        iconSize: 14,
        ariaLabel: name,
        title: name,
      }),
    );
  }
  return row;
}

function renderTrack(data) {
  const spotify = data.spotify || {};
  const best = data.best || null;
  const title = spotify.name || 'Unknown track';
  const artists = Array.isArray(spotify.artists)
    ? spotify.artists.filter(Boolean).join(', ')
    : '';

  const panel = el('div', { class: 'panel result is-entering' });
  const head = el('div', { class: 'result-head' });
  const meta = el('div', { class: 'result-meta' });

  meta.append(el('h2', { class: 'result-title', text: title }));
  if (artists) meta.append(el('p', { class: 'result-artist', text: artists }));

  const facts = [];
  if (spotify.album) facts.push(spotify.album);
  if (spotify.durationMs) facts.push(formatDuration(spotify.durationMs));
  if (spotify.isExplicit) facts.push('Explicit');
  if (facts.length) meta.append(el('p', { class: 'result-facts', text: facts.join(' · ') }));

  head.append(coverNode(spotify.cover, title), meta);
  panel.append(head);

  const actions = el('div', { class: 'actions' });

  if (best) {
    actions.append(
      linkButton('YouTube Music', best.ytMusicUrl, {
        class: 'btn btn-primary',
        icon: 'external',
      }),
      button('Copy link', {
        class: 'btn btn-secondary',
        icon: 'copy',
        copy: best.ytMusicUrl,
      }),
    );
    panel.append(actions);

    const secondary = el('div', { class: 'secondary' });
    secondary.append(
      el('a', {
        href: best.ytUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: 'on YouTube',
      }),
      el('span', { class: 'dot', text: '·' }),
      button('Copy YouTube link', {
        class: 'linkbtn',
        copy: best.ytUrl,
      }),
    );
    panel.append(secondary);
  } else {
    const searchQuery = data.searchedQuery || title;
    actions.append(
      linkButton('Search YouTube Music', data.searchUrl || musicSearchUrl(searchQuery), {
        class: 'btn btn-primary',
        icon: 'search',
      }),
      linkButton('Search on YouTube', data.ytSearchUrl || youtubeSearchUrl(searchQuery), {
        class: 'btn btn-secondary',
        icon: 'external',
      }),
    );
    panel.append(actions);

    const notice = el('div', { class: 'notice' });
    notice.append(
      el('p', { class: 'notice-title', text: 'Not sure this is the same track.' }),
      el('p', {
        class: 'notice-copy',
        text: 'YouTube did not return a match we trust. Search for it instead.',
      }),
    );
    panel.append(notice);
  }

  const alternatives = Array.isArray(data.alternatives) ? data.alternatives : [];
  if (best && alternatives.length) {
    const shown = alternatives.slice(0, 3);
    const details = el('details', { class: 'alternatives' });
    const summary = el('summary', {});
    summary.append(
      el('span', { text: 'Other matches' }),
      el('span', { class: 'count', text: String(shown.length) }),
    );
    const list = el('ul', { class: 'alt-list' });
    for (const alt of shown) list.append(altRow(alt));
    details.append(summary, list);
    panel.append(details);
  }

  els.result.replaceChildren(panel);
  els.result.hidden = false;
}

function collectionTrackRow(track) {
  const row = el('div', { class: 'track-row', role: 'listitem' });
  const main = el('div', { class: 'track-main' });
  main.append(el('p', { class: 'track-title', text: track.title || 'Untitled track' }));
  if (track.artist) main.append(el('p', { class: 'track-artist', text: track.artist }));

  const actions = el('div', { class: 'track-actions' });
  if (track.ytMusicUrl) {
    actions.append(
      button('Copy', {
        class: 'btn btn-compact btn-secondary',
        copy: track.ytMusicUrl,
        icon: 'copy',
        iconSize: 14,
      }),
      linkButton('', track.ytMusicUrl, {
        class: 'btn btn-compact btn-icon btn-secondary',
        icon: 'external',
        iconSize: 15,
        ariaLabel: `Open ${track.title || 'this track'} on YouTube Music`,
        title: 'Open on YouTube Music',
      }),
    );
  } else {
    const query = track.searchQuery || [track.title, track.artist].filter(Boolean).join(' ');
    actions.append(
      el('a', {
        class: 'track-search',
        href: track.searchUrl || musicSearchUrl(query),
        target: '_blank',
        rel: 'noopener noreferrer',
        text: 'Search on YouTube Music',
      }),
    );
  }

  row.append(
    main,
    el('span', { class: 'track-dur', text: formatDuration(track.durationMs) }),
    actions,
  );
  return row;
}

function renderCollection(data) {
  const spotify = data.spotify || {};
  const tracks = Array.isArray(data.tracks) ? data.tracks : [];
  const title = spotify.name || 'Unknown collection';
  const matched = Number.isFinite(data.matched) ? data.matched : 0;
  const total = Number.isFinite(data.total) ? data.total : tracks.length;

  const panel = el('div', { class: 'panel collection is-entering' });
  const head = el('div', { class: 'collection-head' });
  const meta = el('div', { class: 'collection-meta' });

  meta.append(el('h2', { class: 'collection-title', text: title }));
  if (spotify.subtitle) {
    meta.append(el('p', { class: 'collection-subtitle', text: spotify.subtitle }));
  }
  meta.append(
    el('p', {
      class: 'collection-stats',
      text: `${matched} of ${total} matched`,
    }),
  );

  head.append(coverNode(spotify.cover, title), meta);
  panel.append(head);

  const links = tracks.filter((track) => track.ytMusicUrl).map((track) => track.ytMusicUrl);
  if (links.length) {
    const actions = el('div', { class: 'actions' });
    actions.append(
      button('Copy all links', {
        class: 'btn btn-primary',
        icon: 'copy',
        copy: links.join('\n'),
      }),
    );
    panel.append(actions);
  } else {
    panel.append(
      el('p', {
        class: 'muted-copy',
        text: 'No track links matched. Search for individual tracks below.',
      }),
    );
  }

  if (tracks.length) {
    const list = el('div', { class: 'tracklist', role: 'list' });
    for (const track of tracks) list.append(collectionTrackRow(track));
    panel.append(list);
  } else {
    panel.append(el('p', { class: 'muted-copy', text: 'This list is empty.' }));
  }

  if (data.limited && spotify.totalCount > total) {
    panel.append(
      el('p', {
        class: 'muted-copy',
        text: `Showing the first ${total} tracks of ${spotify.totalCount}.`,
      }),
    );
  }

  els.collection.replaceChildren(panel);
  els.collection.hidden = false;
}

function searchRow(result) {
  const row = el('div', { class: 'track-row', role: 'listitem' });
  const main = el('div', { class: 'track-main' });
  main.append(el('p', { class: 'track-title', text: result.title || 'Untitled video' }));
  if (result.channel) {
    main.append(el('p', { class: 'track-artist', text: result.channel }));
  }

  const actions = el('div', { class: 'track-actions' });
  if (result.ytMusicUrl) {
    actions.append(
      button('Copy', {
        class: 'btn btn-compact btn-secondary',
        copy: result.ytMusicUrl,
        icon: 'copy',
        iconSize: 14,
      }),
      linkButton('', result.ytMusicUrl, {
        class: 'btn btn-compact btn-icon btn-secondary',
        icon: 'external',
        iconSize: 15,
        ariaLabel: `Open ${result.title || 'this video'} on YouTube Music`,
        title: 'Open on YouTube Music',
      }),
    );
  }

  row.append(
    main,
    el('span', { class: 'track-dur', text: result.duration || '' }),
    actions,
  );
  return row;
}

function spotifyAltRow(track) {
  const main = el('div', { class: 'alt-main' });
  main.append(el('p', { class: 'alt-title', text: track.name || 'Untitled track' }));

  const artists = Array.isArray(track.artists) ? track.artists.join(', ') : '';
  const meta = [artists, formatDuration(track.durationMs), track.album]
    .filter(Boolean)
    .join(' · ');
  if (meta) main.append(el('p', { class: 'alt-meta', text: meta }));

  const row = el('li', { class: 'alt-row' });
  row.append(main);
  if (track.url) {
    row.append(
      button('Copy', {
        class: 'btn btn-compact btn-secondary',
        copy: track.url,
        icon: 'copy',
        iconSize: 14,
        ariaLabel: `Copy Spotify link for ${track.name || 'this track'}`,
        title: 'Copy Spotify link',
      }),
    );
  }
  return row;
}

function renderYouTubeTrack(data) {
  const source = data.source || {};
  const spotify = data.spotify || null;
  const title = source.title || 'Unknown track';
  const artist = source.artist || '';
  const channel = source.channel || '';

  const panel = el('div', { class: 'panel result is-entering' });
  const head = el('div', { class: 'result-head' });
  const meta = el('div', { class: 'result-meta' });

  meta.append(el('h2', { class: 'result-title', text: title }));
  if (artist) meta.append(el('p', { class: 'result-artist', text: artist }));

  const facts = [];
  if (channel && channel !== artist) facts.push(channel);
  if (source.durationMs) facts.push(formatDuration(source.durationMs));
  if (source.isLive) facts.push('Live');
  if (facts.length) meta.append(el('p', { class: 'result-facts', text: facts.join(' · ') }));

  head.append(coverNode(source.cover, title), meta);
  panel.append(head);

  const actions = el('div', { class: 'actions' });
  const searchUrl = data.spotifySearchUrl || '';

  if (spotify?.url) {
    actions.append(
      linkButton('Open on Spotify', spotify.url, {
        class: 'btn btn-primary',
        icon: 'external',
      }),
      button('Copy Spotify link', {
        class: 'btn btn-secondary',
        icon: 'copy',
        copy: spotify.url,
      }),
    );
  } else {
    actions.append(
      linkButton('Search Spotify', searchUrl, {
        class: 'btn btn-primary',
        icon: 'search',
      }),
      button('Copy search link', {
        class: 'btn btn-secondary',
        icon: 'copy',
        copy: searchUrl,
      }),
    );
  }
  panel.append(actions);

  if (!spotify?.url) {
    panel.append(
      el('p', {
        class: 'action-note',
        text: data.credentialsConfigured
          ? 'No Spotify track matched closely enough, so this opens a search instead.'
          : 'Exact match needs an optional Spotify API key, so this opens a search instead.',
      }),
    );
  }
  if (data.spotifyError) {
    panel.append(el('p', { class: 'action-note', text: data.spotifyError }));
  }

  const secondary = el('div', { class: 'secondary' });
  secondary.append(
    el('a', {
      href: source.url,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'on YouTube Music',
    }),
    el('span', { class: 'dot', text: '·' }),
    button('Copy YouTube Music link', { class: 'linkbtn', copy: source.url }),
  );
  panel.append(secondary);

  const alternatives = Array.isArray(data.alternatives) ? data.alternatives : [];
  if (alternatives.length) {
    const shown = alternatives.slice(0, 3);
    const details = el('details', { class: 'alternatives' });
    const summary = el('summary', {});
    summary.append(
      el('span', { text: 'Other Spotify matches' }),
      el('span', { class: 'count', text: String(shown.length) }),
    );
    const list = el('ul', { class: 'alt-list' });
    for (const alt of shown) list.append(spotifyAltRow(alt));
    details.append(summary, list);
    panel.append(details);
  }

  els.result.replaceChildren(panel);
  els.result.hidden = false;
}

function reverseTrackRow(track) {
  const row = el('div', { class: 'track-row', role: 'listitem' });
  const main = el('div', { class: 'track-main' });
  main.append(el('p', { class: 'track-title', text: track.title || 'Untitled track' }));
  if (track.artist) main.append(el('p', { class: 'track-artist', text: track.artist }));

  const actions = el('div', { class: 'track-actions' });
  if (track.spotifyUrl) {
    actions.append(
      button('Copy', {
        class: 'btn btn-compact btn-secondary',
        copy: track.spotifyUrl,
        icon: 'copy',
        iconSize: 14,
        ariaLabel: `Copy Spotify link for ${track.title || 'this track'}`,
      }),
      linkButton('', track.spotifyUrl, {
        class: 'btn btn-compact btn-icon btn-secondary',
        icon: 'external',
        iconSize: 15,
        ariaLabel: `Open ${track.title || 'this track'} on Spotify`,
        title: 'Open on Spotify',
      }),
    );
  } else {
    actions.append(
      el('a', {
        class: 'track-search',
        href: track.spotifySearchUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: 'Search on Spotify',
      }),
    );
  }

  row.append(
    main,
    el('span', { class: 'track-dur', text: formatDuration(track.durationMs) }),
    actions,
  );
  return row;
}

function renderYouTubePlaylist(data) {
  const source = data.source || {};
  const tracks = Array.isArray(data.tracks) ? data.tracks : [];
  const title = source.name || 'YouTube Music playlist';
  const matched = Number.isFinite(data.matched) ? data.matched : 0;
  const total = Number.isFinite(data.total) ? data.total : tracks.length;

  const panel = el('div', { class: 'panel collection is-entering' });
  const head = el('div', { class: 'collection-head' });
  const meta = el('div', { class: 'collection-meta' });

  meta.append(el('h2', { class: 'collection-title', text: title }));
  meta.append(
    el('p', {
      class: 'collection-stats',
      text: data.credentialsConfigured
        ? `${matched} of ${total} on Spotify`
        : `${total} tracks`,
    }),
  );

  head.append(coverNode(source.cover, title), meta);
  panel.append(head);

  const exactLinks = tracks.map((track) => track.spotifyUrl).filter(Boolean);
  const searchLinks = tracks
    .map((track) => track.spotifySearchUrl)
    .filter(Boolean);
  const allLinks = exactLinks.length ? exactLinks : searchLinks;

  if (allLinks.length) {
    const actions = el('div', { class: 'actions' });
    actions.append(
      button('Copy all links', {
        class: 'btn btn-primary',
        icon: 'copy',
        copy: allLinks.join('\n'),
      }),
    );
    panel.append(actions);
  }

  if (!data.credentialsConfigured) {
    panel.append(
      el('p', {
        class: 'action-note',
        text: 'Exact matches need an optional Spotify API key, so every row opens a Spotify search instead.',
      }),
    );
  }
  if (data.spotifyError) {
    panel.append(el('p', { class: 'action-note', text: data.spotifyError }));
  }

  if (tracks.length) {
    const list = el('div', { class: 'tracklist', role: 'list' });
    for (const track of tracks) list.append(reverseTrackRow(track));
    panel.append(list);
  } else {
    panel.append(el('p', { class: 'muted-copy', text: 'This playlist is empty.' }));
  }

  els.collection.replaceChildren(panel);
  els.collection.hidden = false;
}

function renderSearch(data) {
  const results = Array.isArray(data.results) ? data.results : [];
  const panel = el('div', { class: 'panel search-panel is-entering' });

  panel.append(
    el('h2', { class: 'panel-title', text: 'Results from YouTube' }),
    el('p', {
      class: 'panel-copy',
      text: `This is a direct YouTube search for “${data.query || ''}”.`,
    }),
  );

  if (results.length) {
    const list = el('div', { class: 'tracklist', role: 'list' });
    for (const result of results) list.append(searchRow(result));
    panel.append(list);
  } else {
    panel.append(
      el('p', { class: 'muted-copy', text: 'No results came back. Try a different search.' }),
    );
  }

  els.search.replaceChildren(panel);
  els.search.hidden = false;
}

function renderError(code, message, query) {
  const titles = {
    BAD_INPUT: 'That link is not one we can read.',
    NOT_FOUND: 'That link is private or gone.',
    UPSTREAM: 'Could not reach the resolver.',
    TIMEOUT: 'That took too long.',
  };
  const bodies = {
    BAD_INPUT:
      message ||
      'Paste a track, album or playlist link from Spotify or YouTube Music, a spotify: URI, or a 22 character Spotify ID.',
    NOT_FOUND:
      'It may have been deleted, made private, or copied incompletely. Open the app it came from, use Share, and paste the link again.',
    UPSTREAM: 'Spotify or YouTube did not answer. Try again in a moment.',
    TIMEOUT: 'The request ran out of time. Try again, or search YouTube Music directly.',
  };

  const panel = el('div', {
    class: 'panel status-panel',
    role: code === 'BAD_INPUT' ? 'status' : 'alert',
  });
  panel.append(
    el('h2', { class: 'panel-title', text: titles[code] || 'Could not resolve that link.' }),
    el('p', { class: 'panel-copy', text: bodies[code] || message || 'Try another link.' }),
  );

  const actions = el('div', { class: 'actions' });
  if (code === 'UPSTREAM' || code === 'TIMEOUT') {
    actions.append(
      linkButton('Search YouTube Music', escapeSearchUrl(query), {
        class: 'btn btn-primary',
        icon: 'search',
      }),
      button('Try again', {
        class: 'btn btn-secondary',
        icon: 'reload',
        onClick: () => resolveCurrent(),
      }),
    );
  } else if (code === 'NOT_FOUND') {
    actions.append(
      button('Choose another link', {
        class: 'btn btn-secondary',
        icon: 'clipboard',
        onClick: () => {
          els.input.focus();
          els.input.select();
        },
      }),
    );
  }

  if (actions.childElementCount) panel.append(actions);

  els.status.replaceChildren(panel);
  els.status.hidden = false;

  if (code === 'BAD_INPUT' || code === 'NOT_FOUND') {
    requestAnimationFrame(() => {
      els.input.focus({ preventScroll: true });
      els.input.select();
    });
  }
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item === 'object')
      .slice(0, HISTORY_LIMIT);
  } catch {
    return [];
  }
}

function saveHistory(items) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, HISTORY_LIMIT)));
  } catch {
    // Storage can be unavailable in private windows. History is optional.
  }
}

function renderHistory() {
  const items = loadHistory();
  els.historySection.hidden = items.length === 0;
  els.historyList.replaceChildren();

  for (const item of items) {
    const direction =
      item.direction ||
      (String(item.type || '').startsWith('youtube') ? 'YOUTUBE' : 'SPOTIFY');
    const main = el('span', { class: 'history-main' });
    main.append(
      el('span', {
        class: 'history-title',
        text: item.title || item.clean || 'Untitled',
      }),
      el('span', { class: 'history-tag', text: direction }),
    );

    const buttonNode = el('button', {
      class: 'history-item',
      type: 'button',
      title: item.clean || item.raw || '',
    });
    buttonNode.append(main);
    buttonNode.addEventListener('click', () => {
      els.input.value = item.raw || item.clean || '';
      updateHint();
      resolveCurrent();
    });

    const listItem = el('li');
    listItem.append(buttonNode);
    els.historyList.append(listItem);
  }
}

function pushHistory(data) {
  if (!data?.input?.clean || (!data.spotify && !data.source)) return;

  const entry = {
    title:
      data.spotify?.name ||
      data.source?.title ||
      data.source?.name ||
      data.input.raw ||
      data.input.clean,
    type: data.kind,
    direction: String(data.kind || '').startsWith('youtube') ? 'YOUTUBE' : 'SPOTIFY',
    raw: data.input.clean,
    clean: data.input.clean,
    at: Date.now(),
  };

  const items = loadHistory().filter((item) => item.clean !== entry.clean);
  items.unshift(entry);
  saveHistory(items);
  renderHistory();
}

function renderResult(data) {
  if (data.kind === 'track') renderTrack(data);
  else if (data.kind === 'youtube-track') renderYouTubeTrack(data);
  else if (data.kind === 'youtube-playlist') renderYouTubePlaylist(data);
  else if (data.kind === 'search') renderSearch(data);
  else renderCollection(data);

  if (data.input) renderStrip(data.input);
  if (data.kind !== 'search') pushHistory(data);
}

async function resolveCurrent() {
  const value = els.input.value.trim();
  clearTimeout(state.debounceTimer);

  if (!value) {
    clearOutputs();
    els.strip.hidden = true;
    els.hint.hidden = false;
    els.hint.textContent = 'Paste a Spotify or YouTube Music link, or type a song name first.';
    els.input.focus();
    return;
  }

  if (state.controller) state.controller.abort();
  const controller = new AbortController();
  state.controller = controller;
  const requestId = state.requestId + 1;
  state.requestId = requestId;

  setBusy(true);
  clearOutputs();
  els.strip.hidden = true;
  els.hint.hidden = true;

  try {
    const response = await fetch(`/api/resolve?q=${encodeURIComponent(value)}`, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    const data = await response.json().catch(() => null);

    if (requestId !== state.requestId) return;

    if (!response.ok || !data || !data.kind) {
      const code = data?.error?.code || data?.code || 'UPSTREAM';
      const message =
        data?.error?.message || data?.message || 'The resolver did not return a result.';
      renderError(code, message, value);
      return;
    }

    renderResult(data);
  } catch (error) {
    if (error?.name === 'AbortError') return;
    if (requestId !== state.requestId) return;
    renderError(
      'UPSTREAM',
      'The resolver could not be reached. Check the connection and try again.',
      value,
    );
  } finally {
    if (requestId === state.requestId) {
      setBusy(false);
      updateHint();
    }
  }
}

function init() {
  for (const node of document.querySelectorAll('[data-icon]')) {
    const name = node.getAttribute('data-icon');
    if (name && !node.querySelector('svg')) node.prepend(icon(name, 16));
  }

  renderHistory();
  updateHint();

  els.copyClean.addEventListener('click', () => confirmCopy(els.copyClean));

  els.form.addEventListener('submit', (event) => {
    event.preventDefault();
    resolveCurrent();
  });

  els.input.addEventListener('paste', () => {
    lastPasteAt = Date.now();
  });

  els.input.addEventListener('input', () => {
    clearTimeout(state.debounceTimer);
    const value = els.input.value.trim();
    updateHint();

    if (!value) {
      clearOutputs();
      els.strip.hidden = true;
      updateHint();
      return;
    }

    const pasted = Date.now() - lastPasteAt < 600;
    if (looksLikeLink(value) || pasted) {
      const scheduled = value;
      state.debounceTimer = setTimeout(() => {
        if (els.input.value.trim() === scheduled) resolveCurrent();
      }, 350);
    }
  });

  els.paste.addEventListener('click', async () => {
    if (!navigator.clipboard?.readText) {
      els.input.focus();
      els.hint.hidden = false;
      els.hint.textContent = 'Clipboard access is blocked. Focus the field and press Ctrl+V or Cmd+V.';
      return;
    }

    try {
      const text = String(await navigator.clipboard.readText()).trim();
      if (!text) {
        els.input.focus();
        els.hint.hidden = false;
        els.hint.textContent = 'The clipboard is empty. Paste a link or type a song name.';
        return;
      }
      els.input.value = text;
      updateHint();
      resolveCurrent();
    } catch {
      els.input.focus();
      els.input.select();
      els.hint.hidden = false;
      els.hint.textContent = 'Clipboard access is blocked. Focus the field and press Ctrl+V or Cmd+V.';
    }
  });

  els.clearHistory.addEventListener('click', () => {
    try {
      localStorage.removeItem(HISTORY_KEY);
    } catch {
      // Ignore unavailable storage.
    }
    renderHistory();
    els.input.focus();
  });
}

init();
