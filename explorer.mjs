import {listen, setAudioMix, stopAudio, updateAudioResponse} from './listen.mjs?v=6';
import {camera, drawPanorama, glideDirection, nearestIncidence, receiverScreen, unit} from './world.mjs?v=4';

const ui = Object.fromEntries([...document.querySelectorAll('[id]')].map(node => [node.id, node]));
const state = {incidences: [], points: [], yaw: 0, pitch: -16, zoom: 1, shiftX: 0, shiftZ: 0, selected: null, response: null};
let byId;
let poleAsset;
const number = new Intl.NumberFormat('en');
const degrees = value => `${value}°`;
const signed = value => `${value >= 0 ? '+' : '−'}${Math.abs(value).toFixed(2)} dB`;
const freq = hz => hz < 1000 ? `${Math.round(hz)} Hz` : `${(hz / 1000).toFixed(hz % 1000 ? 2 : 0)} kHz`;
let rendered = {receivers: [], marks: []};
let version = 0;
let selectionVersion = 0;
let drag;
let speakerFrame;
let formFrame;
let immersivePending = false;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let audioSelection = ui['audio-sample'].value;
let localAudio;
let audioPlaying = false;

import {request} from './static-data.mjs';

function populate(select, values, value, display = degrees) {
  select.replaceChildren(...values.map(item => new Option(display(item), item)));
  if (values.some(item => String(item) === String(value))) select.value = value;
}

function refreshIncidentElevation(requested = +ui.el.value) {
  const az = +ui.az.value;
  const slice = state.incidenceSlots.byAzimuth.get(az);
  const [closest] = nearestIncidence(slice, unit(az, requested));
  populate(ui.el, slice.map(([el]) => el), closest);
}

const receiverAz = ui['receiver-az'];
const receiverEl = ui['receiver-el'];

function setReceiverControls(enabled) {
  receiverAz.disabled = receiverEl.disabled = !enabled;
}

function syncReceiverControls(point) {
  const [el, az] = point.angle;
  if (!point.pole) state.lastReceiverAz = az;
  receiverAz.value = point.pole ? 'pole' : az;
  receiverAz.disabled = Boolean(point.pole);
  const elevations = state.points.filter(item => item.pole || item.angle[1] === state.lastReceiverAz)
    .map(item => item.angle[0]);
  populate(receiverEl, [...new Set(elevations)].sort((a, b) => a - b), el);
}

function decodePoles(config) {
  const field = poleAsset?.configurations[config];
  if (!field) return new Map();
  const bytes = Uint8Array.from(atob(field.spectra), char => char.charCodeAt(0));
  const {hz} = poleAsset;
  if (bytes.length !== 4 * hz.length * field.rows.length) throw new Error('Upper receiver data could not be read.');
  const view = new DataView(bytes.buffer);
  return new Map(field.rows.map(([el, az, id], row) => {
    const db = Float32Array.from(hz, (_, band) => view.getFloat32(4 * (row * hz.length + band), true));
    return [`${el}/${az}`, {hz, db, id}];
  }));
}

function canvasSize(canvas) {
  const {width, height} = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(width * dpr)) canvas.width = Math.round(width * dpr);
  if (canvas.height !== Math.round(height * dpr)) canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return {ctx, width, height};
}

function drawWorld() {
  const {ctx, width, height} = canvasSize(ui.panorama);
  if (width && height) rendered = drawPanorama(ctx, width, height, state);
}

