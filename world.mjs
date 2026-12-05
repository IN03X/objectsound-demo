const RAD = Math.PI / 180;
const RECEIVER_RADIUS = 1.3;
const scale = (v, s) => v.map(x => x * s);
const add = (a, b) => a.map((x, i) => x + b[i]);
const subtract = (a, b) => a.map((x, i) => x - b[i]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const mean = points => points.reduce((sum, point) => add(sum, point), [0, 0, 0]).map(x => x / points.length);
const cross = ([a, b, c], [d, e, f]) => [b * f - c * e, c * d - a * f, a * e - b * d];
const normal = (face, center) => {
  const n = cross(subtract(face[1], face[0]), subtract(face[2], face[0]));
  const length = Math.hypot(...n);
  return length ? scale(n, (dot(n, center) >= 0 ? 1 : -1) / length) : [0, 0, 0];
};

export function unit(azimuth, elevation) {
  const a = azimuth * RAD, e = elevation * RAD;
  return [Math.cos(e) * Math.cos(a), Math.cos(e) * Math.sin(a), Math.sin(e)];
}

function buildReceiverGrid() {
  const grid = [[], []];
  function line(steps, coordinates, major) {
    grid[Number(major)].push(Array.from({length: steps + 1}, (_, i) => scale(coordinates(i), RECEIVER_RADIUS)));
  }
  for (let el = -60; el <= 75; el += 15) line(180, i => unit(i * 2, el), el === 0);
  for (let az = 0; az < 360; az += 15) line(90, i => unit(az, i * 2 - 90), az % 90 === 0);
  return grid;
}

const receiverGrid = buildReceiverGrid();

const normalized = vector => scale(vector, 1 / Math.hypot(...vector));

export function nearestIncidence(incidences, direction) {
  let nearest, best = -Infinity;
  for (const angles of incidences) {
    const score = dot(unit(angles[1], angles[0]), direction);
    if (score > best) { nearest = angles; best = score; }
  }
  return nearest;
}

export function glideDirection(from, to, amount) {
  const cosine = Math.max(-1, Math.min(1, dot(from, to)));
  if (cosine > .9999) return normalized(add(scale(from, 1 - amount), scale(to, amount)));
  const tangent = cosine < -.999999 ? normalized(cross(from, Math.abs(from[2]) > .95 ? [1,0,0] : [0,0,1])) :
    normalized(subtract(to, scale(from, cosine)));
  const angle = Math.acos(cosine) * amount;
  return add(scale(from, Math.cos(angle)), scale(tangent, Math.sin(angle)));
}

export function camera(width, height, view) {
  const yaw = view.yaw * RAD, pitch = view.pitch * RAD;
  const forward = unit(view.yaw, view.pitch);
  const right = [-Math.sin(yaw), Math.cos(yaw), 0];
  const up = [-Math.sin(pitch) * Math.cos(yaw), -Math.sin(pitch) * Math.sin(yaw), Math.cos(pitch)];
  const shifted = add(add(scale(forward, -.92), scale(right, view.shiftX)), [0, 0, view.shiftZ]);
  const origin = scale(shifted, Math.min(1, 1.13 / Math.hypot(...shifted)));
  const focal = Math.min(width, height) * .52 * view.zoom;
  const originForward = dot(origin, forward), originRight = dot(origin, right), originUp = dot(origin, up);
  return {
    origin,
    project(position) {
      const depth = dot(position, forward) - originForward;
      if (depth <= .05) return null;
      const perspective = focal / depth;
      return [width / 2 + perspective * (dot(position, right) - originRight),
              height / 2 - perspective * (dot(position, up) - originUp), depth];
    },
    sourceDirection([x, y], radius, previous) {
      const ray = normalized(add(add(forward, scale(right, (x - width / 2) / focal)), scale(up, (height / 2 - y) / focal)));
      const closest = -dot(origin, ray);
      const impact = add(origin, scale(ray, closest));
      const discriminant = radius ** 2 - dot(impact, impact);
      if (closest <= 0 || discriminant <= 0) return normalized(add(origin, scale(ray, Math.max(0, closest))));
      const spread = Math.sqrt(discriminant);
      const near = normalized(add(origin, scale(ray, closest - spread)));
      const far = normalized(add(origin, scale(ray, closest + spread)));
      return dot(previous, near) >= dot(previous, far) ? near : far;
    }
  };
}

function box([x, y, z]) {
  const vertices = [[-x,-y,-z],[x,-y,-z],[x,y,-z],[-x,y,-z],[-x,-y,z],[x,-y,z],[x,y,z],[-x,y,z]];
  return [[0,1,2,3],[4,5,6,7],[0,1,5,4],[2,3,7,6],[1,2,6,5],[0,3,7,4]]
    .map(face => face.map(i => vertices[i]));
}

function sphere(radius) {
  const faces = [];
  for (let el = -90; el < 90; el += 10) {
    for (let az = 0; az < 360; az += 12) {
      const ring = [[az,el],[az + 12,el],[az + 12,el + 10],[az,el + 10]];
      if (el === -90) ring.shift();
      if (el === 80) ring.pop();
      faces.push(ring.map(([a,e]) => scale(unit(a,e), radius)));
    }
  }
  return faces;
}

// Floor and two adjacent walls follow the accepted Fig. 2 orientation.
const a = [-.20,-.20,-.22], b = [.20,-.20,-.22], c = [.20,.20,-.22], d = [-.20,.20,-.22];
const top = ([x,y]) => [x,y,.22];
const objects = {
  'absorbing-cotton': box([.016,.22,.28]), cube: box([.16,.16,.16]), ironboard: box([.008,.22,.28]),
  paperbox: box([.18,.15,.15]), paperbox_triangle: [[a,d,top(d),top(a)],[d,c,top(c),top(d)],[a,b,c,d]],
  ironsphere_d200: sphere(.10), ironsphere_d360: sphere(.18),
};
const sheetTypes = new Set(['paperbox_triangle']);
const mesh = Object.fromEntries(Object.entries(objects).map(([key, faces]) => [key, faces.map(face => {
  const center = mean(face);
  return {face, center, normal: normal(face, center)};
})]));

const palette = [[5,48,97],[67,147,195],[247,247,247],[214,96,77],[103,0,31]];
function responseColor(db) {
  const position = (Math.max(-6, Math.min(6, db)) + 6) / 3;
  const k = Math.min(3, Math.floor(position)), t = position - k;
  return `rgb(${palette[k].map((v, i) => Math.round(v + (palette[k + 1][i] - v) * t)).join(',')})`;
}

function appendTrace(ctx, points, project) {
  let active = false;
  for (const vertex of points) {
    const point = project ? project(vertex) : vertex;
    if (!point) { active = false; continue; }
    if (active) ctx.lineTo(point[0], point[1]);
    else ctx.moveTo(point[0], point[1]);
    active = true;
  }
}

function trace(ctx, points) {
  ctx.beginPath();
  appendTrace(ctx, points);
}

function inside([x, y], polygon) {
  let found = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ax, ay] = polygon[i], [bx, by] = polygon[j];
    if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) found = !found;
  }
  return found;
}

