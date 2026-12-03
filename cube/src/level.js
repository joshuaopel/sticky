import { Rng } from './rng.js';

/**
 * Procedural level generator. Pure data, no three.js: it returns boxes,
 * moving boxes, gems, decor and tile records, and the same seed always gives
 * the same level (see test/cube.test.mjs).
 *
 * A level is a path of square tiles. Each tile is built in its own local
 * frame — entry edge at z = 0, walking toward -z, x across — and then rotated
 * into place by a multiple of 90°, so every collider stays axis-aligned. The
 * path only ever heads north, west or east, and a lateral run always returns
 * north before it can turn again, so it can never cross itself.
 */

export const TILE = 10;
const HALF = TILE / 2;
const DEPTH = 1.6; // platform slab thickness

// Opening sizes, chosen against the slime's three shapes (see slime.js). The
// physical extents are lattice * shape + 2 * particle radius:
//   cube  1.30 wide x 1.30 tall
//   flat  1.98 wide x 0.62 tall  -> fits LOW_GAP and the tunnel
//   tall  0.90 wide x 2.95 tall  -> fits SLIT_W x SLIT_H
export const LOW_GAP = 0.86;
export const SLIT_W = 1.08;
export const SLIT_H = 3.55;
export const TUNNEL_H = 0.86;
export const PISTON_GAP = 0.8;

const HINTS = {
  lowGate: { text: 'squash flat to slip under the wall', key: 'flat' },
  tunnel: { text: 'stay squashed through the tunnel', key: 'flat' },
  pistons: { text: 'squash flat under the crushers — or get squished', key: 'flat' },
  slitGate: { text: 'stretch tall and thin to fit the slit', key: 'tall' },
  bars: { text: 'stretch tall to squeeze between the bars', key: 'tall' },
  combo: { text: 'squash, then stretch!', key: 'both' },
  gap: { text: 'jump the gap', key: 'jump' },
  stepsUp: { text: 'hop up the steps', key: 'jump' },
  bridge: { text: 'narrow bridge — tall is narrow', key: 'tall' },
  mover: { text: 'ride the platform across', key: null },
  goal: { text: 'into the portal!', key: null },
};