function drawChart() {
  const {ctx, width: w, height: h} = canvasSize(ui.chart);
  const curve = state.response;
  if (!curve || w < 60) return;
  const [minHz, maxHz] = [100, 20000], left = 34, right = w - 9, top = 18, bottom = h - 26;
  const extent = Math.max(3, Math.ceil(Math.max(...curve.db.map(Math.abs)) / 3) * 3);
  const x = hz => left + Math.log(hz / minHz) / Math.log(maxHz / minHz) * (right - left);
  const y = db => top + (extent - db) / (2 * extent) * (bottom - top);
  ctx.font = '12px "Crimson Text", "Times New Roman", serif'; ctx.textAlign = 'right'; ctx.fillStyle = '#4a525b';
  for (const db of [-extent, 0, extent]) {
    ctx.strokeStyle = db === 0 ? '#81968a' : '#e0e5dc'; ctx.beginPath();
    ctx.moveTo(left, y(db)); ctx.lineTo(right, y(db)); ctx.stroke();
    ctx.fillText(db > 0 ? `+${db}` : db, left - 5, y(db) + 3);
  }
  ctx.textAlign = 'center';
  for (const [hz, label] of [[100, '100'], [1000, '1k'], [10000, '10k'], [20000, '20k']]) ctx.fillText(label, x(hz), bottom + 15);
  ctx.textAlign = 'left'; ctx.fillText('dB', 2, 9); ctx.textAlign = 'right'; ctx.fillText('Hz', right, h);
  if (state.frequency) {
    ctx.strokeStyle = '#c09258'; ctx.setLineDash([3, 3]); ctx.beginPath();
    ctx.moveTo(x(state.frequency), top); ctx.lineTo(x(state.frequency), bottom); ctx.stroke(); ctx.setLineDash([]);
  }
  ctx.strokeStyle = '#244f73'; ctx.lineWidth = 1.55; ctx.beginPath();
  curve.hz.forEach((hz, i) => i ? ctx.lineTo(x(hz), y(curve.db[i])) : ctx.moveTo(x(hz), y(curve.db[i])));
  ctx.stroke();
}

function resetView() {
  state.yaw = +ui.az.value - 39;
  state.pitch = -16;
  state.zoom = 1; state.shiftX = 0; state.shiftZ = 0;
  drawWorld();
}

function report(error) { ui.readout.textContent = error.message; ui.readout.classList.add('error'); }

async function chooseReceiver(row, reveal = false) {
  const point = state.points.find(item => item.row === row);
  if (!point) return;
  if (state.selected === row && state.response && !reveal) return;
  const selected = ++selectionVersion;
  ui.readout.textContent = 'Loading response…';
  state.selected = row; state.response = null;
  syncReceiverControls(point);
  if (reveal && !rendered.receivers.some(item => item.point.row === row)) {
    if (!point.pole) state.yaw = point.angle[1] - 25;
    state.pitch = point.pole ? 60 : -16;
    state.shiftX = 0; state.shiftZ = 0;
  }
  syncPlaybackButton();
  ui['receiver-badge'].textContent = signed(point.db);
  drawWorld(); drawChart();
  try {
    const response = point.pole ?? await request('response', {config: ui.config.value, row});
    if (selected !== selectionVersion) return;
    state.response = response;
    updateAudioResponse(response);
    syncPlaybackButton();
    ui.readout.classList.remove('error');
    ui.readout.textContent = point.pole ? 'Response loaded for 90° elevation.' :
      `Response loaded for ${degrees(point.angle[1])} azimuth, ${degrees(point.angle[0])} elevation.`;
    drawChart();
  } catch (error) { if (selected === selectionVersion) report(error); }
}

async function loadIncidence(focus, colorOnly = false) {
  const requestVersion = ++version;
  const previous = state.points.find(point => point.row === state.selected)?.angle;
  if (!colorOnly) {
    state.points = []; state.response = null; state.selected = null; ++selectionVersion;
    ui.readout.textContent = 'Loading response…';
    ui['receiver-badge'].textContent = 'ΔM';
    setReceiverControls(false); stopAudio(); setListening();
    drawWorld(); drawChart();
  }
  const scene = await request('receivers', {config: ui.config.value, el: ui.el.value, az: ui.az.value, hz: ui.band.value});
  if (requestVersion !== version) return;
  const pole = state.poles.get(`${ui.el.value}/${ui.az.value}`);
  const poleBand = pole ? pole.hz.indexOf(scene.frequency) : -1;
  if (pole && poleBand < 0) throw new Error('Upper receiver frequency grid differs from the other measurements.');
  if (poleBand >= 0) scene.points.push({row: -1, xyz: [0, 0, 1], angle: [90, 0], db: pole.db[poleBand], pole});
  Object.assign(state, scene);
  ui['band-label'].textContent = freq(scene.frequency);
  if (focus) resetView(); else drawWorld();
  if (colorOnly && state.selected !== null) {
    ui['receiver-badge'].textContent = signed(scene.points.find(item => item.row === state.selected).db);
    drawChart();
  } else {
    const {width, height} = ui.panorama.getBoundingClientRect();
    const aim = camera(width, height, state);
    const score = point => {
      const p = receiverScreen(point, aim);
      return p ? (p[0] - width * .58) ** 2 + (p[1] - height * .39) ** 2 : Infinity;
    };
    const candidates = (rendered.receivers.length ? rendered.receivers.map(item => item.point) : scene.points)
      .filter(point => !point.pole);
    const matching = previous && scene.points.find(({angle}) => angle.every((value, i) => value === previous[i]));
    const preferred = matching ?? candidates.sort((a, b) => score(a) - score(b))[0] ?? scene.points[0];
    const azimuths = [...new Set(scene.points.filter(point => !point.pole).map(point => point.angle[1]))].sort((a, b) => a - b);
    if (!azimuths.includes(state.lastReceiverAz)) state.lastReceiverAz = azimuths[0];
    populate(receiverAz, azimuths, preferred.angle[1]);
    if (poleBand >= 0) {
      const placeholder = new Option('—', 'pole');
      placeholder.disabled = true;
      receiverAz.add(placeholder);
    }
    setReceiverControls(true);
    await chooseReceiver(preferred.row, Boolean(preferred.pole));
  }
}