function modelFaces(project, origin, object) {
  const round = object.startsWith('ironsphere');
  const light = unit(35, 55);
  return (mesh[object] || []).flatMap(({face, center, normal: facing}) => {
    const view = dot(facing, subtract(origin, center));
    if (view <= 0 && !sheetTypes.has(object)) return [];
    const projected = face.map(project);
    if (projected.some(point => !point)) return [];
    const depth = projected.reduce((sum, point) => sum + point[2], 0) / projected.length;
    const shade = dot(view < 0 ? scale(facing, -1) : facing, light);
    const value = Math.round((round ? 151 : 170) + 48 * shade);
    return [{projected, depth, color: `rgb(${value},${value + 4},${value + 8})`, round}];
  });
}

function arrow(ctx, from, to) {
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
  const dist = Math.hypot(to[0] - from[0], to[1] - from[1]);
  if (dist < 16) return;
  const start = [from[0] + 15 * Math.cos(angle), from[1] + 15 * Math.sin(angle)];
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.strokeStyle = '#d28b00'; ctx.lineWidth = 2.5;
  trace(ctx, [start, to]); ctx.stroke();
  trace(ctx, [[to[0] - 9 * Math.cos(angle - .5), to[1] - 9 * Math.sin(angle - .5)],
              to, [to[0] - 9 * Math.cos(angle + .5), to[1] - 9 * Math.sin(angle + .5)]]); ctx.stroke();
}