export function generateLevel(seed = 1, levelIndex = 1) {
  const rng = new Rng((seed * 7919 + levelIndex * 104729) >>> 0);
  const decorRng = rng.fork(17);

  const out = {
    seed,
    level: levelIndex,
    boxes: [],
    movers: [],
    gems: [],
    decor: [],
    tiles: [],
    spawn: [0, 0, 0],
    spawnYaw: 0,
    goal: null,
    bounds: null,
    killY: -20,
  };

  const sequence = planSequence(rng, levelIndex);

  let ex = 0;
  let ez = 0;
  let heading = 0; // radians: 0 = north (-z), +PI/2 = west, -PI/2 = east
  let h = 0;

  for (let index = 0; index < sequence.length; index++) {
    const step = sequence[index];
    const c = Math.round(Math.cos(heading));
    const s = Math.round(Math.sin(heading));
    const toWorld = (x, z) => [ex + x * c + z * s, ez - x * s + z * c];
    const dirWorld = (x, z) => [x * c + z * s, -x * s + z * c];

    const ctx = {
      rng,
      decorRng,
      h,
      heading,
      exitH: h,
      box(x0, y0, z0, x1, y1, z1, style = 'grass', opts = {}) {
        const [ax, az] = toWorld(x0, z0);
        const [bx, bz] = toWorld(x1, z1);
        out.boxes.push({
          min: [Math.min(ax, bx), Math.min(y0, y1), Math.min(az, bz)],
          max: [Math.max(ax, bx), Math.max(y0, y1), Math.max(az, bz)],
          style,
          collide: opts.collide !== false,
          round: opts.round ?? 0.1,
        });
      },
      platform(x0, z0, x1, z1, top, style = 'grass') {
        ctx.box(x0, top - DEPTH, z0, x1, top, z1, style);
        // Hanging rock under the slab sells the floating-island look.
        const [cx, cz] = toWorld((x0 + x1) / 2, (z0 + z1) / 2);
        const w = Math.abs(x1 - x0);
        const d = Math.abs(z1 - z0);
        const area = w * d;
        const spikes = Math.max(1, Math.round(area / 22));
        for (let i = 0; i < spikes; i++) {
          const [ox, oz] = dirWorld(decorRng.float(-w / 2.6, w / 2.6), decorRng.float(-d / 2.6, d / 2.6));
          out.decor.push({
            type: 'stalactite',
            pos: [cx + ox, top - DEPTH + 0.2, cz + oz],
            radius: Math.min(w, d) * decorRng.float(0.22, 0.42),
            length: decorRng.float(2.2, 5.5),
            spin: decorRng.float(0, Math.PI * 2),
          });
        }
      },
      gem(x, y, z) {
        const [wx, wz] = toWorld(x, z);
        out.gems.push([wx, y, wz]);
      },
      decor(type, x, y, z, extra = {}) {
        const [wx, wz] = toWorld(x, z);
        out.decor.push({ type, pos: [wx, y, wz], heading, ...extra });
      },
      mover(spec) {
        const [cx, cz] = toWorld(spec.center[0], spec.center[2]);
        const [ax, az] = dirWorld(spec.axis[0], spec.axis[2]);
        const swap = c === 0;
        out.movers.push({
          ...spec,
          center: [cx, spec.center[1], cz],
          axis: [ax, spec.axis[1], az],
          size: swap ? [spec.size[2], spec.size[1], spec.size[0]] : spec.size.slice(),
        });
      },
      trigger(x0, y0, z0, x1, y1, z1) {
        const [ax, az] = toWorld(x0, z0);
        const [bx, bz] = toWorld(x1, z1);
        return {
          min: [Math.min(ax, bx), y0, Math.min(az, bz)],
          max: [Math.max(ax, bx), y1, Math.max(az, bz)],
        };
      },
      toWorld,
    };

    BUILDERS[step.type](ctx, step, out);

    const [cx, cz] = toWorld(0, -HALF);
    const [kx, kz] = toWorld(0, -1.2);
    out.tiles.push({
      index,
      type: step.type,
      heading,
      h,
      exitH: ctx.exitH,
      center: [cx, h, cz],
      min: [cx - HALF, cz - HALF],
      max: [cx + HALF, cz + HALF],
      checkpoint: [kx, h + 1.3, kz],
      hint: HINTS[step.type] || null,
    });

    if (step.type === 'start') {
      const [sx, sz] = toWorld(0, -4.2);
      out.spawn = [sx, h + 1.3, sz];
      out.spawnYaw = heading;
    }

    // Advance to the next tile's entry edge.
    const [fx, fz] = dirWorld(0, -1);
    if (step.type === 'corner') {
      const centerX = ex + fx * HALF;
      const centerZ = ez + fz * HALF;
      heading += step.turn * (Math.PI / 2);
      const nfx = -Math.round(Math.sin(heading));
      const nfz = -Math.round(Math.cos(heading));
      ex = centerX + nfx * HALF;
      ez = centerZ + nfz * HALF;
    } else {
      ex += fx * TILE;
      ez += fz * TILE;
    }
    h = ctx.exitH;
  }

  // World bounds, for the slime-trail map and the fall line.
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  for (const t of out.tiles) {
    minX = Math.min(minX, t.min[0]); minZ = Math.min(minZ, t.min[1]);
    maxX = Math.max(maxX, t.max[0]); maxZ = Math.max(maxZ, t.max[1]);
    minY = Math.min(minY, t.h, t.exitH); maxY = Math.max(maxY, t.h, t.exitH);
  }
  out.bounds = { min: [minX - 2, minY - 3, minZ - 2], max: [maxX + 2, maxY + 7, maxZ + 2] };
  out.killY = minY - 16;
  return out;
}

