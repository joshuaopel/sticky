/**
 * Headless checks for SLIME CUBE: the generator is deterministic and sane,
 * and the jello physics squeezes through exactly the gaps it should.
 */
import { generateLevel, LOW_GAP, SLIT_W, SLIT_H, TILE } from '../cube/src/level.js';
import { PhysicsWorld } from '../cube/src/world.js';
import { SlimeCube, SHAPES } from '../cube/src/slime.js';

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`);
}

const DT = 1 / 60;
const finite = (s) => s.pos.every(Number.isFinite);
function run(world, slime, frames, input = {}) {
  for (let i = 0; i < frames; i++) {
    world.update(DT);
    slime.update(DT, input);
  }
}

// ---------------------------------------------------------------- level ---
{
  const a = generateLevel(42, 1);
  const b = generateLevel(42, 1);
  const c = generateLevel(43, 1);
  check('same seed, same level', JSON.stringify(a) === JSON.stringify(b));
  check('different seed, different level', JSON.stringify(a) !== JSON.stringify(c));

  let overlaps = 0;
  let missingGoal = 0;
  let tutorials = 0;
  for (let seed = 1; seed <= 60; seed++) {
    for (const lvl of [1, 2, 4]) {
      const L = generateLevel(seed, lvl);
      if (!L.goal) missingGoal++;
      const t = L.tiles;
      for (let i = 0; i < t.length; i++) for (let j = i + 1; j < t.length; j++) {
        const dx = Math.abs(t[i].center[0] - t[j].center[0]);
        const dz = Math.abs(t[i].center[2] - t[j].center[2]);
        if (dx < TILE - 0.01 && dz < TILE - 0.01) overlaps++;
      }
      if (lvl === 1 && t[2].type === 'lowGate' && t[4].type === 'slitGate') tutorials++;
    }
  }
  check('180 generated levels never overlap themselves', overlaps === 0, `overlaps=${overlaps}`);
  check('every level has a goal', missingGoal === 0);
  check('level 1 always teaches flat, then tall', tutorials === 60);

  const L = generateLevel(5, 3);
  check('later levels are longer', L.tiles.length > generateLevel(5, 1).tiles.length, `${L.tiles.length} tiles`);
  check('levels carry gems', L.gems.length > 10, `${L.gems.length}`);
}

// ------------------------------------------------------ settle and slide --
{
  const L = generateLevel(7, 1);
  const world = new PhysicsWorld(L);
  const slime = new SlimeCube(world, { position: L.spawn });
  run(world, slime, 150);
  check('slime stays finite after the drop', finite(slime));
  check('slime rests on the start platform', slime.grounded && Math.abs(slime.center.y - 0.6) < 0.25, `y=${slime.center.y.toFixed(2)}`);
  const ext = slime.localBounds();
  check('resting jello sags a little', ext.half[1] < ext.half[0], `h=${(ext.half[1] * 2).toFixed(2)} w=${(ext.half[0] * 2).toFixed(2)}`);

  const z0 = slime.center.z;
  run(world, slime, 60, { move: { x: 0, z: -1 } });
  check('slides where it is pushed', slime.center.z < z0 - 2.5, `dz=${(slime.center.z - z0).toFixed(2)}`);

  // It keeps wobbling for a while after it stops: that is the jello.
  run(world, slime, 6);
  const wob = [];
  for (let i = 0; i < 40; i++) { run(world, slime, 1); wob.push(slime.localBounds().half[2]); }
  const swing = Math.max(...wob) - Math.min(...wob);
  check('stopping makes it wobble', swing > 0.02, `swing=${swing.toFixed(3)}`);
  run(world, slime, 180);
  check('and the wobble dies down', Math.hypot(slime.velocity.x, slime.velocity.z) < 0.3);
}

// --------------------------------------------------- shapes keep volume ---
{
  for (const [name, s] of Object.entries(SHAPES)) {
    const v = s[0] * s[1] * s[2];
    check(`${name} shape has unit volume`, Math.abs(v - 1) < 0.01, `v=${v.toFixed(3)}`);
  }
}

// ------------------------------------------ a synthetic obstacle course ---
function course(kind) {
  const boxes = [{ min: [-6, -2, -30], max: [6, 0, 6] }];
  if (kind === 'low') boxes.push({ min: [-6, LOW_GAP, -5.5], max: [6, 6, -4.5] });
  if (kind === 'slit') {
    boxes.push({ min: [-6, 0, -5.5], max: [-SLIT_W / 2, 7, -4.5] });
    boxes.push({ min: [SLIT_W / 2, 0, -5.5], max: [6, 7, -4.5] });
    boxes.push({ min: [-SLIT_W / 2, SLIT_H, -5.5], max: [SLIT_W / 2, 7, -4.5] });
  }
  if (kind === 'step') boxes.push({ min: [-6, 0, -30], max: [6, 1.65, -3] });
  return new PhysicsWorld({ boxes, movers: [] });
}

function attempt(kind, shape, frames = 300, jump = false) {
  const world = course(kind);
  const slime = new SlimeCube(world, { position: [0, 0.8, 0] });
  run(world, slime, 40, { shape });
  for (let i = 0; i < frames; i++) {
    world.update(DT);
    slime.update(DT, { move: { x: 0, z: -1 }, shape, jump: jump && i % 30 === 0 });
  }
  return slime;
}

{
  const cube = attempt('low', 'cube', 600);
  const flat = attempt('low', 'flat');
  check('a cube cannot get under the low wall', cube.center.z > -5.0, `z=${cube.center.z.toFixed(2)}`);
  check('a flat slime slips under it', flat.center.z < -7, `z=${flat.center.z.toFixed(2)}`);
  check('squeezing under stays finite', finite(flat));

  const cubeSlit = attempt('slit', 'cube');
  const tallSlit = attempt('slit', 'tall');
  const flatSlit = attempt('slit', 'flat');
  check('a cube cannot fit the slit', cubeSlit.center.z > -4.4, `z=${cubeSlit.center.z.toFixed(2)}`);
  check('a flat slime cannot fit the slit', flatSlit.center.z > -4.4, `z=${flatSlit.center.z.toFixed(2)}`);
  check('a tall slime fits through the slit', tallSlit.center.z < -7, `z=${tallSlit.center.z.toFixed(2)}`);

  const noJump = attempt('step', 'cube', 180);
  const jumped = attempt('step', 'cube', 180, true);
  check('the step blocks a slime that does not jump', noJump.center.y < 1.4, `y=${noJump.center.y.toFixed(2)}`);
  check('a jump clears the step', jumped.center.y > 1.8 && jumped.center.z < -5, `y=${jumped.center.y.toFixed(2)} z=${jumped.center.z.toFixed(2)}`);
}

// ------------------------------------------------------------- pistons ---
{
  const spec = { kind: 'piston', size: [3, 1, 2], center: [0, 0.8 + 0.5, -2], axis: [0, 1, 0], travel: 3.4, period: 2.7, phase: 0.85, style: 'metal' };
  const world = new PhysicsWorld({ boxes: [{ min: [-6, -2, -30], max: [6, 0, 6] }], movers: [spec] });
  const slime = new SlimeCube(world, { position: [0, 0.8, -2] });
  let minH = Infinity;
  for (let i = 0; i < 300; i++) {
    world.update(DT);
    slime.update(DT, {});
    minH = Math.min(minH, slime.localBounds().half[1] * 2);
  }
  check('a piston squashes the jello', minH < 1.0, `min height=${minH.toFixed(2)}`);
  check('getting squashed stays finite', finite(slime));
  run(world, slime, 1);
  const m = world.movers[0];
  check('the piston reports its own velocity', Number.isFinite(m.vel[1]));
}

// --------------------------------------------- full level, scripted run ---
{
  // Drive a level by its tiles: aim at the next tile, pick the shape the
  // tile asks for, jump at gaps. Not a solver — a smoke test that a real
  // generated level is traversable by the shapes it was built for.
  const L = generateLevel(7, 1);
  const world = new PhysicsWorld(L);
  const slime = new SlimeCube(world, { position: L.spawn });
  let reached = 0;
  for (let f = 0; f < 60 * 50 && reached < 6; f++) {
    const next = L.tiles[Math.min(L.tiles.length - 1, reached + 1)];
    const here = L.tiles[reached];
    const want = here.hint?.key === 'flat' ? 'flat' : here.hint?.key === 'tall' ? 'tall' : 'cube';
    const tx = next.checkpoint[0] - slime.center.x;
    const tz = next.checkpoint[2] - slime.center.z;
    const l = Math.hypot(tx, tz) || 1;
    world.update(DT);
    slime.update(DT, { move: { x: tx / l, z: tz / l }, shape: want, jump: here.type === 'gap' && f % 20 === 0 });
    if (Math.hypot(tx, tz) < 1.2) reached++;
    if (slime.center.y < L.killY) break;
  }
  check('a scripted run gets through the tutorial gates', reached >= 5, `reached tile ${reached}`);
}

console.log(failures ? `\n${failures} failing` : '\nall checks passed');
process.exit(failures ? 1 : 0);
