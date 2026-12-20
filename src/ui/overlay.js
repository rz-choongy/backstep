/* global backstep */
const edge = document.getElementById('edge');
const layer = document.getElementById('fx');
const LABEL = {
  left_click: 'Click', right_click: 'Right-click', double_click: 'Double-click', triple_click: 'Triple-click', middle_click: 'Middle-click',
  file: 'File', left_click_drag: 'Drag', scroll: 'Scroll', mouse_move: null, type: 'Typing', key: 'Key', hold_key: 'Hold', zoom: null, screenshot: null, wait: null, cursor_position: null,
};
function spawn(el, ms) {
  layer.appendChild(el);
  setTimeout(() => el.remove(), ms);
}
function shortPaths(t) {
  return String(t).replace(/~?\/?(?:[^\s/]+\/)+[^\s/]*/g, (p) => p.split('/').filter(Boolean).slice(-2).join('/'));
}
function clip(s, n) {
  s = String(s).replace(/\s+/g, ' ');
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
backstep.on('fx', (e) => {
  if (e.kind === 'working') edge.className = 'edge on';
  if (e.kind === 'idle') edge.className = 'edge';
  if (e.kind === 'rewind') {
    edge.className = 'edge rewind';
    const s = document.createElement('div');
    s.className = 'sweep';
    spawn(s, 1000);
  }
  if (e.kind !== 'action') return;
  const label = LABEL[e.name];
  if (label === null) return;
  const text = e.name === 'file' ? shortPaths(e.text) : e.name === 'type' ? `Typing “${clip(e.text || '', 40)}”` : e.name === 'key' ? `Key ${e.text || ''}` : label || e.name;
  if (e.at) {
    const h = document.createElement('div');
    h.className = 'hit';
    h.style.left = `${e.at.x * 100}vw`;
    h.style.top = `${e.at.y * 100}vh`;
    h.innerHTML = '<div class="ring"></div><div class="ring two"></div><div class="dot"></div><div class="tag"></div>';
    h.querySelector('.tag').textContent = text;
    spawn(h, 1700);
  } else {
    const p = document.createElement('div');
    p.className = 'pill';
    p.textContent = text;
    spawn(p, 1700);
  }
});