/** Choose the order of tiles. Tutorial first, then a weighted shuffle. */
function planSequence(rng, levelIndex) {
  const seq = [{ type: 'start' }, { type: 'plain' }];
  if (levelIndex === 1) {
    seq.push({ type: 'lowGate', tutorial: true }, { type: 'plain' }, { type: 'slitGate', tutorial: true }, { type: 'gap' });
  } else {
    seq.push({ type: rng.pick(['lowGate', 'slitGate', 'combo']) });
  }

  const length = 10 + levelIndex * 3;
  const pool = [
    ['gap', 2],
    ['stepsUp', 1.4],
    ['dropDown', 0.9],
    ['lowGate', 1.3],
    ['slitGate', 1.3],
    ['tunnel', 1.2],
    ['pistons', 1.3],
    ['bars', 1.2],
    ['bridge', 1],
    ['plain', 0.8],
  ];
  if (levelIndex >= 2) pool.push(['mover', 1.1], ['combo', 0.9]);
  else pool.push(['mover', 0.5]);

  let heading = 0; // -1 east, 0 north, +1 west
  let lateralRun = 0;
  let h = 0;
  let last = seq[seq.length - 1].type;
  while (seq.length < length) {
    // Turns: a lateral run always comes back north, never reverses.
    if (heading !== 0) {
      lateralRun++;
      if (lateralRun >= 2 && rng.chance(0.55) || lateralRun >= 4) {
        seq.push({ type: 'corner', turn: -heading });
        heading = 0;
        lateralRun = 0;
        last = 'corner';
        continue;
      }
    } else if (last !== 'corner' && seq.length > 4 && rng.chance(0.2)) {
      const turn = rng.chance(0.5) ? 1 : -1;
      seq.push({ type: 'corner', turn });
      heading = turn;
      lateralRun = 0;
      last = 'corner';
      continue;
    }

    let type = rng.weighted(pool);
    let guard = 0;
    while ((type === last || (type === 'stepsUp' && h > 7) || (type === 'dropDown' && h < -4)) && guard++ < 20) {
      type = rng.weighted(pool);
    }
    if (type === 'stepsUp') h += 1.65;
    if (type === 'dropDown') h -= 2.2;
    seq.push({ type });
    last = type;
  }
  if (heading !== 0) seq.push({ type: 'corner', turn: -heading });
  seq.push({ type: 'plain' }, { type: 'goal' });
  return seq;
}

// ------------------------------------------------------------------ tiles --

function edgeDecor(ctx, count, opts = {}) {
  const { decorRng: r, h } = ctx;
  const side = opts.side ?? 0; // 0 both, 1 only +x, -1 only -x
  for (let i = 0; i < count; i++) {
    let sx = side || (r.chance(0.5) ? 1 : -1);
    const x = sx * r.float(3.3, 4.4);
    const z = r.float(opts.z0 ?? -9.4, opts.z1 ?? -0.6);
    const kind = r.weighted([['tree', 3], ['rock', 2], ['crystal', 1], ['mushroom', 1.2], ['bush', 2]]);
    const scale = r.float(0.75, 1.3);
    ctx.decor(kind, x, h, z, { scale, hue: r.next(), spin: r.float(0, 6.28) });
    solidDecor(ctx, kind, x, z, scale);
  }
  for (let i = 0; i < (opts.flowers ?? 6); i++) {
    const sx = r.chance(0.5) ? 1 : -1;
    ctx.decor('flower', sx * r.float(2.2, 4.6), h, r.float(-9.5, -0.5), { hue: r.next(), scale: r.float(0.7, 1.2) });
  }
}

/** Invisible colliders for decor you should bump into (bushes and flowers are squishable). */
function solidDecor(ctx, kind, x, z, scale) {
  const { h } = ctx;
  const r = { tree: 0.22, rock: 0.42, crystal: 0.3, mushroom: 0.16 }[kind];
  if (!r) return;
  const height = { tree: 2.2, rock: 0.55, crystal: 1.2, mushroom: 0.9 }[kind] * scale;
  ctx.box(x - r * scale, h - 0.1, z - r * scale, x + r * scale, h + height, z + r * scale, 'hidden');
}

function gemLine(ctx, z0, z1, y, n = 3, x = 0) {
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 0.5 : i / (n - 1);
    ctx.gem(x, y, z0 + (z1 - z0) * t);
  }
}

/** A wall across the tile with rectangular holes cut out of it. */
function wallWithHoles(ctx, z0, z1, top, holes, style, trim) {
  const { h } = ctx;
  const sorted = holes.slice().sort((a, b) => a.x0 - b.x0);
  let x = -HALF;
  for (const hole of sorted) {
    if (hole.x0 > x + 0.001) ctx.box(x, h, z0, hole.x0, top, z1, style);
    if (hole.y1 < top - 0.001) ctx.box(hole.x0, h + hole.y1, z0, hole.x1, top, z1, style);
    if (hole.y0 > 0.001) ctx.box(hole.x0, h, z0, hole.x1, h + hole.y0, z1, style);
    // Glowing frame, visual only — it hints at the shape the hole wants.
    const t = 0.13;
    const e = 0.004;
    ctx.box(hole.x0 - t, h + hole.y1 - e, z0 - 0.08, hole.x1 + t, h + hole.y1 + t, z1 + 0.08, trim, { collide: false, round: 0.04 });
    if (hole.x0 > -HALF + 0.01) ctx.box(hole.x0 - t, h, z0 - 0.08, hole.x0 + e, h + hole.y1, z1 + 0.08, trim, { collide: false, round: 0.04 });
    if (hole.x1 < HALF - 0.01) ctx.box(hole.x1 - e, h, z0 - 0.08, hole.x1 + t, h + hole.y1, z1 + 0.08, trim, { collide: false, round: 0.04 });
    x = hole.x1;
  }
  if (x < HALF - 0.001) ctx.box(x, h, z0, HALF, top, z1, style);
}

