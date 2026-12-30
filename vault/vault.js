(() => {
  const $ = (id) => document.getElementById(id);
  const { startRegistration, startAuthentication } = window.SimpleWebAuthnBrowser;
  const IDLE = 10 * 60_000;

  let items = [];
  let editing = null;
  let unlocked = false;
  let lastActive = Date.now();

  // Keeps every open vault tab in step: locking one locks all, and using one keeps the others open.
  const tabs = new BroadcastChannel('vault');
  let lastShared = 0;

  async function request(action, body, params = '') {
    const raw = body instanceof Blob;
    const res = await fetch(`/api/vault?action=${action}${params}`, body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' },
      body: raw ? body : JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw Object.assign(new Error(data.error || 'Something went wrong. Try again.'), { status: res.status });
    }
    return res;
  }

  async function signIn() {
    const optionsJSON = await (await request('login-options', {})).json();
    await request('login-verify', { response: await startAuthentication({ optionsJSON }) });
  }

  // If the session ran out, ask for the passkey again and retry, so nothing typed is lost.
  async function call(...args) {
    try {
      return await request(...args);
    } catch (e) {
      if (e.status !== 401) throw e;
      await signIn();
      return request(...args);
    }
  }
  const callJson = async (...args) => (await call(...args)).json();

  const explain = (e) => (e.name === 'NotAllowedError' || e.name === 'AbortError')
    ? 'The passkey request was cancelled or timed out.'
    : e.name === 'InvalidStateError' ? 'This device already has a passkey for the vault.' : e.message;

  const deviceName = () => {
    const ua = navigator.userAgent;
    return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
      : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Passkey';
  };

  async function createPasskey(code) {
    const optionsJSON = await (await (code ? request : call)('register-options', { code })).json();
    const response = await startRegistration({ optionsJSON });
    await request('register-verify', { response, name: deviceName() });
  }

  const editingFiles = () => location.hash === '#id-files';
  const onIdPage = () => editingFiles() || location.hash === '#id-information';
  const say = (text, isError = false) => {
    for (const id of ['message', 'id-message']) {
      $(id).textContent = text;
      $(id).className = isError ? 'error' : 'muted';
    }
  };

  const date = (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const size = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;

  function row(title, detail, onOpen, buttons) {
    const li = document.createElement('li');
    const main = document.createElement(onOpen ? 'button' : 'div');
    main.className = 'item';
    if (onOpen) { main.type = 'button'; main.addEventListener('click', onOpen); }
    const strong = document.createElement('strong');
    strong.textContent = title;
    const span = document.createElement('span');
    span.textContent = detail;
    main.append(strong, span);
    li.append(main);
    for (const [label, action, name] of buttons) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn quiet' + (label === 'Download' ? '' : ' danger');
      b.textContent = label;
      b.setAttribute('aria-label', `${label} ${name}`);
      b.addEventListener('click', () => run(b, action));
      li.append(b);
    }
    return li;
  }

  async function run(button, action) {
    button.disabled = true;
    try { await action(); } catch (e) { say(explain(e), true); } finally { button.disabled = false; }
  }

  const fileRow = (i) => {
    const remove = ['Delete', () => removeItem(i), i.title];
    return i.ready
      ? row(i.title, `File, ${size(i.size)}, ${date(i.updatedAt)}`, null, [['Download', () => download(i), i.title], remove])
      : row(i.title, 'Upload did not finish', null, [remove]);
  };

  function renderItems() {
    const q = $('search').value.trim().toLowerCase();
    const shown = items
      .filter((i) => i.folder !== 'id' && `${i.title}\n${i.body || ''}`.toLowerCase().includes(q))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    $('items').replaceChildren(...shown.map((i) => {
      if (i.kind !== 'note') return fileRow(i);
      return row(i.title, `Note, ${date(i.updatedAt)}`, () => edit(i), [['Delete', () => removeItem(i), i.title]]);
    }));
    $('empty').hidden = shown.length > 0;
    $('empty').textContent = q ? 'Nothing matches that search.' : 'Nothing here yet. Add a note or a file.';
  }

  async function refresh() {
    const data = await callJson('items');
    items = data.items;
    renderItems();
    await renderIdPage();
    $('passkeys').replaceChildren(...data.passkeys.map((p) =>
      row(p.name, `Added ${date(p.createdAt)}${p.current ? ', used for this session' : ''}`, null,
        data.passkeys.length > 1 && !p.current ? [['Remove', () => removePasskey(p), p.name]] : [])));
  }

  async function removeItem(item) {
    if (!confirm(`Delete “${item.title}”? This cannot be undone.`)) return;
    await call('delete', { id: item.id });
    say('');
    await refresh();
  }

  async function removePasskey(p) {
    if (!confirm(`Remove the passkey “${p.name}”? It will no longer open the vault.`)) return;
    await call('delete-passkey', { id: p.id });
    await refresh();
  }

  // ---- ID information ----
  const isHtml = (i) => /\.html?$/i.test(i.title);
  const baseName = (path) => {
    const name = path.split(/[?#]/)[0].split(/[\\/]/).pop();
    try { return decodeURIComponent(name).toLowerCase(); } catch { return name.toLowerCase(); }
  };
  const imageType = (name) => {
    const ext = name.split('.').pop().toLowerCase();
    return `image/${{ jpg: 'jpeg', svg: 'svg+xml' }[ext] || ext}`;
  };
  const dataUrl = (blob) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

  // Fills the window with the uploaded page unless its files are being edited.
  function layoutIdPage() {
    $('view-id').hidden = $('id-page').hidden;
    document.body.classList.toggle('reading', unlocked && onIdPage() && !editingFiles() && !$('id-page').hidden);
    document.title = unlocked && onIdPage() ? 'ID information' : 'Vault — Anano Kutchava';
    fitIdPage();
  }

  // Makes the frame as tall as its content, so the whole page scrolls like a normal website and
  // runs underneath the phone browser's toolbar. The surroundings take the page's own colour.
  // The frame may be read from here, but its sandbox still stops scripts from running in it.
  function fitIdPage() {
    const frame = $('id-page');
    const doc = frame.contentDocument;
    const reading = document.body.classList.contains('reading') && doc?.body;
    let color = '';
    if (reading) {
      frame.style.height = '';
      const height = doc.documentElement.scrollHeight;
      if (height > frame.clientHeight) frame.style.height = `${height}px`;
      color = [doc.body, doc.documentElement].map((el) => getComputedStyle(el).backgroundColor)
        .find((c) => c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)') || '#fff';
    }
    document.documentElement.style.background = color;
    document.body.style.background = color;
    document.querySelector('meta[name=theme-color]').content = color || '#E7E7EA';
  }

  let shownId = '';
  // A new frame each time: changing an existing one adds a history step and breaks the back arrow.
  function setIdPage(html) {
    const frame = $('id-page').cloneNode(false);
    frame.hidden = !html;
    frame.addEventListener('load', fitIdPage);
    if (html) frame.srcdoc = html; else frame.removeAttribute('srcdoc');
    $('id-page').replaceWith(frame);
    layoutIdPage();
  }
  function clearIdPage() {
    shownId = '';
    setIdPage('');
  }

  // Shows the uploaded HTML in a sandboxed frame, with its images filled in by file name.
  async function renderIdPage() {
    const files = items.filter((i) => i.folder === 'id').sort((a, b) => b.updatedAt - a.updatedAt);
    $('id-list').replaceChildren(...files.map(fileRow));
    const ready = files.filter((i) => i.ready);
    const page = ready.find(isHtml);
    $('id-empty').hidden = !!page;
    if (!page) return clearIdPage();
    const version = ready.map((i) => i.id).join();
    if (!unlocked || !onIdPage() || version === shownId) return;
    shownId = version;
    try {
      const doc = new DOMParser().parseFromString(await (await fetchFile(page)).text(), 'text/html');
      const images = new Map();
      for (const i of ready.filter((f) => !isHtml(f))) {
        images.set(i.title.toLowerCase(), await dataUrl(await fetchFile(i, imageType(i.title))));
      }
      const missing = new Set();
      for (const img of doc.querySelectorAll('img[src]')) {
        const src = img.getAttribute('src');
        if (src.startsWith('data:')) continue;
        const found = images.get(baseName(src));
        if (found) { img.src = found; img.removeAttribute('srcset'); } else missing.add(baseName(src));
      }
      const fill = (css) => css.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (all, q, path) => {
        const found = images.get(baseName(path));
        return found ? `url("${found}")` : all;
      });
      for (const s of doc.querySelectorAll('style')) s.textContent = fill(s.textContent);
      for (const el of doc.querySelectorAll('[style]')) el.setAttribute('style', fill(el.getAttribute('style')));
      if (!unlocked || shownId !== version) return;
      // Drops the browser's default white margin. It comes first, so the page's own CSS still wins.
      const reset = doc.createElement('style');
      reset.textContent = 'body { margin: 0 }';
      doc.head.prepend(reset);
      setIdPage('<!doctype html>' + doc.documentElement.outerHTML);
      if (missing.size) say(`The HTML uses images that are not here yet: ${[...missing].join(', ')}`, true);
    } catch (e) {
      clearIdPage();
      say(explain(e), true);
    }
  }

  async function upload(files, folder) {
    try {
      for (const file of files) {
        say(`Uploading ${file.name}…`);
        const f = await callJson('start-file', { name: file.name, size: file.size, folder });
        for (let n = 0; n < f.chunks; n++) {
          await call('chunk', file.slice(n * f.chunkSize, (n + 1) * f.chunkSize), `&id=${f.id}&n=${n}`);
          lastActive = Date.now();
          say(`Uploading ${file.name}… ${Math.round(((n + 1) / f.chunks) * 100)}%`);
        }
        await call('finish-file', { id: f.id });
        // On the ID page a file with the same name replaces the old one.
        if (folder) for (const old of items.filter((i) => i.folder === folder && i.title.toLowerCase() === file.name.toLowerCase())) {
          await call('delete', { id: old.id });
        }
      }
      say(files.length === 1 ? 'File added.' : `${files.length} files added.`);
    } catch (e) {
      say(explain(e), true);
    }
    if (unlocked) await refresh().catch((e) => say(explain(e), true));
  }

  async function fetchFile(item, type = 'application/octet-stream') {
    const parts = [];
    for (let n = 0; n < item.chunks; n++) {
      parts.push(await (await call('chunk', undefined, `&id=${item.id}&n=${n}`)).blob());
      lastActive = Date.now();
    }
    return new Blob(parts, { type });
  }

  async function download(item) {
    const url = URL.createObjectURL(await fetchFile(item));
    const a = document.createElement('a');
    a.href = url;
    a.download = item.title;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  // ---- Notes ----
  function edit(item) {
    editing = item || { title: '', body: '' };
    $('title').value = editing.title;
    $('body').value = editing.body;
    $('note-error').textContent = '';
    $('editor').showModal();
    (item ? $('body') : $('title')).focus();
  }
  const changed = () => editing && ($('title').value !== editing.title || $('body').value !== editing.body);
  function closeEditor() {
    editing = null;
    $('note').reset();
    if ($('editor').open) $('editor').close();
  }
  const saveNote = () => call('save-note', { id: editing.id, title: $('title').value, body: $('body').value });
  const cancelEdit = () => { if (!changed() || confirm('Discard your changes?')) closeEditor(); };

  $('note').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('note').querySelector('[type=submit]');
    button.disabled = true;
    $('note-error').textContent = '';
    try {
      await saveNote();
      closeEditor();
      say('');
      await refresh();
    } catch (err) {
      (editing ? $('note-error') : $('message')).textContent = explain(err);
    } finally {
      button.disabled = false;
    }
  });
  $('cancel').addEventListener('click', cancelEdit);
  $('editor').addEventListener('cancel', (e) => { e.preventDefault(); cancelEdit(); });

  // ---- Locking ----
  function show(open) {
    unlocked = open;
    $('gate').hidden = open;
    $('vault').hidden = !open || onIdPage();
    $('id-view').hidden = !open || !onIdPage();
    layoutIdPage();
    $('lock').hidden = !open;
  }

  async function showGate(error = '') {
    show(false);
    $('gate-error').textContent = error;
    try {
      const s = await (await request('status')).json();
      if (s.unlocked) return await enter();
      $('unlock').hidden = !s.enrolled;
      $('setup').hidden = !s.canSetUp;
      $('gate-text').textContent = s.canSetUp
        ? (s.enrolled ? 'Unlock, or enter the new setup code to add a passkey.' : 'Enter your setup code to create the first passkey.')
        : s.enrolled ? 'Private. Only the owner’s passkey opens it.' : 'The vault has not been set up yet.';
    } catch (e) {
      $('gate-text').textContent = 'The vault could not be reached.';
      $('gate-error').textContent = explain(e);
    }
  }

  async function enter() {
    lastActive = Date.now();
    await refresh();
    $('gate-error').textContent = '';
    show(true);
    renderIdPage();
  }

  async function lock(fromOtherTab = false) {
    if (!fromOtherTab) {
      tabs.postMessage('lock');
      // Gives other tabs a moment to send an unsaved note before the session ends.
      await new Promise((r) => setTimeout(r, 200));
    }
    if (changed()) {
      try { await request('save-note', { id: editing.id, title: $('title').value, body: $('body').value }); } catch { /* locking matters more than the draft */ }
    }
    items = [];
    clearIdPage();
    $('id-list').replaceChildren();
    closeEditor();
    $('search').value = '';
    $('items').replaceChildren();
    $('passkeys').replaceChildren();
    say('');
    show(false);
    let error = '';
    try { await request('lock', {}); } catch { error = 'The session could not be ended. Close this tab, or reconnect and lock again.'; }
    if (error) { $('gate-error').textContent = error; $('unlock').hidden = false; } else await showGate();
  }

  $('unlock').addEventListener('click', async () => {
    $('unlock').disabled = true;
    $('gate-error').textContent = '';
    try { await signIn(); await enter(); } catch (e) { $('gate-error').textContent = explain(e); }
    $('unlock').disabled = false;
  });

  $('setup').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('setup').querySelector('button');
    button.disabled = true;
    $('gate-error').textContent = '';
    try {
      await createPasskey($('code').value);
      $('code').value = '';
      await enter();
    } catch (err) { $('gate-error').textContent = explain(err); }
    button.disabled = false;
  });

  $('lock').addEventListener('click', () => lock());
  tabs.addEventListener('message', (e) => {
    if (e.data === 'active') lastActive = Date.now();
    if (e.data === 'lock' && unlocked) lock(true);
  });
  $('new-note').addEventListener('click', () => edit(null));
  for (const [button, input, folder] of [['add-file', 'file'], ['add-id-file', 'id-file', 'id']]) {
    $(button).addEventListener('click', () => $(input).click());
    $(input).addEventListener('change', async () => {
      const files = [...$(input).files];
      $(input).value = '';
      if (!files.length) return;
      $(button).disabled = true;
      await upload(files, folder);
      $(button).disabled = false;
    });
  }
  addEventListener('hashchange', () => {
    if (!unlocked) return;
    say('');
    show(true);
    scrollTo(0, 0);
    renderIdPage();
  });
  $('search').addEventListener('input', renderItems);
  $('add-passkey').addEventListener('click', () => run($('add-passkey'), async () => {
    await createPasskey();
    say('Passkey added.');
    await refresh();
  }));

  let fittedWidth = innerWidth;
  addEventListener('resize', () => {
    // Phones also fire this when the toolbar slides away; only a new width changes the layout.
    if (innerWidth !== fittedWidth) { fittedWidth = innerWidth; fitIdPage(); }
  });

  const idleCheck = () => { if (unlocked && Date.now() - lastActive > IDLE) lock(); };
  setInterval(idleCheck, 15_000);
  document.addEventListener('visibilitychange', idleCheck);
  for (const type of ['pointerdown', 'keydown', 'scroll']) {
    addEventListener(type, () => {
      idleCheck();
      lastActive = Date.now();
      if (unlocked && lastActive - lastShared > 5000) { lastShared = lastActive; tabs.postMessage('active'); }
    }, { passive: true, capture: true });
  }
  addEventListener('beforeunload', (e) => { if (changed()) e.preventDefault(); });
  // The back button can restore an unlocked page from memory.
  addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

  showGate();
})();
