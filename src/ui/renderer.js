/* global backstep */
const $ = (id) => document.getElementById(id);
const input = $('input');
let busy = false;
let lastState;
let settingsOpen = false;
let approving = false;
const seenSteps = new Set();
const wasUndone = new Set();
let firstRender = true;

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}
function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}
const EXAMPLES = ['Tidy my Downloads by file type', 'Rename the screenshots on my Desktop by date', 'Draft a reply to the open email, don’t send'];
const STATUS = { running: 'working…', done: 'done', stopped: 'stopped', error: 'error', undone: 'undone', 'partly-undone': 'partly undone' };

function render(state) {
  busy = state.busy;
  lastState = state;
  if (state.setupNeeded && !settingsOpen) openSettings();
  $('hotkey').dataset.mode = state.settings.mode;
  $('hotkey').textContent = `${state.settings.mode === 'auto' ? 'Auto' : 'Careful'} · ${state.platform === 'darwin' ? '⌘⇧Space' : 'Ctrl+Shift+Space'}`;
  $('go').disabled = busy;
  $('stop').hidden = !busy;
  if (!busy) {
    $('status').textContent = '';
    $('status').classList.remove('working');
  }

  const tl = $('timeline');
  if (!state.runs.length) {
    tl.innerHTML = `<div class="empty">
      <div class="empty-mark">↶</div>
      <p>Ask for anything. Every step lands here, and you can take it back.</p>
      <div class="chips">${EXAMPLES.map((x) => `<button class="chip" data-example="${esc(x)}">${esc(x)}</button>`).join('')}</div>
    </div>`;
    firstRender = false;
    return;
  }
  tl.innerHTML = state.runs
    .map((run) => {
      const rev = run.steps.filter((s) => s.inverse && !s.undone).length;
      const canUndo = !busy && run.status !== 'running' && rev > 0;
      const steps = run.steps
        .map((s) => {
          let cls = `${s.inverse ? 'rev' : 'norev'}${s.undone ? ' done' : ''}`;
          let style = '';
          if (!firstRender && !seenSteps.has(s.id)) cls += ' enter';
          if (s.undone && !wasUndone.has(s.id) && !firstRender) {
            // Rewind: newest step strikes through first.
            const order = run.steps.length - 1 - run.steps.indexOf(s);
            cls += ' rewinding';
            style = ` style="animation-delay:${order * 70}ms"`;
          }
          const dot = s.inverse ? '↺' : '·';
          const back = s.inverse && !s.undone && canUndo ? `<button data-run="${run.id}" data-step="${s.id}" title="Undo this step and everything after it">back to here</button>` : '';
          const err = s.undoError ? `<div class="err">${esc(s.undoError)}</div>` : '';
          return `<li class="step ${cls}"${style} title="${s.inverse ? 'Can be undone' : "Can't be undone automatically"}"><span class="dot">${dot}</span><span class="txt">${esc(s.summary)}</span>${back}</li>${err}`;
        })
        .join('');
      const live = run.status === 'running' ? ' live' : '';
      return `<div class="run ${run.status === 'undone' ? 'undone' : ''}${live}">
        <div class="run-head">
          ${run.before ? `<img src="data:image/png;base64,${run.before}" alt="Screen before">` : ''}
          <div class="run-title"><b>${esc(run.prompt)}</b>
            <div class="run-meta">${ago(run.startedAt)} · ${STATUS[run.status] || run.status} · ${run.steps.length} step${run.steps.length === 1 ? '' : 's'}${rev ? `, ${rev} undoable` : ''}</div>
            ${run.note ? `<div class="run-meta">${esc(run.note)}</div>` : ''}
          </div>
          ${canUndo ? `<button data-run="${run.id}">Undo</button>` : ''}
        </div>
        ${steps ? `<ul class="steps">${steps}</ul>` : ''}
      </div>`;
    })
    .join('');
  for (const r of state.runs) for (const st of r.steps) {
    seenSteps.add(st.id);
    if (st.undone) wasUndone.add(st.id);
  }
  firstRender = false;
}

