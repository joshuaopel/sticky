import * as THREE from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { createSlimeMaterial } from './materials.js';

/**
 * Renders the slime. The mesh is a rounded cube whose every vertex is bound to
 * the physics lattice by trilinear weights — a free-form deformation — so the
 * smooth skin follows every squash and wobble of the 125 particles inside it.
 * The skin sits one particle radius outside the lattice (trilinear
 * extrapolation), so it touches the floor where the particles do.
 */
export class SlimeView {
  constructor(slime, shared, options = {}) {
    this.slime = slime;
    this.shared = shared;

    const segments = options.segments ?? 12;
    const rounding = 0.2;
    const box = new THREE.BoxGeometry(1, 1, 1, segments, segments, segments);
    box.deleteAttribute('normal');
    box.deleteAttribute('uv');
    const geometry = mergeVertices(box);
    const pos = geometry.attributes.position;
    const count = pos.count;

    // Round the box: pull each vertex onto a rounded-box surface.
    const inner = 0.5 - rounding;
    const restAttr = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const ix = Math.max(-inner, Math.min(inner, x));
      const iy = Math.max(-inner, Math.min(inner, y));
      const iz = Math.max(-inner, Math.min(inner, z));
      let dx = x - ix, dy = y - iy, dz = z - iz;
      const l = Math.hypot(dx, dy, dz);
      if (l > 1e-6) { x = ix + (dx / l) * rounding; y = iy + (dy / l) * rounding; z = iz + (dz / l) * rounding; }
      pos.setXYZ(i, x, y, z);
      restAttr[i * 3] = x; restAttr[i * 3 + 1] = y; restAttr[i * 3 + 2] = z;
    }
    geometry.setAttribute('aRest', new THREE.BufferAttribute(restAttr, 3));
    pos.setUsage(THREE.DynamicDrawUsage);
    geometry.computeVertexNormals();
    this.geometry = geometry;

    // Bind vertices to the lattice.
    const visual = slime.size + slime.pr * 1.9;
    this.binding = this._bind(restAttr, count, visual);
    this.vertexCount = count;

    this.material = createSlimeMaterial(shared, { transmission: options.transmission });
    this.uniforms = this.material.userData.uniforms;
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;   // its shadow is the caustic projection in the world shader
    this.mesh.receiveShadow = true;
    this.mesh.renderOrder = 2;

    this.group = new THREE.Group();
    this.group.add(this.mesh);

    this._buildEyes(visual);
    this._buildBubbles(visual);

