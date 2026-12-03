import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { generateLevel } from './level.js';
import { PhysicsWorld } from './world.js';
import { SlimeCube } from './slime.js';
import { SlimeView } from './slime-view.js';
import { WorldView } from './world-view.js';
import { SlimeTrails, Droplets } from './trails.js';
import { createSharedUniforms } from './materials.js';
import { Controls, setupTouch } from './controls.js';

// ------------------------------------------------------------- settings ---
const params = new URLSearchParams(location.search);
const isTouch = (matchMedia('(pointer: coarse)').matches && navigator.maxTouchPoints > 1) || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
document.body.classList.toggle('touch', isTouch);
let seed = Number(params.get('seed')) || Math.floor(Math.random() * 99999) + 1;
let levelIndex = Math.max(1, Number(params.get('level')) || 1);

// ------------------------------------------------------------- renderer ---
const canvas = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.92;

const scene = new THREE.Scene();
const HORIZON = new THREE.Color(0xffd6b0);
scene.fog = new THREE.Fog(HORIZON.clone().lerp(new THREE.Color(0x7fb0e0), 0.7), 70, 300);

const camera = new THREE.PerspectiveCamera(58, innerWidth / innerHeight, 0.08, 600);

const shared = createSharedUniforms();
const sunDir = shared.uSunDir.value.set(0.55, 0.62, 0.32).normalize();

// Sky: a warm gradient with a soft sun. It also feeds the environment map, so
// every glossy surface — slime above all — reflects the sky it sits under.
function makeSky() {
  return new THREE.Mesh(
    new THREE.SphereGeometry(400, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: { uSun: { value: sunDir } },
      vertexShader: 'varying vec3 vDir; void main() { vDir = normalize(position); vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_Position = p.xyww; }',
      fragmentShader: /* glsl */ `
        uniform vec3 uSun;
        varying vec3 vDir;
        void main() {
          vec3 d = normalize(vDir);
          vec3 zenith = vec3(0.24, 0.52, 0.86);
          vec3 mid = vec3(0.48, 0.71, 0.95);
          vec3 horizon = vec3(1.0, 0.84, 0.69);
          vec3 below = vec3(0.42, 0.64, 0.88);
          vec3 c = mix(horizon, mid, smoothstep(0.0, 0.22, d.y));
          c = mix(c, zenith, smoothstep(0.2, 0.85, d.y));
          c = mix(c, below, smoothstep(0.0, -0.35, d.y));
          float s = max(dot(d, uSun), 0.0);
          c += vec3(1.0, 0.85, 0.6) * (pow(s, 6.0) * 0.25 + pow(s, 64.0) * 0.6);
          c += vec3(1.0, 0.97, 0.9) * smoothstep(0.9993, 0.9997, s) * 3.0;
          gl_FragColor = vec4(c, 1.0);
        }`,
    })
  );
}
const sky = makeSky();
sky.frustumCulled = false;
scene.add(sky);

const pmrem = new THREE.PMREMGenerator(renderer);
{
  const envScene = new THREE.Scene();
  envScene.add(makeSky());
  // A bright ground bounce so undersides are not black in reflections.
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(800, 800), new THREE.MeshBasicMaterial({ color: 0x8fbf6a }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -60;
  envScene.add(ground);
  scene.environment = pmrem.fromScene(envScene, 0.02).texture;
  scene.environmentIntensity = 0.5;
}

const hemi = new THREE.HemisphereLight(0xbfe0ff, 0x8a7a5a, 0.5);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xfff0dc, 2.5);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
const SHADOW = 24;
Object.assign(sun.shadow.camera, { left: -SHADOW, right: SHADOW, top: SHADOW, bottom: -SHADOW, near: 1, far: 140 });
sun.shadow.bias = -0.0006;
sun.shadow.normalBias = 0.035;
scene.add(sun, sun.target);
shared.uSunColor.value.copy(sun.color);