function sourceGuide(ctx, project, state) {
  const radius = state.distance;
  const slots = state.incidenceSlots;
  const projectAngle = ([el, az]) => project(scale(unit(az, el), radius));
  ctx.save();
  ctx.strokeStyle = '#a97427ac'; ctx.lineWidth = 1;
  ctx.setLineDash([3, 5]);
  const connect = (group, axis, maxGap) => {
    const ordered = [...group].sort((a, b) => a[axis] - b[axis]);
    for (let i = 0; i < ordered.length - Number(axis === 0); i++) {
      const a = ordered[i], b = ordered[(i + 1) % ordered.length];
      const gap = axis === 1 ? (b[axis] - a[axis] + 360) % 360 : b[axis] - a[axis];
      if (!gap || gap > maxGap) continue;
      const steps = Math.ceil(gap / 3);
      const path = Array.from({length: steps + 1}, (_, j) => {
        const point = [...a];
        point[axis] += gap * j / steps;
        return projectAngle(point);
      });
      trace(ctx, path); ctx.stroke();
    }
  };
  for (const slice of slots.byElevation.values()) connect(slice, 1, 45);
  for (const slice of slots.byAzimuth.values()) connect(slice, 0, 16);
  ctx.setLineDash([]);
  const marks = state.incidences.flatMap(angles => {
    const screen = projectAngle(angles);
    if (!screen) return [];
    const nearest = angles === state.nearestIncidence;
    ctx.beginPath(); ctx.arc(screen[0], screen[1], nearest ? 9 : 4.5, 0, 2 * Math.PI);
    ctx.fillStyle = nearest ? '#efab3099' : '#ffffff9e'; ctx.fill(); ctx.stroke();
    return [{angles, screen}];
  });
  ctx.restore();
  return marks;
}

// Rebuilt from the measurement photo and the 8010A enclosure/driver dimensions.
const cabinet = [[.060,.073],[-.060,.073],[-.060,-.073],[.060,-.073]].flatMap(([x, z], i) => {
  const corner = i * Math.PI / 2;
  return Array.from({length: 5}, (_, step) => {
    const angle = corner + step * Math.PI / 8;
    return [x * .8 + .012 * Math.cos(angle), z + .012 * Math.sin(angle)];
  });
});

function drawSpeakerBody(ctx, project, direction, radius, amount) {
  const horizontal = Math.hypot(direction[0], direction[1]) > 1e-8 ? normalized([direction[1], -direction[0], 0]) : [1,0,0];
  const upright = cross(horizontal, direction);
  const anchor = scale(direction, radius);
  const modelScale = .16 + .84 * amount;
  const vertex = (x, z, depth) => project(add(anchor, scale(add(add(scale(horizontal, x), scale(upright, z)), scale(direction, depth)), modelScale)));
  const front = cabinet.map(([x, z]) => vertex(x, z, .003));
  const back = cabinet.map(([x, z]) => vertex(.88 * x, .90 * z, .112));
  if ([...front, ...back].some(point => !point)) return;
  const face = (points, fill) => {
    trace(ctx, points); ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    ctx.stroke();
  };
  ctx.save();
  ctx.lineWidth = 1.1; ctx.lineJoin = 'round';
  ctx.strokeStyle = '#575952';
  ctx.globalAlpha = .23 * amount;
  face(back, '#bfc0bd');
  for (let i = 0; i < cabinet.length; i += 5) {
    trace(ctx, [front[i], back[i]]); ctx.stroke();
  }
  ctx.globalAlpha = .42 * amount;
  face(front, '#949791');
  ctx.globalAlpha = .67 * amount;
  for (const [z, driverRadius] of [[-.027,.038],[.044,.0095]]) {
    for (const detail of [1, .80, .30]) {
      const ring = Array.from({length: 24}, (_, i) => {
        const angle = i * Math.PI / 12;
        return vertex(driverRadius * detail * Math.cos(angle), z + driverRadius * detail * Math.sin(angle), .001);
      });
      face(ring, detail === 1 ? '#535754' : detail === .30 ? '#999f99' : null);
    }
  }
  ctx.restore();
}