async function loadConfig() {
  const current = ++version;
  clearSpeakerControl();
  ui.az.disabled = ui.el.disabled = ui.band.disabled = true;
  setReceiverControls(false);
  state.points = []; state.source = null; state.response = null; state.selected = null; ++selectionVersion;
  stopAudio(); setListening(); drawChart(); drawWorld();
  const config = ui.config.value;
  state.object = config.replace(/_[\d.]+m_\d+$/, '');
  state.distance = byId.get(config).distance;
  const incidences = await request('incidences', {config});
  if (current !== version) return;
  state.incidences = incidences;
  state.poles = decodePoles(config);
  state.incidenceSlots = {byElevation: new Map(), byAzimuth: new Map()};
  for (const angles of incidences) {
    for (const [axis, groups] of [state.incidenceSlots.byElevation, state.incidenceSlots.byAzimuth].entries()) {
      const value = angles[axis];
      if (!groups.has(value)) groups.set(value, []);
      groups.get(value).push(angles);
    }
  }
  populate(ui.az, [...state.incidenceSlots.byAzimuth.keys()].sort((a, b) => a - b), 0);
  refreshIncidentElevation(15);
  ui.az.disabled = ui.el.disabled = ui.band.disabled = false;
  await loadIncidence(true);
}

function syncPlaybackButton() {
  ui.playback.disabled = !audioPlaying && !state.response;
  ui.playback.dataset.playing = String(audioPlaying);
  ui.playback.setAttribute('aria-label', audioPlaying ? 'Stop audio' : 'Play audio');
}

function setListening(active = false) {
  audioPlaying = active;
  syncPlaybackButton();
}

async function togglePlayback() {
  if (audioPlaying) {
    stopAudio(); setListening();
    return;
  }
  if (!state.response) return;
  const builtIn = audioSelection !== 'local';
  const clip = builtIn ? `./assets/${audioSelection}` : localAudio;
  ui['playback-error'].hidden = true;
  setListening(true);
  try { await listen(clip, state.response, setListening, {loop: builtIn, mix: Number(ui['audio-filtered'].checked)}); }
  catch (error) {
    setListening();
    ui['playback-error'].textContent = error.message;
    ui['playback-error'].hidden = false;
  }
}

function selectAudio(key) {
  audioSelection = key;
  stopAudio(); setListening();
  ui['playback-error'].hidden = true;
}

const pointerPosition = event => {
  const {left, top} = ui.panorama.getBoundingClientRect();
  return [event.clientX - left, event.clientY - top];
};
const separation = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const speakerHitRadius = 23;

function showSpeakerForm(active) {
  cancelAnimationFrame(formFrame);
  const target = Number(active);
  const start = performance.now();
  const form = state.speakerForm ?? 0;
  if (reducedMotion.matches || form === target) { state.speakerForm = target; return; }
  function animate(now) {
    const t = Math.min((now - start) / 200, 1);
    state.speakerForm = form + (target - form) * (t * t * (3 - 2 * t));
    drawWorld();
    if (t < 1) formFrame = requestAnimationFrame(animate);
  }
  formFrame = requestAnimationFrame(animate);
}