// ------------------------------------------------------------ post -------
const composerTarget = new THREE.WebGLRenderTarget(innerWidth, innerHeight, { type: THREE.HalfFloatType, samples: 4 });
const composer = new EffectComposer(renderer, composerTarget);
composer.setPixelRatio(renderer.getPixelRatio());
composer.setSize(innerWidth, innerHeight);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth / 2, innerHeight / 2), 0.5, 0.55, 1.3);
composer.addPass(bloom);
composer.addPass(new OutputPass());

// ---------------------------------------------------------- the game -----
const worldView = new WorldView(scene, shared);
const trails = new SlimeTrails(renderer, shared);
let physics = new PhysicsWorld({ boxes: [], movers: [] });
const slime = new SlimeCube(physics, { position: [0, 3, 0] });
const slimeView = new SlimeView(slime, shared);
scene.add(slimeView.group);
const droplets = new Droplets(scene, physics, trails, shared.uSlimeColor.value);
const glow = new THREE.PointLight(0x7dff6a, 3, 7, 2);
scene.add(glow);

const controls = new Controls(camera, canvas, physics);
controls.isTouch = isTouch;

let level = null;
let checkpoint = 0;
let gemsGot = 0;
let finished = 0;     // > 0 while the level-complete banner is up
let elapsed = 0;
let lastMode = 'cube';
let idleTime = 0;

const hud = {
  level: document.getElementById('hud-level'),
  gems: document.getElementById('hud-gems'),
  hint: document.getElementById('hint'),
  shapes: [...document.querySelectorAll('#shapes [data-shape]')],
  banner: document.getElementById('banner'),
  bannerText: document.getElementById('banner-text'),
};

function loadLevel(newSeed, index) {
  seed = newSeed;
  levelIndex = index;
  level = generateLevel(seed, levelIndex);
  physics = new PhysicsWorld(level);
  slime.world = physics;
  droplets.setWorld(physics);
  controls.world = physics;
  worldView.build(level, physics);
  trails.setBounds(level.bounds);
  checkpoint = 0;
  gemsGot = 0;
  finished = 0;
  slime.reset(level.spawn, level.spawnYaw);
  controls.face(level.spawnYaw);
  camera.position.set(level.spawn[0], level.spawn[1] + 3, level.spawn[2] + 7);
  hud.level.textContent = `level ${levelIndex} · seed ${seed}`;
  hud.banner.classList.remove('show');
  const url = new URL(location.href);
  url.searchParams.set('seed', seed);
  url.searchParams.set('level', levelIndex);
  history.replaceState(null, '', url);
}

function respawn() {
  const tile = level.tiles[checkpoint];
  slime.reset(tile.checkpoint, tile.heading);
  controls.face(tile.heading);
  droplets.splash(tile.checkpoint[0], tile.checkpoint[1], tile.checkpoint[2], 0, 4, 0, 0.08);
}

function tileAt(x, z) {
  for (const t of level.tiles) {
    if (x >= t.min[0] && x <= t.max[0] && z >= t.min[1] && z <= t.max[1]) return t;
  }
  return null;
}

// ------------------------------------------------------------- step -------
const FIXED = 1 / 60;
const center = new THREE.Vector3();