    this.positions = new Float32Array(slime.count * 3);
    this.bounds = { center: [0, 0, 0], half: [0, 0, 0] };
    this._rot = new THREE.Matrix3();
    this.blink = 0;
    this.blinkTimer = 2;
    this.squish = 0;
  }

  /** Trilinear weights (with extrapolation) from unit-cube coords to lattice particles. */
  _bind(rest, count, visual) {
    const s = this.slime;
    const n = s.n;
    const idx = new Uint16Array(count * 8);
    const w = new Float32Array(count * 8);
    for (let i = 0; i < count; i++) {
      const u = [];
      const c = [];
      for (let a = 0; a < 3; a++) {
        const g = (rest[i * 3 + a] * visual / s.size + 0.5) * (n - 1);
        const cell = Math.max(0, Math.min(n - 2, Math.floor(g)));
        c.push(cell);
        u.push(g - cell);
      }
      let k = 0;
      for (let dz = 0; dz < 2; dz++) for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        idx[i * 8 + k] = s.index(c[0] + dx, c[1] + dy, c[2] + dz);
        w[i * 8 + k] = (dx ? u[0] : 1 - u[0]) * (dy ? u[1] : 1 - u[1]) * (dz ? u[2] : 1 - u[2]);
        k++;
      }
    }
    return { idx, w };
  }

  /** Bind a single rest-space point (unit cube coords) the same way. */
  _bindPoint(x, y, z, visual) {
    const b = this._bind(new Float32Array([x, y, z]), 1, visual);
    return b;
  }

  _evalPoint(b, out, offset = 0) {
    const P = this.positions;
    let x = 0, y = 0, z = 0;
    for (let k = 0; k < 8; k++) {
      const p = b.idx[offset + k] * 3;
      const wk = b.w[offset + k];
      x += P[p] * wk; y += P[p + 1] * wk; z += P[p + 2] * wk;
    }
    return out.set(x, y, z);
  }

  _buildEyes(visual) {
    const eyeMat = new THREE.MeshPhysicalMaterial({ color: 0x0c1410, roughness: 0.15, clearcoat: 1, clearcoatRoughness: 0.05 });
    const shineMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const eyeGeo = new THREE.SphereGeometry(1, 20, 14);
    this.eyes = [];
    for (const side of [-1, 1]) {
      const eye = new THREE.Group();
      const ball = new THREE.Mesh(eyeGeo, eyeMat);
      ball.scale.set(0.12, 0.18, 0.06);
      const shine = new THREE.Mesh(eyeGeo, shineMat);
      shine.scale.set(0.036, 0.045, 0.026);
      shine.position.set(0.035, 0.06, -0.045);
      eye.add(ball, shine);
      this.group.add(eye);
      // A point just inside the front face (local -z), and one deeper, to aim along.
      const front = this._bindPoint(side * 0.19, 0.12, -0.5, visual);
      const back = this._bindPoint(side * 0.17, 0.12, -0.2, visual);
      this.eyes.push({ eye, front, back, side });
    }
    this._eyeA = new THREE.Vector3();
    this._eyeB = new THREE.Vector3();
  }

  _buildBubbles(visual) {
    const count = 14;
    const mat = new THREE.MeshStandardMaterial({ color: 0xeaffe0, emissive: 0x5cff7a, emissiveIntensity: 0.35, roughness: 0.2 });
    this.bubbles = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 10, 8), mat, count);
    this.bubbles.frustumCulled = false;
    this.bubbleState = [];
    for (let i = 0; i < count; i++) {
      this.bubbleState.push({
        x: (Math.random() - 0.5) * 0.6,
        y: (Math.random() - 0.5) * 0.7,
        z: (Math.random() - 0.5) * 0.6,
        r: 0.015 + Math.random() * 0.035,
        speed: 0.04 + Math.random() * 0.08,
        phase: Math.random() * 6.28,
      });
    }
    this.visual = visual;
    this.group.add(this.bubbles);
    this._m = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._s = new THREE.Vector3();
    this._p = new THREE.Vector3();
  }

  /** alpha: 0..1 between the last two physics steps. */
  update(alpha, dt, time) {
    const s = this.slime;
    const P = this.positions;
    const a = s.snap, b = s.pos;
    for (let i = 0; i < P.length; i++) P[i] = a[i] + (b[i] - a[i]) * alpha;

    // Skin.
    const out = this.geometry.attributes.position.array;
    const { idx, w } = this.binding;
    for (let v = 0; v < this.vertexCount; v++) {
      let x = 0, y = 0, z = 0;
      const o = v * 8;
      for (let k = 0; k < 8; k++) {
        const p = idx[o + k] * 3;
        const wk = w[o + k];
        x += P[p] * wk; y += P[p + 1] * wk; z += P[p + 2] * wk;
      }
      out[v * 3] = x; out[v * 3 + 1] = y; out[v * 3 + 2] = z;
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.computeVertexNormals();

    // Eyes: sit on the front face, look along it, blink now and then.
    this.blinkTimer -= dt;
    if (this.blinkTimer < 0) { this.blink = 0.14; this.blinkTimer = 2 + Math.random() * 3.5; }
    this.blink = Math.max(0, this.blink - dt);
    const lid = this.blink > 0 ? 0.12 : 1;
    const flat = s.shape[1];
    for (const e of this.eyes) {
      this._evalPoint(e.front, this._eyeA);
      this._evalPoint(e.back, this._eyeB);
      e.eye.position.copy(this._eyeA);
      this._p.subVectors(this._eyeA, this._eyeB).normalize();
      e.eye.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), this._p);
      const squash = Math.min(1.25, Math.max(0.55, Math.sqrt(flat)));
      e.eye.scale.set(1 / Math.sqrt(squash), squash * lid, 1);
    }

    // Bubbles drift up through the jello and wrap around.
    for (let i = 0; i < this.bubbleState.length; i++) {
      const st = this.bubbleState[i];
      st.y += st.speed * dt;
      if (st.y > 0.38) st.y = -0.38;
      const bx = st.x + Math.sin(time * 1.3 + st.phase) * 0.04;
      const bz = st.z + Math.cos(time * 1.1 + st.phase) * 0.04;
      const bnd = this._bindPoint(bx, st.y, bz, this.visual);
      this._evalPoint(bnd, this._p);
      this._s.setScalar(st.r);
      this._m.compose(this._p, this._q, this._s);
      this.bubbles.setMatrixAt(i, this._m);
    }
    this.bubbles.instanceMatrix.needsUpdate = true;

    // Uniforms for the caustics, inside the body and in its shadow.
    s.localBounds(this.bounds, P);
    const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
    // world -> cube frame: rotate by -yaw about Y. Matrix3.set is row-major.
    this.shared.uCubeRot.value.set(c, 0, -sn, 0, 1, 0, sn, 0, c);
    this.shared.uCubeCenter.value.set(...this.bounds.center);
    this.shared.uCubeHalf.value.set(...this.bounds.half);
    this.squish += (Math.min(1, s.squeeze * 3 + s.impact * 0.05) - this.squish) * Math.min(1, dt * 6);
    this.uniforms.uSquish.value = this.squish;
  }

  setTransmission(value) {
    this.material.transmission = value;
    this.uniforms.uRimBoost.value = value > 0 ? 1 : 2;
    this.material.needsUpdate = true;
  }
}