function clearSpeakerControl() {
  cancelAnimationFrame(speakerFrame);
  state.showIncidences = false; state.draggedSource = null; state.nearestIncidence = null;
  showSpeakerForm(false);
  if (drag?.speaker) {
    cancelAnimationFrame(drag.frame);
    if (ui.panorama.hasPointerCapture(drag.id)) ui.panorama.releasePointerCapture(drag.id);
    drag = null;
    ui.panorama.dataset.cursor = '';
  }
}

function selectIncidence(angles) {
  const [elevation, azimuth] = angles;
  const from = state.draggedSource ?? state.source;
  const target = unit(azimuth, elevation);
  const changed = +ui.el.value !== elevation || +ui.az.value !== azimuth;
  clearSpeakerControl();
  ui.az.value = azimuth;
  refreshIncidentElevation(elevation);
  state.source = target;
  if (from && !reducedMotion.matches) {
    const start = performance.now();
    function animate(now) {
      const t = Math.min((now - start) / 160, 1);
      state.draggedSource = t < 1 ? glideDirection(from, target, 1 - (1 - t) ** 3) : null;
      drawWorld();
      if (t < 1) speakerFrame = requestAnimationFrame(animate);
    }
    state.draggedSource = from;
    speakerFrame = requestAnimationFrame(animate);
  }
  if (changed) loadIncidence(false).catch(report); else drawWorld();
}

function moveSpeaker(event) {
  const [x, y] = pointerPosition(event);
  const {width, height} = ui.panorama.getBoundingClientRect();
  state.draggedSource = camera(width, height, state).sourceDirection(
    [x - drag.offset[0], y - drag.offset[1]], state.distance, state.draggedSource ?? state.source);
  state.nearestIncidence = nearestIncidence(state.incidences, state.draggedSource);
}

ui.panorama.addEventListener('pointerdown', e => {
  if (drag || e.button !== 0) return;
  const position = pointerPosition(e);
  ui.panorama.focus({preventScroll: true});
  ui.panorama.setPointerCapture(e.pointerId);
  const speaker = Boolean(rendered.speaker && separation(position, rendered.speaker) < speakerHitRadius);
  if (speaker) {
    cancelAnimationFrame(speakerFrame);
    state.showIncidences = true;
    state.nearestIncidence = nearestIncidence(state.incidences, state.draggedSource ?? state.source);
    showSpeakerForm(true);
    drawWorld();
  }
  drag = {id: e.pointerId, position, speaker, yaw: state.yaw, pitch: state.pitch,
    offset: speaker ? [position[0] - rendered.speaker[0], position[1] - rendered.speaker[1]] : null};
  ui.panorama.dataset.cursor = 'grabbing';
});
ui.panorama.addEventListener('pointermove', e => {
  const position = pointerPosition(e);
  if (!drag) {
    ui.panorama.dataset.cursor = rendered.speaker && separation(position, rendered.speaker) < speakerHitRadius ? 'speaker' : '';
    return;
  }
  if (drag.id !== e.pointerId || separation(position, drag.position) < 4 && !drag.moved) return;
  drag.moved = true;
  if (drag.speaker) moveSpeaker(e);
  else {
    state.yaw = drag.yaw - (position[0] - drag.position[0]) * .22 / state.zoom;
    state.pitch = Math.max(-65, Math.min(60, drag.pitch + (position[1] - drag.position[1]) * .22 / state.zoom));
  }
  if (!drag.frame) drag.frame = requestAnimationFrame(() => { if (drag) drag.frame = null; drawWorld(); });
});
ui.panorama.addEventListener('pointerup', e => {
  if (drag?.id !== e.pointerId) return;
  const {speaker, moved, frame} = drag;
  if (speaker && moved) moveSpeaker(e);
  cancelAnimationFrame(frame);
  drag = null;
  ui.panorama.dataset.cursor = speaker ? 'speaker' : '';
  if (speaker) {
    if (moved) selectIncidence(state.nearestIncidence);
    return;
  }
  if (moved) { drawWorld(); return; }
  const screen = pointerPosition(e);
  let mark, markDistance = 10;
  for (const item of rendered.marks) {
    const distance = separation(screen, item.screen);
    if (distance < markDistance) {markDistance = distance; mark = item;}
  }
  if (mark) { selectIncidence(mark.angles); return; }
  clearSpeakerControl();
  drawWorld();
  let best = 20, hit;
  for (const {point, screen: coords} of rendered.receivers) {
    const distance = separation(screen, coords);
    if (distance < best) {best = distance; hit = point;}
  }
  if (hit) chooseReceiver(hit.row);
});
ui.panorama.addEventListener('pointercancel', () => {
  cancelAnimationFrame(drag?.frame);
  drag = null;
  clearSpeakerControl();
  ui.panorama.dataset.cursor = '';
  drawWorld();
});
const shifts = {ArrowLeft: [-1,0], ArrowRight: [1,0], ArrowUp: [0,1], ArrowDown: [0,-1]};
const wasd = {w: 'ArrowUp', a: 'ArrowLeft', s: 'ArrowDown', d: 'ArrowRight'};
const movementKeys = new Map();
let movementFrame, movementTime;

