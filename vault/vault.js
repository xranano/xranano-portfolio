(() => {
  const $ = (id) => document.getElementById(id);
  const { startRegistration, startAuthentication } = window.SimpleWebAuthnBrowser;
  const IDLE = 10 * 60_000;

  let items = [];
  let editing = null;
  let unlocked = false;
  let lastActive = Date.now();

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

  const say = (text, isError = false) => {
    $('message').textContent = text;
    $('message').className = isError ? 'error' : 'muted';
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

  function renderItems() {
    const q = $('search').value.trim().toLowerCase();
    const shown = items
      .filter((i) => `${i.title}\n${i.body || ''}`.toLowerCase().includes(q))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    $('items').replaceChildren(...shown.map((i) => {
      const remove = ['Delete', () => removeItem(i), i.title];
      if (i.kind === 'note') return row(i.title, `Note, ${date(i.updatedAt)}`, () => edit(i), [remove]);
      if (!i.ready) return row(i.title, 'Upload did not finish', null, [remove]);
      return row(i.title, `File, ${size(i.size)}, ${date(i.updatedAt)}`, null, [['Download', () => download(i), i.title], remove]);
    }));
    $('empty').hidden = shown.length > 0;
    $('empty').textContent = q ? 'Nothing matches that search.' : 'Nothing here yet. Add a note or a file.';
  }

  async function refresh() {
    const data = await callJson('items');
    items = data.items;
    renderItems();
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

  async function upload(files) {
    try {
      for (const file of files) {
        say(`Uploading ${file.name}…`);
        const f = await callJson('start-file', { name: file.name, size: file.size });
        for (let n = 0; n < f.chunks; n++) {
          await call('chunk', file.slice(n * f.chunkSize, (n + 1) * f.chunkSize), `&id=${f.id}&n=${n}`);
          lastActive = Date.now();
          say(`Uploading ${file.name}… ${Math.round(((n + 1) / f.chunks) * 100)}%`);
        }
        await call('finish-file', { id: f.id });
      }
      say(files.length === 1 ? 'File added.' : `${files.length} files added.`);
    } catch (e) {
      say(explain(e), true);
    }
    if (unlocked) await refresh().catch((e) => say(explain(e), true));
  }

  async function download(item) {
    const parts = [];
    for (let n = 0; n < item.chunks; n++) {
      parts.push(await (await call('chunk', undefined, `&id=${item.id}&n=${n}`)).blob());
      lastActive = Date.now();
    }
    const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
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
    $('vault').hidden = !open;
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
  }

  async function lock() {
    if (changed()) {
      try { await request('save-note', { id: editing.id, title: $('title').value, body: $('body').value }); } catch { /* locking matters more than the draft */ }
    }
    items = [];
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

  $('lock').addEventListener('click', lock);
  $('new-note').addEventListener('click', () => edit(null));
  $('add-file').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', async () => {
    const files = [...$('file').files];
    $('file').value = '';
    if (!files.length) return;
    $('add-file').disabled = true;
    await upload(files);
    $('add-file').disabled = false;
  });
  $('search').addEventListener('input', renderItems);
  $('add-passkey').addEventListener('click', () => run($('add-passkey'), async () => {
    await createPasskey();
    say('Passkey added.');
    await refresh();
  }));

  const idleCheck = () => { if (unlocked && Date.now() - lastActive > IDLE) lock(); };
  setInterval(idleCheck, 15_000);
  document.addEventListener('visibilitychange', idleCheck);
  for (const type of ['pointerdown', 'keydown', 'scroll']) {
    addEventListener(type, () => { idleCheck(); lastActive = Date.now(); }, { passive: true, capture: true });
  }
  addEventListener('beforeunload', (e) => { if (changed()) e.preventDefault(); });
  // The back button can restore an unlocked page from memory.
  addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

  showGate();
})();
