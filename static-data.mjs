const base = new URL('./data/', import.meta.url);
const fields = new Map();
const spectra = new Map();
let catalog;

async function load(path, format = 'json') {
  const response = await fetch(new URL(path, base));
  if (!response.ok) throw new Error(`Measurements could not be loaded (${response.status}).`);
  return response[format]();
}

function field(config) {
  if (!fields.has(config)) {
    const pending = load(`${encodeURIComponent(config)}/index.json`).then(groups => {
      const locations = new Map();
      groups.forEach(({rows}, group) => rows.forEach(([row], offset) => {
        locations.set(row, [group, offset]);
      }));
      return {groups, locations};
    }).catch(error => {
      fields.delete(config);
      throw error;
    });
    fields.set(config, pending);
  }
  return fields.get(config);
}

function spectrum(config, index, count, bands) {
  const path = `${encodeURIComponent(config)}/${index}.f32`;
  let pending = spectra.get(path);
  if (pending) {
    spectra.delete(path);
  } else {
    pending = load(path, 'arrayBuffer').then(buffer => {
      if (buffer.byteLength !== count * bands * 4) throw new Error('Invalid spectrum file.');
      return new DataView(buffer);
    }).catch(error => {
      spectra.delete(path);
      throw error;
    });
  }
  spectra.set(path, pending);
  if (spectra.size > 12) spectra.delete(spectra.keys().next().value);
  return pending;
}

function xyz(el, az) {
  const radians = Math.PI / 180;
  const e = el * radians, a = az * radians;
  return [Math.cos(e) * Math.cos(a), Math.cos(e) * Math.sin(a), Math.sin(e)];
}

export async function request(name, query = {}) {
  catalog ??= load('index.json').catch(error => {
    catalog = undefined;
    throw error;
  });
  const {frequency: hz, ...index} = await catalog;
  if (name === 'configurations') return index;
  const {config} = query;
  if (!index.configurations.some(item => item.id === config)) throw new Error('Unknown configuration.');
  const {groups, locations} = await field(config);
  if (name === 'incidences') return groups.map(group => group.incident);
  if (name === 'receivers') {
    const groupIndex = groups.findIndex(({incident: [el, az]}) => el === +query.el && az === +query.az);
    if (groupIndex === -1) throw new Error('Unknown incident direction.');
    const {incident, rows} = groups[groupIndex];
    const values = await spectrum(config, groupIndex, rows.length, hz.length);
    const band = hz.reduce((best, value, i) =>
      Math.abs(Math.log(value / query.hz)) < Math.abs(Math.log(hz[best] / query.hz)) ? i : best, 0);
    return {
      frequency: hz[band],
      source: xyz(...incident),
      points: rows.map(([row, el, az], offset) => ({
        row,
        xyz: xyz(el, az),
        angle: [el, az],
        db: values.getFloat32((offset * hz.length + band) * 4, true),
      })),
    };
  }
  if (name === 'response') {
    const row = +query.row;
    const location = locations.get(row);
    if (!location) throw new Error('Unknown response.');
    const [groupIndex, offset] = location;
    const rows = groups[groupIndex].rows;
    const values = await spectrum(config, groupIndex, rows.length, hz.length);
    return {
      hz,
      db: hz.map((_, band) => values.getFloat32((offset * hz.length + band) * 4, true)),
      angle: [...groups[groupIndex].incident, ...rows[offset].slice(1)],
      id: `${config}:${row}`,
    };
  }
  throw new Error('Unknown measurement request.');
}