function step(dt) {
  const input = controls.consume();
  if (input.respawn) respawn();
  if (input.skip) { loadLevel(seed + 1, levelIndex + 1); return; }

  const move = controls.moveDirection();
  const shape = finished > 0 ? 'cube' : controls.shape;
  physics.update(dt);
  // Stand still for a moment and the slime turns round to look at you.
  idleTime = move.lengthSq() > 0.01 ? 0 : idleTime + dt;
  const face = idleTime > 1.2 ? controls.yaw + Math.PI : undefined;
  slime.update(dt, { move: finished > 0 ? { x: 0, z: 0 } : move, jump: input.jump, shape, face });

  // Lay trail where the bottom touches.
  const sx = Math.sqrt(slime.shape[0] * slime.shape[2]);
  for (let i = 0; i < slime.contactCount; i++) {
    const c = i * 4;
    trails.stamp(slime.contacts[c], slime.contacts[c + 1], slime.contacts[c + 2], 0.17 + 0.13 * sx, 1);
  }

  center.set(slime.center.x, slime.center.y, slime.center.z);
  const speed = Math.hypot(slime.velocity.x, slime.velocity.z);

  // Goo flies off on hard landings…
  if (slime.impact > 7) {
    const n = Math.min(18, Math.round(slime.impact * 1.1));
    const ext = slime.extents();
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const out = 2 + Math.random() * 3 + slime.impact * 0.15;
      droplets.splash(center.x + Math.cos(a) * ext[0] * 0.5, center.y - ext[1] * 0.35, center.z + Math.sin(a) * ext[2] * 0.5,
        Math.cos(a) * out, 2 + Math.random() * 4, Math.sin(a) * out, 0.04 + Math.random() * 0.06);
    }
  }
  // …drips off while sliding fast…
  if (slime.grounded && speed > 2.5 && slime.contactCount > 0 && Math.random() < speed * 0.012) {
    const c = Math.floor(Math.random() * slime.contactCount) * 4;
    droplets.bead(slime.contacts[c], slime.contacts[c + 1], slime.contacts[c + 2], 0.05 + Math.random() * 0.06);
  }
  // …and squirts out the sides when you squash.
  if (shape === 'flat' && lastMode !== 'flat' && slime.grounded) {
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.random() * 0.4;
      droplets.splash(center.x, center.y, center.z, Math.cos(a) * 3.5, 2.5, Math.sin(a) * 3.5, 0.04 + Math.random() * 0.04);
    }
  }
  lastMode = shape;

  // Gems.
  const ext = slime.extents();
  const got = worldView.collect(center, Math.max(ext[0], ext[1], ext[2]) * 0.5 + 0.35);
  if (got) {
    gemsGot += got;
    hud.gems.classList.remove('pop');
    void hud.gems.offsetWidth;
    hud.gems.classList.add('pop');
  }

  // Checkpoints: the furthest tile you have stood on.
  const tile = tileAt(center.x, center.z);
  if (tile && slime.grounded && tile.index > checkpoint && Math.abs(center.y - tile.h) < 3) checkpoint = tile.index;

  // Goal.
  const g = level.goal;
  if (g && finished === 0 && center.x > g.min[0] - 0.3 && center.x < g.max[0] + 0.3 && center.y > g.min[1] - 0.5 && center.y < g.max[1] && center.z > g.min[2] - 0.3 && center.z < g.max[2] + 0.3) {
    finished = 3.2;
    worldView.sparkle(center, 80, 0x9cff8a);
    hud.bannerText.innerHTML = `level ${levelIndex} cleared<small>${gemsGot} / ${level.gems.length} gems</small>`;
    hud.banner.classList.add('show');
  }
  if (finished > 0) {
    finished -= dt;
    if (finished <= 0) loadLevel(seed + 1, levelIndex + 1);
  }

  if (center.y < level.killY) respawn();

  // Hint for whatever is on this tile.
  hintTile = tile;
}

let hintTile = null;
let shownHint = '';
const KEYS = isTouch
  ? { flat: 'hold FLAT', tall: 'hold TALL', jump: 'JUMP', both: 'FLAT then TALL' }
  : { flat: 'hold Q / right mouse', tall: 'hold E / left mouse', jump: 'Space', both: 'Q, then E' };

function updateHint() {
  let text = '';
  if (hintTile?.hint && finished <= 0) {
    const { text: t, key } = hintTile.hint;
    text = key ? `<b>${KEYS[key]}</b> ${t}` : t;
  }
  if (text !== shownHint) {
    shownHint = text;
    hud.hint.innerHTML = text;
    hud.hint.classList.toggle('show', !!text);
  }
}