function shiftCamera(x, z) {
  const nextX = Math.max(-.47, Math.min(.47, state.shiftX + x));
  const nextZ = Math.max(-.44, Math.min(.44, state.shiftZ + z));
  if (nextX === state.shiftX && nextZ === state.shiftZ) return;
  state.shiftX = nextX;
  state.shiftZ = nextZ;
  drawWorld();
}

function advanceCamera(now) {
  const elapsed = Math.max(0, Math.min((now - movementTime) / 1000, .04));
  movementTime = now;
  let x = 0, z = 0;
  for (const direction of new Set(movementKeys.values())) {
    const [dx, dz] = shifts[direction];
    x += dx; z += dz;
  }
  const step = .74 * elapsed / Math.max(1, Math.hypot(x, z));
  shiftCamera(x * step, z * step);
  movementFrame = requestAnimationFrame(advanceCamera);
}

function stopMovement() {
  movementKeys.clear();
  cancelAnimationFrame(movementFrame);
}
function setImmersive(active, expanded = false) {
  ui.explorer.classList.toggle('is-expanded', expanded);
  ui.immersive.setAttribute('aria-pressed', String(active));
  ui.immersive.title = active ? 'Exit expanded view' : 'Expand scene';
}

function togglePanels() {
  const hidden = !ui['left-panels'].hidden;
  ui['left-panels'].hidden = hidden;
  ui['display-panels'].setAttribute('aria-label', hidden ? 'Show left panels' : 'Hide left panels');
  ui['display-panels'].setAttribute('aria-expanded', String(!hidden));
}