const BUILDERS = {
  start(ctx) {
    const { h } = ctx;
    ctx.platform(-HALF, -TILE, HALF, 0, h);
    ctx.box(-1.3, h - 0.2, -5.5, 1.3, h + 0.04, -2.9, 'pad', { collide: false, round: 0.15 });
    edgeDecor(ctx, 4);
    ctx.decor('sign', 0, h, -9.2, { kind: 'start' });
    gemLine(ctx, -6.5, -9, h + 0.9, 2);
  },

  plain(ctx) {
    const { h, rng } = ctx;
    ctx.platform(-HALF, -TILE, HALF, 0, h);
    if (rng.chance(0.5)) {
      // A low block to hop on, with a gem on top as the reason to.
      const x = rng.float(-2.5, 2.5);
      const z = rng.float(-7.5, -3);
      const bh = rng.pick([0.5, 0.9]);
      ctx.box(x - 0.9, h - 0.2, z - 0.9, x + 0.9, h + bh, z + 0.9, 'stoneGrass');
      ctx.gem(x, h + bh + 0.9, z);
      gemLine(ctx, -1.5, -9, h + 0.9, 2, -x * 0.5);
    } else {
      const wobble = rng.float(-1.5, 1.5);
      for (let i = 0; i < 4; i++) ctx.gem(Math.sin(i * 1.1) * wobble, h + 0.9, -2 - i * 2.2);
    }
    edgeDecor(ctx, 5);
  },

  corner(ctx, step) {
    const { h } = ctx;
    ctx.platform(-HALF, -TILE, HALF, 0, h);
    // Decor goes on the side the path does not leave by, and along the back.
    edgeDecor(ctx, 3, { side: step.turn > 0 ? 1 : -1 });
    const r = ctx.decorRng;
    for (let i = 0; i < 2; i++) {
      const kind = r.pick(['tree', 'rock', 'bush']);
      const x = r.float(-3.5, 3.5), z = r.float(-9.5, -8.6), scale = r.float(0.8, 1.3);
      ctx.decor(kind, x, h, z, { scale, hue: r.next(), spin: r.float(0, 6.28) });
      solidDecor(ctx, kind, x, z, scale);
    }
    ctx.gem(0, h + 0.9, -5);
  },

  gap(ctx) {
    const { h, rng } = ctx;
    const g = rng.float(2.0, 3.2);
    const rise = rng.chance(0.3) ? 0.6 : 0;
    ctx.platform(-HALF, -HALF + g / 2, HALF, 0, h);
    ctx.platform(-HALF, -TILE, HALF, -HALF - g / 2, h + rise);
    for (let i = 0; i < 3; i++) {
      const t = (i + 1) / 4;
      ctx.gem(0, h + 1.4 + Math.sin(t * Math.PI) * 1.2, -HALF + g / 2 + 0.6 - t * (g + 1.2));
    }
    ctx.exitH = h + rise;
    edgeDecor(ctx, 2, { z0: -9.6, z1: -HALF - g / 2 - 0.5, flowers: 3 });
  },

  stepsUp(ctx) {
    const { h } = ctx;
    ctx.platform(-HALF, -3, HALF, 0, h);
    for (let k = 1; k <= 3; k++) {
      const z1 = -3 - 2 * (k - 1);
      const z0 = k === 3 ? -TILE : -3 - 2 * k;
      ctx.box(-HALF, h - DEPTH, z0, HALF, h + 0.55 * k, z1, k % 2 ? 'stoneGrass' : 'grass');
      ctx.gem(0, h + 0.55 * k + 0.9, z1 - 1);
    }
    ctx.decor('stalactite', 0, h - DEPTH + 0.2, -6.5, { radius: 2.4, length: 4.5, spin: 0 });
    ctx.exitH = h + 1.65;
  },

  dropDown(ctx) {
    const { h } = ctx;
    ctx.platform(-HALF, -HALF, HALF, 0, h);
    ctx.platform(-HALF, -TILE, HALF, -HALF, h - 2.2);
    ctx.gem(0, h + 0.4, -HALF - 1.2);
    ctx.gem(0, h - 1.3, -7.5);
    ctx.exitH = h - 2.2;
    edgeDecor(ctx, 2, { z0: -4.5, z1: -0.6, flowers: 3 });
  },

  lowGate(ctx, step) {
    const { h } = ctx;
    ctx.platform(-HALF, -TILE, HALF, 0, h);
    wallWithHoles(ctx, -5.5, -4.5, h + 4.4, [{ x0: -4.55, x1: 4.55, y0: 0, y1: LOW_GAP }], 'stone', 'trimFlat');
    // Battlements, for silhouette.
    for (let x = -4.5; x <= 4.5; x += 1.8) ctx.box(x - 0.45, h + 4.4, -5.5, x + 0.45, h + 5.0, -4.5, 'stone');
    ctx.decor('sign', 0, h + 5.6, -5, { kind: 'flat' });
    ctx.gem(0, h + 0.45, -5);
    ctx.gem(0, h + 0.9, -7.5);
    edgeDecor(ctx, step.tutorial ? 2 : 1, { z0: -9.4, z1: -6.5, flowers: 4 });
  },

  slitGate(ctx, step) {
    const { h, rng } = ctx;
    ctx.platform(-HALF, -TILE, HALF, 0, h);
    const slots = step.tutorial ? [0] : rng.pick([[0], [-2.6, 2.6], [-2.6, 0.4], [-0.4, 2.6], [-3.2, 0, 3.2]]);
    const holes = slots.map((x) => ({ x0: x - SLIT_W / 2, x1: x + SLIT_W / 2, y0: 0, y1: SLIT_H }));
    wallWithHoles(ctx, -5.5, -4.5, h + 6, holes, 'stone', 'trimTall');
    ctx.decor('sign', slots[0], h + 6.6, -5, { kind: 'tall' });
    ctx.gem(slots[slots.length - 1], h + 1.8, -6.8);
    edgeDecor(ctx, 1, { z0: -9.4, z1: -6.8, flowers: 4 });
  },

  bars(ctx) {
    const { h, rng } = ctx;
    ctx.platform(-HALF, -TILE, HALF, 0, h);
    const row = (z0, z1) => {
      let x = -HALF;
      while (x < HALF - 0.01) {
        const remaining = HALF - x;
        let w = rng.float(0.55, 1.3);
        if (remaining - w < SLIT_W + 0.5) w = remaining;
        ctx.box(x, h, z0, x + w, h + 5.4, z1, 'pillar', { round: 0.18 });
        x += w;
        if (x < HALF - 0.01) {
          ctx.box(x - 0.05, h + SLIT_H - 0.004, z0 - 0.06, x + SLIT_W + 0.05, h + SLIT_H + 0.12, z1 + 0.06, 'trimTall', { collide: false, round: 0.04 });
          x += SLIT_W;
        }
      }
      ctx.box(-HALF, h + SLIT_H, z0, HALF, h + 6.1, z1, 'stone');
    };
    row(-3.9, -3.1);
    row(-7.1, -6.3);
    ctx.decor('sign', 0, h + 6.8, -3.5, { kind: 'tall' });
    gemLine(ctx, -4.8, -5.4, h + 1.6, 2, rng.float(-3, 3));
  },

  tunnel(ctx) {
    const { h } = ctx;
    ctx.platform(-HALF, -TILE, HALF, 0, h);
    const top = h + 2.6;
    ctx.box(-HALF, h, -8.6, -1.5, top, -1.6, 'stoneGrass');
    ctx.box(1.5, h, -8.6, HALF, top, -1.6, 'stoneGrass');
    ctx.box(-1.5, h + TUNNEL_H, -8.6, 1.5, top, -1.6, 'stoneGrass');
    for (const z of [-1.6, -8.6]) {
      ctx.box(-1.62, h + TUNNEL_H - 0.004, z - 0.1, 1.62, h + TUNNEL_H + 0.14, z + 0.1, 'trimFlat', { collide: false, round: 0.04 });
    }
    ctx.decor('sign', 0, top + 0.8, -1.8, { kind: 'flat' });
    gemLine(ctx, -3, -7.4, h + 0.45, 3);
    ctx.gem(3.2, top + 0.9, -5);
    const r = ctx.decorRng;
    for (let i = 0; i < 3; i++) ctx.decor('flower', r.float(-4.5, 4.5), top, r.float(-8.2, -2), { hue: r.next(), scale: 1 });
  },

  pistons(ctx) {
    const { h } = ctx;
    ctx.platform(-HALF, -TILE, HALF, 0, h);
    ctx.box(-HALF, h, -9.2, -1.6, h + 5.4, -1.6, 'stone');
    ctx.box(1.6, h, -9.2, HALF, h + 5.4, -1.6, 'stone');
    const travel = 3.4;
    [-3.0, -5.4, -7.8].forEach((z, i) => {
      const thick = 1.0;
      ctx.mover({
        kind: 'piston',
        size: [3.0, thick, 1.9],
        center: [0, h + PISTON_GAP + thick / 2, z],
        axis: [0, 1, 0],
        travel,
        period: 2.7,
        phase: i * 0.31,
        style: 'metal',
        rod: true,
      });
    });
    ctx.decor('sign', 0, h + 6.4, -1.8, { kind: 'flat' });
    gemLine(ctx, -3, -7.8, h + 0.45, 3);
  },

  bridge(ctx) {
    const { h, rng } = ctx;
    ctx.platform(-HALF, -1.5, HALF, 0, h);
    ctx.platform(-HALF, -TILE, HALF, -8.5, h);
    const w = rng.pick([1.5, 1.3, 1.15]);
    const offset = rng.float(-0.5, 0.5);
    ctx.box(-w / 2, h - 0.4, -5.2, w / 2, h, -1.4, 'wood', { round: 0.06 });
    ctx.box(-w / 2 + offset, h - 0.4, -8.6, w / 2 + offset, h, -4.8, 'wood', { round: 0.06 });
    for (const z of [-1.2, -8.8]) {
      ctx.decor('post', -w / 2 - 0.3, h, z, {});
      ctx.decor('post', w / 2 + 0.3, h, z, {});
    }
    ctx.gem(0, h + 0.9, -3.3);
    ctx.gem(offset, h + 0.9, -6.7);
  },

  mover(ctx) {
    const { h, rng } = ctx;
    ctx.platform(-HALF, -2, HALF, 0, h);
    ctx.platform(-HALF, -TILE, HALF, -8, h);
    ctx.mover({
      kind: 'slide',
      size: [3, 0.5, 3],
      center: [0, h - 0.25, -3.5],
      axis: [0, 0, -1],
      travel: 3,
      period: rng.float(4.5, 5.5),
      phase: rng.next(),
      style: 'wood',
    });
    ctx.gem(0, h + 1.6, -5);
  },

  combo(ctx) {
    const { h, rng } = ctx;
    ctx.platform(-HALF, -TILE, HALF, 0, h);
    wallWithHoles(ctx, -3.3, -2.5, h + 4.4, [{ x0: -4.55, x1: 4.55, y0: 0, y1: LOW_GAP }], 'stone', 'trimFlat');
    const x = rng.pick([-2.4, 0, 2.4]);
    wallWithHoles(ctx, -7.5, -6.7, h + 6, [{ x0: x - SLIT_W / 2, x1: x + SLIT_W / 2, y0: 0, y1: SLIT_H }], 'stone', 'trimTall');
    ctx.decor('sign', 0, h + 5, -2.9, { kind: 'flat' });
    ctx.decor('sign', x, h + 6.6, -7.1, { kind: 'tall' });
    ctx.gem(x, h + 0.9, -5);
  },

  goal(ctx, step, out) {
    const { h } = ctx;
    ctx.platform(-HALF, -TILE, HALF, 0, h);
    ctx.box(-2.4, h, -6.6, -1.5, h + 4.2, -5.4, 'pillar', { round: 0.2 });
    ctx.box(1.5, h, -6.6, 2.4, h + 4.2, -5.4, 'pillar', { round: 0.2 });
    ctx.box(-2.8, h + 4.2, -6.8, 2.8, h + 5.0, -5.2, 'stone', { round: 0.2 });
    ctx.box(-1.6, h - 0.2, -7.8, 1.6, h + 0.05, -4.2, 'pad', { collide: false, round: 0.15 });
    const [gx, gz] = ctx.toWorld(0, -6);
    out.goal = {
      ...ctx.trigger(-1.5, h, -6.4, 1.5, h + 4.2, -5.6),
      center: [gx, h + 2.1, gz],
      heading: ctx.heading,
    };
    ctx.decor('portal', 0, h + 2.1, -6, {});
    edgeDecor(ctx, 4, { z0: -9.5, z1: -1 });
  },
};