// ----------------------------------------------------------- render -------
function render(frame, alpha) {
  elapsed += frame;
  shared.uTime.value = elapsed;

  slimeView.update(alpha, frame, elapsed);
  worldView.update(frame, elapsed);
  droplets.update(frame);
  trails.update(frame);

  const b = slimeView.bounds;
  center.set(b.center[0], b.center[1], b.center[2]);
  const speed = Math.hypot(slime.velocity.x, slime.velocity.z);
  controls.distance = 6.4 + (slime.mode === 'tall' ? 1.2 : 0) - (slime.mode === 'flat' ? 0.8 : 0);
  controls.update(frame, center, b.half[1] * 2, speed);

  // Keep the shadow frustum centred on the player, snapped to texels so it
  // does not shimmer as you move.
  const texel = (SHADOW * 2) / sun.shadow.mapSize.x;
  const fx = Math.round(center.x / texel) * texel;
  const fz = Math.round(center.z / texel) * texel;
  sun.target.position.set(fx, center.y, fz);
  sun.position.set(fx + sunDir.x * 60, center.y + sunDir.y * 60, fz + sunDir.z * 60);
  glow.position.copy(center);

  for (const el of hud.shapes) el.classList.toggle('on', el.dataset.shape === slime.mode);
  updateHint();
  hud.gems.textContent = `${gemsGot} / ${level.gems.length}`;

  if (bloomOn) composer.render(frame);
  else renderer.render(scene, camera);
}

// --------------------------------------------- adapt to slow hardware -----
let bloomOn = true;
const downgrades = [
  () => { renderer.setPixelRatio(1); composer.setPixelRatio(1); resize(); return 'resolution'; },
  () => { bloomOn = false; return 'bloom'; },
  () => { slimeView.setTransmission(0); return 'slime refraction'; },
  () => { renderer.shadowMap.enabled = false; sun.castShadow = false; return 'shadows'; },
];
let sampleN = 0, sampleT = 0, stage = 0;
function measure(frame) {
  if (stage >= downgrades.length || frame > 0.5) return;
  sampleN++; sampleT += frame;
  if (sampleN < 150) return;
  const avg = sampleT / sampleN;
  sampleN = 0; sampleT = 0;
  if (avg < 0.03) return;
  console.info(`[slime] ${(1 / avg).toFixed(0)} fps — dropped ${downgrades[stage++]()}`);
}

// ------------------------------------------------------------- loop -------
const clock = new THREE.Clock();
let accumulator = 0;
function tick() {
  requestAnimationFrame(tick);
  const frame = Math.min(clock.getDelta(), 0.1);
  if (!window.slime.paused) {
    accumulator += frame;
    let steps = 0;
    while (accumulator >= FIXED && steps < 5) { step(FIXED); accumulator -= FIXED; steps++; }
    if (steps === 5) accumulator = 0;
  }
  render(frame, Math.min(1, accumulator / FIXED));
  measure(frame);
}

function resize() {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  composer.setSize(innerWidth, innerHeight);
}
addEventListener('resize', resize);
addEventListener('orientationchange', () => setTimeout(resize, 120));

// ------------------------------------------------------------- boot -------
const overlay = document.getElementById('overlay');
document.getElementById('start').addEventListener('click', (e) => { e.stopPropagation(); controls.start(); });
overlay.addEventListener('click', () => controls.start());
document.getElementById('reroll').addEventListener('click', (e) => {
  e.stopPropagation();
  loadLevel(Math.floor(Math.random() * 99999) + 1, 1);
});
if (isTouch) {
  setupTouch(controls, canvas, {
    stick: document.getElementById('stick'),
    knob: document.getElementById('stick-knob'),
    jump: document.getElementById('btn-jump'),
    flat: document.getElementById('btn-flat'),
    tall: document.getElementById('btn-tall'),
    respawn: document.getElementById('btn-respawn'),
  });
}

loadLevel(seed, levelIndex);

// Console handle, e.g. slime.cube.stiffness = 150 for wobblier jello.
window.slime = {
  scene, camera, renderer, shared, controls, trails, droplets,
  get cube() { return slime; },
  get level() { return level; },
  get world() { return physics; },
  load: loadLevel,
  paused: false,
  step: (n = 1, input) => { for (let i = 0; i < n; i++) step(FIXED, input); },
};
window.__slimeBooted = true;
tick();