async function toggleImmersive() {
  if (immersivePending) return;
  if (ui.explorer.classList.contains('is-expanded')) {
    setImmersive(false);
    return;
  }
  const leaving = document.fullscreenElement === ui.explorer;
  immersivePending = true;
  try {
    if (leaving) await document.exitFullscreen();
    else await ui.explorer.requestFullscreen();
  } catch (error) {
    if (leaving) throw error;
    setImmersive(true, true);
  } finally {
    immersivePending = false;
  }
}
document.addEventListener('keydown', event => {
  if (!ui.explorer.contains(event.target)) {
    if (event.target !== document.body) return;
    const view = ui.explorer.getBoundingClientRect();
    if (view.top >= innerHeight / 2 || view.bottom <= innerHeight / 2) return;
  }
  if (event.key === 'Escape' && state.showIncidences) { clearSpeakerControl(); drawWorld(); }
  if (event.key === 'Escape' && ui.explorer.classList.contains('is-expanded')) {
    setImmersive(false);
    ui.immersive.focus({preventScroll: true});
  }
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
      event.target.closest('select, textarea, input:not([type="radio"]), [contenteditable]')) return;
  if (event.key === 'Home') {
    event.preventDefault();
    stopMovement();
    resetView();
    return;
  }
  const key = event.key.toLowerCase();
  const direction = wasd[key] ?? (event.target.matches('input[type="radio"]') ? undefined : event.key);
  if (Object.hasOwn(shifts, direction)) {
    event.preventDefault();
    if (movementKeys.has(key) || event.repeat) return;
    const first = movementKeys.size === 0;
    movementKeys.set(key, direction);
    if (first) {
      // A quick tap moves one small step. Holding advances on every frame.
      const [x, z] = shifts[direction];
      shiftCamera(x * .015, z * .015);
      movementTime = performance.now();
      movementFrame = requestAnimationFrame(advanceCamera);
    }
  }
  if (key === 'h' && !event.repeat) { event.preventDefault(); togglePanels(); }
});
document.addEventListener('keyup', event => {
  if (movementKeys.delete(event.key.toLowerCase()) && !movementKeys.size) stopMovement();
});
window.addEventListener('blur', stopMovement);
document.addEventListener('visibilitychange', () => { if (document.hidden) stopMovement(); });
ui.immersive.addEventListener('click', () => toggleImmersive().catch(report));
ui['display-panels'].addEventListener('click', togglePanels);
document.addEventListener('fullscreenchange', () => {
  if (!ui.explorer.classList.contains('is-expanded')) setImmersive(document.fullscreenElement === ui.explorer);
});
ui.panorama.addEventListener('wheel', e => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault(); state.zoom = Math.max(.62, Math.min(2.1, state.zoom * Math.exp(-e.deltaY * .002))); drawWorld();
}, {passive: false});
ui.config.addEventListener('change', () => loadConfig().catch(report));
ui.az.addEventListener('change', () => {
  refreshIncidentElevation();
  clearSpeakerControl(); loadIncidence(true).catch(report);
});
ui.el.addEventListener('change', () => {clearSpeakerControl(); loadIncidence(true).catch(report);});
ui.band.addEventListener('change', () => loadIncidence(false, state.selected !== null).catch(report));
function selectReceiverFromControls() {
  const el = +receiverEl.value;
  if (el === 90) {
    const pole = state.points.find(point => point.pole);
    if (pole) { chooseReceiver(pole.row, true); return; }
  }
  const az = receiverAz.value === 'pole' ? state.lastReceiverAz : +receiverAz.value;
  const candidates = state.points.filter(point => !point.pole && point.angle[1] === az);
  const closest = candidates.reduce((best, point) => !best || Math.abs(point.angle[0] - el) < Math.abs(best.angle[0] - el) ? point : best, null);
  if (closest) chooseReceiver(closest.row, true);
}
receiverAz.addEventListener('change', selectReceiverFromControls);
receiverEl.addEventListener('change', selectReceiverFromControls);
ui['audio-sample'].addEventListener('change', event => selectAudio(event.target.value));
ui['browse-audio'].addEventListener('click', () => ui['audio-file'].click());
ui['audio-file'].addEventListener('change', event => {
  const [file] = event.target.files;
  if (!file) return;
  localAudio = file;
  const select = ui['audio-sample'];
  select.querySelector('option[value="local"]')?.remove();
  select.add(new Option(file.name, 'local'));
  select.value = 'local';
  event.target.value = '';
  selectAudio('local');
});
ui.playback.addEventListener('click', togglePlayback);
ui['audio-mode'].addEventListener('change', event => setAudioMix(Number(event.target.value)));
new ResizeObserver(drawWorld).observe(ui.panorama);
new ResizeObserver(drawChart).observe(ui.chart);
document.fonts.load('400 14px "Crimson Text"').then(() => {
  drawWorld();
  drawChart();
}).catch(() => {});

async function init() {
  const [data, poles] = await Promise.all([
    request('configurations'),
    fetch('assets/receiver-poles.json').then(response => response.ok ? response.json() : null),
  ]);
  poleAsset = poles;
  byId = new Map(data.configurations.map(item => [item.id, item]));
  populate(ui.config, data.configurations.map(item => item.id), 'paperbox_0.5m_1152', id => {
    const item = byId.get(id);
    return `${item.name} · ${item.distance.toFixed(1)} m`;
  });
  for (const entry of data.configurations) {
    const row = ui['coverage-rows'].insertRow();
    for (const value of [entry.name, `${entry.distance.toFixed(1)} m`, number.format(entry.incidents),
      number.format(entry.accepted), number.format(entry.pairs)]) row.insertCell().textContent = value;
  }
  await loadConfig();
}

init().catch(report);
