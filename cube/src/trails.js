import * as THREE from 'three';

/**
 * Slime trails.
 *
 * A top-down "wetness" map covers the whole level. Red is how fresh the slime
 * is, green is the height it was laid at (so the world shader only shows it
 * on the surface it was actually left on). Every physics step, the slime's
 * ground contacts are stamped into it as soft discs with MAX blending; every
 * so often a fade pass knocks one step off red, so trails dry up over ~40 s.
 * It is ping-ponged between two 8-bit targets: no float textures needed, so it
 * works on every phone that runs WebGL2.
 *
 * The world material reads the map, darkens and tints the albedo, drops
 * roughness to wet gloss and bends the normal along the trail's edge so it
 * looks raised.
 */
export class SlimeTrails {
  constructor(renderer, shared) {
    this.renderer = renderer;
    this.shared = shared;
    this.maxStamps = 1024;
    this.stampCount = 0;

    const geometry = new THREE.BufferGeometry();
    this.stampPos = new Float32Array(this.maxStamps * 3);
    this.stampData = new Float32Array(this.maxStamps * 3); // radius, strength, height01
    geometry.setAttribute('position', new THREE.BufferAttribute(this.stampPos, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aData', new THREE.BufferAttribute(this.stampData, 3).setUsage(THREE.DynamicDrawUsage));
    this.stampGeometry = geometry;

    this.stampMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uMin: { value: new THREE.Vector2() },
        uSize: { value: new THREE.Vector2(1, 1) },
        uPx: { value: 0.1 },
      },
      vertexShader: /* glsl */ `
        attribute vec3 aData;
        uniform vec2 uMin;
        uniform vec2 uSize;
        uniform float uPx;
        varying vec2 vData;
        void main() {
          vec2 c = (position.xz - uMin) / uSize * 2.0 - 1.0;
          gl_Position = vec4(c, 0.0, 1.0);
          gl_PointSize = max(2.0, aData.x * 2.0 / uPx);
          vData = aData.yz;
        }`,
      fragmentShader: /* glsl */ `
        varying vec2 vData;
        void main() {
          float d = length(gl_PointCoord - 0.5) * 2.0;
          if (d > 1.0) discard;
          float a = (1.0 - d * d) * vData.x;
          if (a < 0.02) discard;
          gl_FragColor = vec4(a, vData.y, 0.0, 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    this.points = new THREE.Points(geometry, this.stampMaterial);
    this.points.frustumCulled = false;
    this.stampScene = new THREE.Scene();
    this.stampScene.add(this.points);

    this.fadeMaterial = new THREE.ShaderMaterial({
      uniforms: { tSrc: { value: null }, uDecay: { value: 1 / 255 } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: /* glsl */ `
        uniform sampler2D tSrc;
        uniform float uDecay;
        varying vec2 vUv;
        void main() {
          vec4 t = texture2D(tSrc, vUv);
          gl_FragColor = vec4(max(t.r - uDecay, 0.0), t.g, 0.0, 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.fadeMaterial);
    quad.frustumCulled = false;
    this.fadeScene = new THREE.Scene();
    this.fadeScene.add(quad);
    this.camera = new THREE.Camera();

    this.targets = null;
    this.current = 0;
    this.fadeTimer = 0;
    this.fadeInterval = 0.16;
  }

  /** Size the map to the level. */
  setBounds(bounds) {
    const [minX, minY, minZ] = bounds.min;
    const [maxX, maxY, maxZ] = bounds.max;
    const sizeX = maxX - minX;
    const sizeZ = maxZ - minZ;
    const px = Math.max(0.09, Math.max(sizeX, sizeZ) / 2048);
    const w = Math.ceil(sizeX / px);
    const h = Math.ceil(sizeZ / px);
    this.px = px;
    this.minY = minY;
    this.rangeY = maxY - minY;

    this.targets?.forEach((t) => t.dispose());
    const options = {
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    this.targets = [new THREE.WebGLRenderTarget(w, h, options), new THREE.WebGLRenderTarget(w, h, options)];
    this.current = 0;
    const r = this.renderer;
    const oldColor = r.getClearColor(new THREE.Color());
    const oldAlpha = r.getClearAlpha();
    r.setClearColor(0x000000, 0);
    for (const t of this.targets) { r.setRenderTarget(t); r.clear(true, false, false); }
    r.setRenderTarget(null);
    r.setClearColor(oldColor, oldAlpha);

    const u = this.stampMaterial.uniforms;
    u.uMin.value.set(minX, minZ);
    u.uSize.value.set(sizeX, sizeZ);
    u.uPx.value = px;
    this.shared.uTrailMin.value.set(minX, minZ);
    this.shared.uTrailSize.value.set(sizeX, sizeZ);
    this.shared.uTrailTexel.value.set(1 / w, 1 / h);
    this.shared.uTrailH.value.set(minY, this.rangeY);
    this.shared.uTrail.value = this.targets[0].texture;
    this.stampCount = 0;
  }

  stamp(x, y, z, radius, strength = 1) {
    if (this.stampCount >= this.maxStamps) return;
    const i = this.stampCount++;
    this.stampPos[i * 3] = x; this.stampPos[i * 3 + 1] = y; this.stampPos[i * 3 + 2] = z;
    this.stampData[i * 3] = radius;
    this.stampData[i * 3 + 1] = Math.min(1, strength);
    this.stampData[i * 3 + 2] = Math.min(1, Math.max(0, (y - this.minY) / this.rangeY));
  }

  /** Run the fade and draw this frame's stamps. Call once per rendered frame. */
  update(dt) {
    if (!this.targets) return;
    const r = this.renderer;
    const autoClear = r.autoClear;
    r.autoClear = false;

    this.fadeTimer += dt;
    if (this.fadeTimer >= this.fadeInterval) {
      this.fadeTimer = 0;
      const src = this.targets[this.current];
      const dst = this.targets[1 - this.current];
      this.fadeMaterial.uniforms.tSrc.value = src.texture;
      r.setRenderTarget(dst);
      r.render(this.fadeScene, this.camera);
      this.current = 1 - this.current;
    }

    if (this.stampCount > 0) {
      this.stampGeometry.attributes.position.needsUpdate = true;
      this.stampGeometry.attributes.aData.needsUpdate = true;
      this.stampGeometry.setDrawRange(0, this.stampCount);
      r.setRenderTarget(this.targets[this.current]);
      r.render(this.stampScene, this.camera);
      this.stampCount = 0;
    }

    r.setRenderTarget(null);
    r.autoClear = autoClear;
    this.shared.uTrail.value = this.targets[this.current].texture;
  }
}

/**
 * Goo droplets: flung off on hard landings and dripped while sliding fast.
 * In the air they fall; when they hit a top surface they become little
 * jello beads that sit there, shrink and dry up, and leave a spot of trail.
 */
export class Droplets {
  constructor(scene, world, trails, color) {
    this.world = world;
    this.trails = trails;
    this.max = 220;
    const material = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(color).multiplyScalar(0.85),
      roughness: 0.08,
      clearcoat: 1,
      clearcoatRoughness: 0.04,
      emissive: new THREE.Color(color).multiplyScalar(0.18),
      sheen: 0.5,
      sheenColor: new THREE.Color(0xe0ffd0),
    });
    this.mesh = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 12, 8), material, this.max);
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.castShadow = false;
    scene.add(this.mesh);
    this.items = [];
    this._m = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._p = new THREE.Vector3();
    this._s = new THREE.Vector3();
  }

  clear() {
    this.items.length = 0;
    this.mesh.count = 0;
  }

  setWorld(world) {
    this.world = world;
    this.clear();
  }

  splash(x, y, z, vx, vy, vz, r) {
    if (this.items.length >= this.max) this.items.shift();
    this.items.push({ x, y, z, vx, vy, vz, r, life: 0, maxLife: 7 + Math.random() * 4, stuck: false, stretch: 1 });
  }

  bead(x, y, z, r) {
    if (this.items.length >= this.max) this.items.shift();
    this.items.push({ x, y, z, vx: 0, vy: 0, vz: 0, r, life: 0, maxLife: 5 + Math.random() * 4, stuck: true, stretch: 1 });
  }

  update(dt) {
    const items = this.items;
    for (let i = items.length - 1; i >= 0; i--) {
      const d = items[i];
      d.life += dt;
      if (d.life > d.maxLife) { items.splice(i, 1); continue; }
      if (d.stuck) continue;
      d.vy -= 24 * dt;
      const nx = d.x + d.vx * dt, ny = d.y + d.vy * dt, nz = d.z + d.vz * dt;
      const box = this.world.inside(nx, ny, nz);
      if (box) {
        if (d.y >= box.max[1] - 0.05) {
          d.x = nx; d.z = nz; d.y = box.max[1];
          d.stuck = true;
          d.life = 0;
          this.trails?.stamp(d.x, d.y, d.z, d.r * 3.2, 0.9);
        } else {
          items.splice(i, 1); // hit a wall: it just splats out of sight
        }
        continue;
      }
      d.x = nx; d.y = ny; d.z = nz;
      d.stretch = 1 + Math.min(1.5, Math.hypot(d.vx, d.vy, d.vz) * 0.08);
      if (d.y < -60) items.splice(i, 1);
    }

    const n = Math.min(items.length, this.max);
    for (let i = 0; i < n; i++) {
      const d = items[i];
      const fade = d.stuck ? Math.max(0, 1 - Math.pow(d.life / d.maxLife, 2)) : 1;
      const wob = d.stuck ? 1 + 0.12 * Math.sin(d.life * 14) * Math.exp(-d.life * 3) : 1;
      if (d.stuck) {
        this._s.set(d.r * fade * wob, d.r * 0.55 * fade / wob, d.r * fade * wob);
        this._p.set(d.x, d.y + d.r * 0.2 * fade, d.z);
      } else {
        this._s.set(d.r / Math.sqrt(d.stretch), d.r * d.stretch, d.r / Math.sqrt(d.stretch));
        this._p.set(d.x, d.y, d.z);
      }
      this._m.compose(this._p, this._q, this._s);
      this.mesh.setMatrixAt(i, this._m);
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}