$('timeline').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-example]');
  if (chip) {
    input.value = chip.dataset.example;
    input.focus();
    return;
  }
  const b = e.target.closest('button[data-run]');
  if (!b) return;
  backstep.undo(Number(b.dataset.run), b.dataset.step ? Number(b.dataset.step) : undefined);
});
$('ask').addEventListener('submit', (e) => {
  e.preventDefault();
  const t = input.value.trim();
  if (!t || busy) return;
  input.value = '';
  $('say').hidden = true;
  backstep.submit(t);
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('ask').requestSubmit();
  }
  if (e.key === 'Escape' && !approving) backstep.hide();
});
$('stop').addEventListener('click', () => backstep.stop());
$('hide').addEventListener('click', () => backstep.hide());
function fillPreset(name, keepValues) {
  const p = lastState.presets[name];
  $('urlrow').hidden = p.baseUrl === '' && name === 'claude';
  $('keyrow').hidden = !p.needsKey;
  $('model').placeholder = p.model || 'model name, as your server calls it';
  $('baseUrl').placeholder = p.baseUrl || '';
  if (!keepValues) {
    $('model').value = '';
    $('baseUrl').value = '';
  }
}
function openSettings() {
  if (!lastState) return;
  settingsOpen = true;
  const st = lastState.settings;
  $('preset').innerHTML = Object.entries(lastState.presets).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('');
  $('preset').value = st.preset;
  $('model').value = st.model;
  $('baseUrl').value = st.baseUrl;
  $('mode').value = st.mode;
  $('key').value = '';
  fillPreset(st.preset, true);
  $('settings').hidden = false;
}
$('gear').addEventListener('click', () => {
  if (settingsOpen) {
    settingsOpen = false;
    $('settings').hidden = true;
  } else openSettings();
});
$('preset').addEventListener('change', () => fillPreset($('preset').value, false));
$('savesettings').addEventListener('click', () => {
  backstep.setSettings({ preset: $('preset').value, model: $('model').value.trim(), baseUrl: $('baseUrl').value.trim(), mode: $('mode').value, key: $('key').value });
  $('key').value = '';
  settingsOpen = false;
  $('settings').hidden = true;
});

function decide(d) {
  if (!approving) return;
  approving = false;
  backstep.decide(d);
}
$('allow').addEventListener('click', () => decide('allow'));
$('allow-rest').addEventListener('click', () => decide('allow-rest'));
$('deny').addEventListener('click', () => decide('deny'));
document.addEventListener('keydown', (e) => {
  if (!approving) return;
  if (e.key === 'Enter') { e.preventDefault(); decide('allow'); }
  if (e.key === 'Escape') { e.preventDefault(); decide('deny'); }
});
backstep.on('approve', (ask) => {
  approving = !!ask;
  $('approve').hidden = !ask;
  if (!ask) return;
  $('approve-what').textContent = ask.summary;
  $('approve-preview').innerHTML = ask.preview
    ? `<img src="data:image/png;base64,${ask.preview}" alt="Where it will click">${ask.point ? `<span class="pin" style="left:${ask.point.x / 2}px;top:${ask.point.y / 2}px"></span>` : ''}`
    : '';
  $('allow').focus();
});

backstep.on('state', render);
backstep.on('say', (t) => {
  $('say').textContent = t;
  $('say').hidden = false;
});
backstep.on('status', (t) => {
  $('status').textContent = t.split('\n')[0];
  $('status').classList.add('working');
});
backstep.on('rewind', () => {
  const m = document.querySelector('.mark');
  m.classList.remove('spin');
  void m.offsetWidth;
  m.classList.add('spin');
});
backstep.on('focus-input', () => input.focus());
// Dev demo: type like a person, then submit.
backstep.on('demo-type', async (text) => {
  input.focus();
  input.value = '';
  for (const ch of text) {
    input.value += ch;
    await new Promise((r) => setTimeout(r, 45 + Math.random() * 50));
  }
  await new Promise((r) => setTimeout(r, 450));
  $('ask').requestSubmit();
  backstep.demoTyped();
});
backstep.ready();
