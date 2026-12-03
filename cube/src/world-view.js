import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createWorldMaterial, NOISE_GLSL } from './materials.js';
import { Rng } from './rng.js';

/**
 * Builds everything you see of a level from the generator's data. All static
 * blocks are merged into one mesh (one material, colours in vertex
 * attributes); decor is low-poly, flat-shaded and merged too; movers are their
 * own meshes so they can move.
 */

const NO_GRASS = 1e4;
const STYLES = {
  grass: { top: 0x8fd24c, side: 0xcf9c68, rough: 0.92 },
  stoneGrass: { top: 0x84cc4c, side: 0xbdb5a6, rough: 0.86 },
  stone: { top: 0xe2d8c4, side: 0xcfc4b0, rough: 0.82, noGrass: true },
  pillar: { top: 0xf0e6d2, side: 0xe4d8c2, rough: 0.7, noGrass: true },
  trimFlat: { top: 0xffb36a, side: 0xff9a45, emit: [1.9, 0.62, 0.1], rough: 0.35, noGrass: true },
  trimTall: { top: 0x8ff0ff, side: 0x6fe2ff, emit: [0.12, 0.95, 1.9], rough: 0.35, noGrass: true },
  wood: { top: 0xc48a52, side: 0x9a6438, rough: 0.78, noGrass: true },
  metal: { top: 0xd8dde6, side: 0xf06a4a, rough: 0.38, noGrass: true },
  pad: { top: 0xe9d7a6, side: 0xd9bf82, emit: [0.05, 0.04, 0.01], rough: 0.5, noGrass: true },
};

const _c = new THREE.Color();