export function drawPanorama(ctx, width, height, state) {
  const {origin, project} = camera(width, height, state);
  ctx.fillStyle = '#fcfcfc'; ctx.fillRect(0, 0, width, height);
  for (const [major, lines] of receiverGrid.entries()) {
    ctx.beginPath();
    for (const line of lines) appendTrace(ctx, line, project);
    ctx.strokeStyle = major ? '#cdd1d3' : '#e3e6e8';
    ctx.lineWidth = major ? 1.2 : .9;
    ctx.stroke();
  }
  const surface = modelFaces(project, origin, state.object || '');
  const points = state.points.flatMap(point => {
    const screen = project(scale(point.xyz, RECEIVER_RADIUS));
    if (!screen || screen[0] < 0 || screen[0] > width || screen[1] < 0 || screen[1] > height) return [];
    return [{point, screen, depth: screen[2]}];
  });
  const all = [...points, ...surface].sort((a, b) => b.depth - a.depth);
  for (const item of all) {
    if (item.point) {
      const {point, screen: [x, y]} = item;
      const chosen = point.row === state.selected;
      ctx.beginPath(); ctx.arc(x, y, chosen ? 14 : Math.min(14, Math.max(9, 20 / item.depth)), 0, 2 * Math.PI);
      ctx.fillStyle = responseColor(point.db); ctx.fill();
      ctx.strokeStyle = '#2c3136'; ctx.lineWidth = chosen ? 2.1 : .9; ctx.stroke();
      if (chosen) {
        ctx.beginPath(); ctx.arc(x, y, 18, 0, 2 * Math.PI);
        ctx.strokeStyle = '#aa7600'; ctx.lineWidth = 1.6; ctx.stroke();
      }
      if (point.pole) {
        ctx.font = '14px "Crimson Text", "Times New Roman", serif'; ctx.textAlign = 'left';
        ctx.fillStyle = '#42494e'; ctx.fillText('90°', x + 22, y + 4);
      }
    } else {
      trace(ctx, item.projected); ctx.closePath();
      ctx.fillStyle = item.color; ctx.fill();
      ctx.strokeStyle = item.round ? item.color : '#5d6265'; ctx.lineWidth = item.round ? .6 : 1.8; ctx.stroke();
    }
  }
  const marks = state.showIncidences && state.incidenceSlots ? sourceGuide(ctx, project, state) : [];
  const direction = state.draggedSource ?? state.source;
  const speaker = direction && project(scale(direction, state.distance));
  if (speaker) {
    const amount = state.speakerForm || 0;
    const center = project(scale(direction, .10));
    if (center) arrow(ctx, speaker, center);
    if (amount > 0) drawSpeakerBody(ctx, project, direction, state.distance, amount);
    const [x, y] = speaker;
    ctx.save();
    ctx.globalAlpha = 1 - .67 * amount;
    ctx.fillStyle = '#efa900'; ctx.strokeStyle = '#31291b'; ctx.lineWidth = 1.5;
    if (state.showIncidences) {
      ctx.beginPath(); ctx.arc(x, y, 20, 0, 2 * Math.PI);
      ctx.fillStyle = '#ffc56065'; ctx.fill(); ctx.fillStyle = '#efa900';
    }
    ctx.beginPath(); ctx.arc(x, y, 13 - 7 * amount, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.restore();
  }
  const receivers = points.filter(point => !surface.some(face => face.depth < point.depth && inside(point.screen, face.projected)));
  return {receivers, speaker, marks};
}

export function receiverScreen(point, cameraView) {
  return cameraView.project(scale(point.xyz, RECEIVER_RADIUS));
}
