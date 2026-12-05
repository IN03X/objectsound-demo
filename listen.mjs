let audioContext;
let source;
let reference;
const filterLength = 2048;
const fadeSeconds = .09;

export function stopAudio() {
  const playing = source;
  source = null;
  if (!playing?.player) return;
  playing.player.onended = null;
  playing.player.stop();
  dispose(playing);
}

async function loadClip(context, clip) {
  const audio = typeof clip === 'string' ? await fetch(new URL(clip, import.meta.url)) : clip;
  if ('ok' in audio && !audio.ok) throw new Error('Audio could not be loaded.');
  try { return await context.decodeAudioData(await audio.arrayBuffer()); }
  catch { throw new Error('This audio could not be decoded. Try a WAV or MP3 file.'); }
}

// Sampling an even real response and shifting the impulse gives a linear-phase
// demonstration filter. Frequencies outside the data adopt the edge gain.
export function demoFilter(hz, db, rate, length = 2048) {
  let cursor = 0;
  const half = length / 2;
  const gains = Float64Array.from({length: half + 1}, (_, i) => {
    const f = i * rate / length;
    while (cursor < hz.length - 2 && f > hz[cursor + 1]) cursor++;
    const portion = Math.min(1, Math.max(0, Math.log(Math.max(hz[0], f) / hz[cursor]) /
      Math.log(hz[cursor + 1] / hz[cursor])));
    return Math.pow(10, (db[cursor] * (1 - portion) + db[cursor + 1] * portion) / 20);
  });
  return Float32Array.from({length}, (_, i) => {
    const offset = i - half;
    const phase = 2 * Math.PI * offset / length;
    let sum = gains[0] + gains[half] * (offset % 2 ? -1 : 1);
    for (let k = 1; k < half; k++) sum += 2 * gains[k] * Math.cos(k * phase);
    return sum / length * (.5 + .5 * Math.cos(phase));
  });
}

function getClip(clip) {
  if (reference?.clip !== clip) {
    const loading = {clip, buffer: loadClip(audioContext, clip)};
    reference = loading;
    loading.buffer = loading.buffer.catch(error => {
      if (reference === loading) reference = null;
      throw error;
    });
  }
  return reference.buffer;
}

function makePath(session, response, volume) {
  const {sampleRate} = audioContext;
  const impulse = audioContext.createBuffer(1, filterLength, sampleRate);
  impulse.copyToChannel(demoFilter(response.hz, response.db, sampleRate, filterLength), 0);
  const node = audioContext.createConvolver();
  node.normalize = false;
  node.buffer = impulse;
  const gain = audioContext.createGain();
  gain.gain.value = volume;
  session.player.connect(node).connect(gain).connect(session.filtered);
  return {node, gain, response};
}

function disconnectPath(session, path) {
  session.player.disconnect(path.node);
  path.node.disconnect();
  path.gain.disconnect();
}

function dispose(session) {
  clearTimeout(session.timer);
  disconnectPath(session, session.active);
  if (session.incoming) disconnectPath(session, session.incoming);
  session.player.disconnect(session.delay);
  session.delay.disconnect();
  session.original.disconnect();
  session.filtered.disconnect();
  session.level.disconnect();
  session.limiter.disconnect();
}

function crossfade(session) {
  if (!session.player || session.incoming || session.active.response === session.wanted) return;
  const incoming = makePath(session, session.wanted, 0);
  session.incoming = incoming;
  // Let the new filter see recent input before bringing in its output.
  const start = audioContext.currentTime + filterLength / audioContext.sampleRate + .01;
  const end = start + fadeSeconds;
  for (const [gain, from, to] of [[session.active.gain.gain, 1, 0], [incoming.gain.gain, 0, 1]]) {
    gain.setValueAtTime(from, start);
    gain.linearRampToValueAtTime(to, end);
  }
  function settle() {
    if (source !== session) return;
    const remaining = end - audioContext.currentTime;
    if (remaining > 0) {
      session.timer = setTimeout(settle, Math.max(10, remaining * 1000));
      return;
    }
    disconnectPath(session, session.active);
    session.active = incoming;
    session.incoming = null;
    crossfade(session);
  }
  session.timer = setTimeout(settle, (end - audioContext.currentTime) * 1000 + 5);
}

export function updateAudioResponse(response) {
  if (!source) return;
  source.wanted = response;
  crossfade(source);
}

export function setAudioMix(mix) {
  if (!source) return;
  source.mix = mix;
  if (!source.original) return;
  const now = audioContext.currentTime;
  source.original.gain.setTargetAtTime(1 - mix, now, .012);
  source.filtered.gain.setTargetAtTime(mix, now, .012);
}

function startPlayback(session, buffer, ended) {
  const player = audioContext.createBufferSource();
  const level = audioContext.createGain();
  level.gain.value = .22;
  player.buffer = buffer;
  player.loop = session.loop;
  const limiter = audioContext.createDynamicsCompressor();
  limiter.threshold.value = -3;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  level.connect(limiter).connect(audioContext.destination);
  const original = audioContext.createGain();
  const filtered = audioContext.createGain();
  original.gain.value = 1 - session.mix;
  filtered.gain.value = session.mix;
  const delay = audioContext.createDelay();
  // Keep the two mixes aligned with the FIR's linear-phase group delay.
  delay.delayTime.value = filterLength / (2 * audioContext.sampleRate);
  player.connect(delay).connect(original).connect(level);
  filtered.connect(level);
  Object.assign(session, {player, level, limiter, delay, original, filtered});
  session.active = makePath(session, session.wanted, 1);
  player.onended = () => {
    if (source === session) { source = null; ended(); }
    dispose(session);
  };
  player.start();
}

export async function listen(clip, response, ended, {loop = false, mix = 1} = {}) {
  audioContext ??= new AudioContext();
  if (source?.clip === clip) {
    setAudioMix(mix);
    updateAudioResponse(response);
    return source.ready;
  }
  stopAudio();
  const session = {clip, wanted: response, loop, mix};
  source = session;
  session.ready = Promise.all([audioContext.resume(), getClip(clip)]).then(([, buffer]) => {
    if (source === session) startPlayback(session, buffer, ended);
  }).catch(error => {
    if (source !== session) return;
    source = null;
    throw error;
  });
  return session.ready;
}