function boxGeometry(min, max, style, round) {
  const w = max[0] - min[0], h = max[1] - min[1], d = max[2] - min[2];
  const r = Math.max(0.005, Math.min(round, w / 2 - 0.001, h / 2 - 0.001, d / 2 - 0.001));
  const geo = new RoundedBoxGeometry(w, h, d, 2, r);
  geo.deleteAttribute('uv');
  geo.translate((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
  paint(geo, style, max[1]);
  return geo;
}

function paint(geo, styleName, topY) {
  const style = STYLES[styleName] || STYLES.stone;
  const n = geo.attributes.position.count;
  const top = new Float32Array(n * 3), side = new Float32Array(n * 3), emit = new Float32Array(n * 3), params = new Float32Array(n * 2);
  const t = _c.set(style.top).toArray();
  const s = _c.set(style.side).toArray();
  const e = style.emit || [0, 0, 0];
  for (let i = 0; i < n; i++) {
    top.set(t, i * 3); side.set(s, i * 3); emit.set(e, i * 3);
    params[i * 2] = style.noGrass ? NO_GRASS : topY;
    params[i * 2 + 1] = style.rough;
  }
  geo.setAttribute('aTop', new THREE.BufferAttribute(top, 3));
  geo.setAttribute('aSide', new THREE.BufferAttribute(side, 3));
  geo.setAttribute('aEmit', new THREE.BufferAttribute(emit, 3));
  geo.setAttribute('aParams', new THREE.BufferAttribute(params, 2));
}

// ----------------------------------------------------------------- decor --

const FOLIAGE = [
  [0x7ccf4a, 0x5fb63c], [0x9ad85a, 0x6cbf45], [0xffa7c4, 0xf27fa8], [0x5cc4a0, 0x3fa886], [0xffc96a, 0xf4a548],
];
const CAPS = [0xf2574a, 0xb45cf0, 0xff9a3c, 0x4ab8f0];
const CRYSTALS = [[0.3, 1.0, 1.6], [1.4, 0.4, 1.6], [0.5, 1.6, 0.7], [1.6, 0.9, 0.3]];
const FLOWERS = [0xffffff, 0xffe066, 0xff8ab4, 0xa98bff, 0x7ee0ff];

function colored(geo, color, jitter = 0, rng = null) {
  geo = geo.index ? geo.toNonIndexed() : geo;
  geo.deleteAttribute('uv');
  const n = geo.attributes.position.count;
  const col = new Float32Array(n * 3);
  const c = new THREE.Color(color);
  for (let i = 0; i < n; i += 3) {
    const k = jitter && rng ? 1 + (rng.next() - 0.5) * jitter : 1;
    for (let j = 0; j < 3 && i + j < n; j++) {
      col[(i + j) * 3] = c.r * k; col[(i + j) * 3 + 1] = c.g * k; col[(i + j) * 3 + 2] = c.b * k;
    }
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return geo;
}

function place(geo, x, y, z, sx = 1, sy = 1, sz = 1, ry = 0, rx = 0, rz = 0) {
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
    new THREE.Vector3(sx, sy, sz)
  );
  geo.applyMatrix4(m);
  return geo;
}

function buildDecor(level, rng) {
  const solid = [];
  const glow = [];
  const clouds = [];

  for (const d of level.decor) {
    const [x, y, z] = d.pos;
    const s = d.scale ?? 1;
    const hueIndex = Math.floor((d.hue ?? 0) * 997);
    switch (d.type) {
      case 'tree': {
        const [a, b] = FOLIAGE[hueIndex % FOLIAGE.length];
        const trunkH = 1.3 * s;
        solid.push(place(colored(new THREE.CylinderGeometry(0.1 * s, 0.17 * s, trunkH, 6), 0x8a5a3a), x, y + trunkH / 2, z, 1, 1, 1, d.spin));
        const blobs = 2 + (hueIndex % 2);
        for (let i = 0; i < blobs; i++) {
          const r = (0.75 - i * 0.16) * s;
          const ox = Math.sin(d.spin + i * 2.1) * 0.22 * s;
          const oz = Math.cos(d.spin + i * 2.1) * 0.22 * s;
          solid.push(place(colored(new THREE.IcosahedronGeometry(r, 1), i % 2 ? b : a, 0.12, rng), x + ox, y + trunkH + i * 0.55 * s, z + oz, 1, 0.88, 1, d.spin + i));
        }
        break;
      }
      case 'bush': {
        const [a, b] = FOLIAGE[hueIndex % FOLIAGE.length];
        for (let i = 0; i < 3; i++) {
          const r = (0.42 - i * 0.07) * s;
          solid.push(place(colored(new THREE.IcosahedronGeometry(r, 1), i % 2 ? b : a, 0.14, rng),
            x + Math.sin(d.spin + i * 2.3) * 0.32 * s, y + r * 0.7, z + Math.cos(d.spin + i * 2.3) * 0.32 * s, 1, 0.8, 1, i));
        }
        break;
      }
      case 'rock': {
        solid.push(place(colored(new THREE.DodecahedronGeometry(0.5 * s, 0), 0xa9a196, 0.16, rng), x, y + 0.2 * s, z, 1.1, 0.7, 0.95, d.spin, 0.2, 0.1));
        solid.push(place(colored(new THREE.DodecahedronGeometry(0.25 * s, 0), 0xb8b0a4, 0.16, rng), x + 0.45 * s, y + 0.1 * s, z + 0.2 * s, 1, 0.7, 1, d.spin * 2));
        break;
      }
      case 'mushroom': {
        const cap = CAPS[hueIndex % CAPS.length];
        solid.push(place(colored(new THREE.CylinderGeometry(0.1 * s, 0.14 * s, 0.7 * s, 7), 0xf6ecd8), x, y + 0.35 * s, z));
        solid.push(place(colored(new THREE.SphereGeometry(0.42 * s, 9, 5, 0, Math.PI * 2, 0, Math.PI / 2), cap, 0.08, rng), x, y + 0.66 * s, z, 1, 0.75, 1, d.spin));
        for (let i = 0; i < 4; i++) {
          const a = d.spin + i * 1.6;
          solid.push(place(colored(new THREE.IcosahedronGeometry(0.05 * s, 0), 0xffffff), x + Math.cos(a) * 0.25 * s, y + 0.86 * s, z + Math.sin(a) * 0.25 * s));
        }
        break;
      }
      case 'crystal': {
        const col = CRYSTALS[hueIndex % CRYSTALS.length];
        const color = new THREE.Color(col[0] * 0.45, col[1] * 0.45, col[2] * 0.45);
        for (let i = 0; i < 4; i++) {
          const a = d.spin + i * 1.7;
          const len = (0.9 - i * 0.15) * s;
          glow.push(place(colored(new THREE.OctahedronGeometry(0.18 * s, 0), color), x + Math.cos(a) * 0.18 * s * i, y + len * 0.5, z + Math.sin(a) * 0.18 * s * i, 1, len * 3.2, 1, a, Math.cos(a) * 0.3, Math.sin(a) * 0.3));
        }
        solid.push(place(colored(new THREE.DodecahedronGeometry(0.3 * s, 0), 0x9a9288), x, y + 0.05, z, 1.2, 0.5, 1.2));
        break;
      }
      case 'flower': {
        const color = FLOWERS[hueIndex % FLOWERS.length];
        solid.push(place(colored(new THREE.CylinderGeometry(0.015, 0.02, 0.28 * s, 4), 0x4f9a3a), x, y + 0.14 * s, z));
        solid.push(place(colored(new THREE.IcosahedronGeometry(0.075 * s, 0), color), x, y + 0.3 * s, z, 1, 0.6, 1, d.hue * 6));
        glow.push(place(colored(new THREE.IcosahedronGeometry(0.03 * s, 0), new THREE.Color(0.9, 0.7, 0.15)), x, y + 0.33 * s, z));
        break;
      }
      case 'stalactite': {
        const len = d.length;
        const r = d.radius;
        solid.push(place(colored(new THREE.ConeGeometry(r, len * 0.55, 7), 0x9c7656, 0.14, rng), x, y - len * 0.27, z, 1, 1, 1, d.spin, Math.PI));
        solid.push(place(colored(new THREE.ConeGeometry(r * 0.6, len, 6), 0x8a6a52, 0.14, rng), x + r * 0.25, y - len * 0.5, z - r * 0.15, 1, 1, 1, d.spin + 1, Math.PI));
        if (rng.chance(0.4)) {
          const col = CRYSTALS[Math.floor(rng.next() * CRYSTALS.length)];
          glow.push(place(colored(new THREE.OctahedronGeometry(0.22, 0), new THREE.Color(col[0] * 0.5, col[1] * 0.5, col[2] * 0.5)), x - r * 0.4, y - len * 0.42, z, 1, 3, 1, 0, Math.PI));
        }
        break;
      }
      case 'post': {
        solid.push(place(colored(new THREE.CylinderGeometry(0.1, 0.12, 1.1, 6), 0x9a6438), x, y + 0.55, z));
        glow.push(place(colored(new THREE.IcosahedronGeometry(0.11, 0), new THREE.Color(1.2, 0.8, 0.3)), x, y + 1.18, z));
        break;
      }
      case 'sign': {
        // Glowing pictograms: what shape the next obstacle wants.
        const kind = d.kind;
        const color = kind === 'flat' ? new THREE.Color(1.6, 0.6, 0.14) : kind === 'tall' ? new THREE.Color(0.18, 0.9, 1.6) : new THREE.Color(0.5, 1.6, 0.4);
        const [w, h] = kind === 'flat' ? [1.3, 0.34] : kind === 'tall' ? [0.36, 1.25] : [0.7, 0.7];
        const t = 0.07;
        const parts = [
          [0, h / 2, w + t, t], [0, -h / 2, w + t, t], [-w / 2, 0, t, h], [w / 2, 0, t, h],
        ];
        for (const [ox, oy, bw, bh] of parts) {
          const g = new THREE.BoxGeometry(bw, bh, 0.06);
          const isZ = Math.abs(Math.sin(d.heading)) < 0.5;
          glow.push(place(colored(g, color), x + (isZ ? ox : 0), y + oy, z + (isZ ? 0 : ox), 1, 1, 1, d.heading));
        }
        // Arrows squeezing the frame.
        const arrows = kind === 'flat' ? [[0, h / 2 + 0.28, Math.PI], [0, -h / 2 - 0.28, 0]] : kind === 'tall' ? [[-w / 2 - 0.28, 0, -Math.PI / 2], [w / 2 + 0.28, 0, Math.PI / 2]] : [];
        for (const [ox, oy, rot] of arrows) {
          const isZ = Math.abs(Math.sin(d.heading)) < 0.5;
          glow.push(place(colored(new THREE.ConeGeometry(0.14, 0.24, 3), color), x + (isZ ? ox : 0), y + oy, z + (isZ ? 0 : ox), 1, 1, 0.4, d.heading, 0, rot));
        }
        break;
      }
      default:
        break;
    }
  }

  // A sea of clouds far below, and a few puffs drifting at island height.
  const [minX, minY, minZ] = level.bounds.min;
  const [maxX, , maxZ] = level.bounds.max;
  const cr = new Rng(level.seed * 31 + 7);
  const spanX = maxX - minX + 120, spanZ = maxZ - minZ + 120;
  const cloudCount = Math.min(260, Math.round((spanX * spanZ) / 160));
  for (let i = 0; i < cloudCount; i++) {
    const x = minX - 60 + cr.next() * spanX;
    const z = minZ - 60 + cr.next() * spanZ;
    const y = minY - 22 + cr.float(-3, 3);
    const r = cr.float(3, 7);
    clouds.push(place(colored(new THREE.IcosahedronGeometry(r, 1), 0xffffff, 0.06, cr), x, y, z, 1.4, 0.55, 1.4, cr.next() * 6));
  }
  for (let i = 0; i < 26; i++) {
    const x = minX - 30 + cr.next() * (spanX - 60);
    const z = minZ - 30 + cr.next() * (spanZ - 60);
    const y = minY + cr.float(-8, 14);
    // Keep puffs off the path.
    if (level.tiles.some((t) => Math.abs(t.center[0] - x) < 12 && Math.abs(t.center[2] - z) < 12)) continue;
    for (let k = 0; k < 4; k++) {
      const r = cr.float(1.2, 2.6);
      clouds.push(place(colored(new THREE.IcosahedronGeometry(r, 1), 0xffffff, 0.05, cr), x + k * 1.8 - 2.7, y + cr.float(-0.4, 0.6), z + cr.float(-1, 1), 1.2, 0.75, 1));
    }
  }

  return { solid, glow, clouds };
}

// ------------------------------------------------------------------ view --

export class WorldView {
  constructor(scene, shared, options = {}) {
    this.scene = scene;
    this.shared = shared;
    this.options = options;
    this.group = new THREE.Group();
    scene.add(this.group);

    this.worldMaterial = createWorldMaterial(shared);
    this.metalMaterial = createWorldMaterial(shared, { metalness: 0.65, envMapIntensity: 1.2 });
    this.decorMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.85 });
    this.glowMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.3, metalness: 0 });
    this.glowMaterial.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n totalEmissiveRadiance += vColor.rgb * 1.7;');
    };
    this.cloudMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 1, emissive: 0x6a7f9a, emissiveIntensity: 0.35 });

    this.gemMaterial = new THREE.MeshStandardMaterial({ color: 0xffd34a, emissive: 0xff9a10, emissiveIntensity: 1.25, roughness: 0.2, metalness: 0.3, flatShading: true });
    this.portalMaterial = this._portalMaterial();
    this.movers = [];
  }

  _portalMaterial() {
    return new THREE.ShaderMaterial({
      uniforms: { uTime: this.shared.uTime, uOpen: { value: 1 } },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: /* glsl */ `
        uniform float uTime;
        varying vec2 vUv;
        ${NOISE_GLSL}
        void main() {
          vec2 p = (vUv - 0.5) * vec2(1.0, 1.4);
          float r = length(p);
          float a = atan(p.y, p.x);
          float swirl = sin(a * 3.0 + r * 14.0 - uTime * 3.0) * 0.5 + 0.5;
          float web = causticWeb(vec3(p * 6.0, uTime * 0.4), uTime);
          float edge = smoothstep(0.5, 0.42, r);
          float rim = smoothstep(0.3, 0.48, r) * edge;
          vec3 col = mix(vec3(0.25, 1.0, 0.55), vec3(0.6, 0.3, 1.0), swirl);
          col = col * (0.35 + 0.65 * swirl) + web * vec3(0.8, 1.0, 0.9) * 0.8 + rim * vec3(1.0, 0.9, 0.6);
          gl_FragColor = vec4(col * 0.9, edge * (0.78 + 0.2 * swirl));
        }`,
    });
  }

  clear() {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      child.traverse?.((o) => { if (o.geometry) o.geometry.dispose(); });
    }
    this.movers = [];
  }

  build(level, physicsWorld) {
    this.clear();
    const rng = new Rng(level.seed * 13 + level.level);

    const geos = [];
    for (const b of level.boxes) {
      if (b.style === 'hidden') continue;
      geos.push(boxGeometry(b.min, b.max, b.style, b.round));
    }
    const merged = mergeGeometries(geos);
    geos.forEach((g) => g.dispose());
    const mesh = new THREE.Mesh(merged, this.worldMaterial);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.group.add(mesh);
    this.levelMesh = mesh;

    // Movers.
    physicsWorld.movers.forEach((box) => {
      const spec = box.spec;
      const geo = boxGeometry([-spec.size[0] / 2, -spec.size[1] / 2, -spec.size[2] / 2], [spec.size[0] / 2, spec.size[1] / 2, spec.size[2] / 2], spec.style, 0.12);
      const m = new THREE.Mesh(geo, spec.style === 'metal' ? this.metalMaterial : this.worldMaterial);
      m.castShadow = true;
      m.receiveShadow = true;
      if (spec.rod) {
        const rodGeo = new THREE.CylinderGeometry(0.22, 0.22, 6, 10);
        paint(rodGeo, 'metal', NO_GRASS);
        rodGeo.deleteAttribute('uv');
        const rod = new THREE.Mesh(rodGeo, this.metalMaterial);
        rod.position.y = spec.size[1] / 2 + 3;
        rod.castShadow = true;
        m.add(rod);
      }
      this.group.add(m);
      this.movers.push({ mesh: m, box });
    });

    // Decor.
    const { solid, glow, clouds } = buildDecor(level, rng);
    if (solid.length) {
      const d = new THREE.Mesh(mergeGeometries(solid), this.decorMaterial);
      d.castShadow = true;
      d.receiveShadow = true;
      this.group.add(d);
    }
    if (glow.length) this.group.add(new THREE.Mesh(mergeGeometries(glow), this.glowMaterial));
    if (clouds.length) this.group.add(new THREE.Mesh(mergeGeometries(clouds), this.cloudMaterial));
    [...solid, ...glow, ...clouds].forEach((g) => g.dispose());

    // Gems.
    this.gemData = level.gems.map((p, i) => ({ pos: new THREE.Vector3(...p), taken: false, phase: i * 0.7 }));
    this.gems = new THREE.InstancedMesh(new THREE.OctahedronGeometry(0.26, 0), this.gemMaterial, Math.max(1, this.gemData.length));
    this.gems.count = this.gemData.length;
    this.gems.castShadow = true;
    this.gems.frustumCulled = false;
    this.group.add(this.gems);

    // Portal.
    const portalDecor = level.decor.find((d) => d.type === 'portal');
    if (portalDecor) {
      const portal = new THREE.Mesh(new THREE.PlaneGeometry(3.0, 4.2), this.portalMaterial);
      portal.position.set(...portalDecor.pos);
      portal.rotation.y = portalDecor.heading;
      this.group.add(portal);
      const light = new THREE.PointLight(0x8cff9a, 6, 12, 2);
      light.position.copy(portal.position);
      this.group.add(light);
    }

    this._m = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._e = new THREE.Euler();
    this._s = new THREE.Vector3();
    this.burst = this._makeBurst();
    this.group.add(this.burst.points);
  }

  _makeBurst() {
    const max = 240;
    const pos = new Float32Array(max * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    // A soft round sprite, drawn once.
    const c = document.createElement('canvas');
    c.width = c.height = 32;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.35, 'rgba(255,255,255,0.8)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 32, 32);
    const points = new THREE.Points(geo, new THREE.PointsMaterial({
      color: 0xffe080, size: 0.22, map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    }));
    points.frustumCulled = false;
    return { points, pos, vel: new Float32Array(max * 3), life: new Float32Array(max), max, next: 0 };
  }

  sparkle(p, count = 26, color) {
    const b = this.burst;
    if (color) b.points.material.color.set(color);
    for (let i = 0; i < count; i++) {
      const k = b.next++ % b.max;
      b.pos[k * 3] = p.x; b.pos[k * 3 + 1] = p.y; b.pos[k * 3 + 2] = p.z;
      const a = Math.random() * Math.PI * 2, u = Math.random() * 2 - 1, sp = 2 + Math.random() * 3;
      const s = Math.sqrt(1 - u * u);
      b.vel[k * 3] = Math.cos(a) * s * sp; b.vel[k * 3 + 1] = u * sp + 2; b.vel[k * 3 + 2] = Math.sin(a) * s * sp;
      b.life[k] = 0.8 + Math.random() * 0.4;
    }
  }

  /** Returns how many gems were picked up this frame. */
  collect(center, radius) {
    let got = 0;
    for (const g of this.gemData) {
      if (g.taken) continue;
      if (g.pos.distanceToSquared(center) < radius * radius) {
        g.taken = true;
        got++;
        this.sparkle(g.pos);
      }
    }
    return got;
  }

  update(dt, time) {
    for (const { mesh, box } of this.movers) {
      mesh.position.set((box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2);
    }
    if (this.gems) {
      for (let i = 0; i < this.gemData.length; i++) {
        const g = this.gemData[i];
        const s = g.taken ? 0 : 1;
        this._e.set(0.3, time * 1.6 + g.phase, 0);
        this._q.setFromEuler(this._e);
        this._s.set(s, s * 1.3, s);
        const p = g.pos.clone();
        p.y += Math.sin(time * 2 + g.phase) * 0.12;
        this._m.compose(p, this._q, this._s);
        this.gems.setMatrixAt(i, this._m);
      }
      this.gems.instanceMatrix.needsUpdate = true;
    }
    const b = this.burst;
    if (b) {
      for (let k = 0; k < b.max; k++) {
        if (b.life[k] <= 0) { b.pos[k * 3 + 1] = -9999; continue; }
        b.life[k] -= dt;
        b.vel[k * 3 + 1] -= 9 * dt;
        b.pos[k * 3] += b.vel[k * 3] * dt; b.pos[k * 3 + 1] += b.vel[k * 3 + 1] * dt; b.pos[k * 3 + 2] += b.vel[k * 3 + 2] * dt;
      }
      b.points.geometry.attributes.position.needsUpdate = true;
    }
  }
}
