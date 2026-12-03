/**
 * The slime cube: a 5x5x5 lattice of Verlet particles held in shape by a
 * jello spring.
 *
 * Every particle is pulled toward a goal position — its rest offset, scaled by
 * the current shape and turned by the current heading, around the body's
 * centre of mass. Because the goal is centred on the actual centre of mass the
 * springs are internal (they sum to zero) and the body keeps its momentum; and
 * because the damping only acts on velocity *relative* to the centre of mass,
 * the body wobbles freely for a while after every bump. That is the jello.
 *
 * On top of that:
 *   - soft edge constraints between lattice neighbours, so a dent spreads
 *     instead of moving one particle on its own;
 *   - per-particle contacts against the world, with friction and moving-box
 *     carry, which is where all the squash comes from;
 *   - three shapes — cube, flat and tall — all with the same volume, blended
 *     smoothly. Squeezing through things is just the goal changing shape while
 *     the walls push back.
 *
 * Pure math over typed arrays: runs in node for the tests.
 */

export const SHAPES = {
  cube: [1, 1, 1],
  flat: [1.62, 0.381, 1.62],
  tall: [0.632, 2.5, 0.632],
};

const OFFSETS = [
  [1, 0, 0], [0, 1, 0], [0, 0, 1],
  [1, 1, 0], [1, -1, 0], [1, 0, 1], [1, 0, -1], [0, 1, 1], [0, 1, -1],
];

export class SlimeCube {
  constructor(world, options = {}) {
    this.world = world;
    this.n = options.n ?? 5;
    this.size = options.size ?? 1.1;          // lattice span, particle centre to centre
    this.pr = options.particleRadius ?? 0.1;  // collision radius
    const n = this.n;
    const count = n * n * n;
    this.count = count;

    this.rest = new Float32Array(count * 3);   // offsets from centre, unscaled
    this.pos = new Float32Array(count * 3);
    this.prev = new Float32Array(count * 3);
    this.snap = new Float32Array(count * 3);   // positions at the start of the last step, for render interpolation
    this.heightFrac = new Float32Array(count); // 0 bottom .. 1 top, for the jump

    const idx = (x, y, z) => x + n * (y + n * z);
    for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const i = idx(x, y, z);
      this.rest[i * 3] = (x / (n - 1) - 0.5) * this.size;
      this.rest[i * 3 + 1] = (y / (n - 1) - 0.5) * this.size;
      this.rest[i * 3 + 2] = (z / (n - 1) - 0.5) * this.size;
      this.heightFrac[i] = y / (n - 1);
    }
    this.index = idx;

    const ea = [], eb = [], ed = [];
    for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      for (const [dx, dy, dz] of OFFSETS) {
        const X = x + dx, Y = y + dy, Z = z + dz;
        if (X < 0 || Y < 0 || Z < 0 || X >= n || Y >= n || Z >= n) continue;
        const a = idx(x, y, z), b = idx(X, Y, Z);
        ea.push(a); eb.push(b);
        ed.push(this.rest[b * 3] - this.rest[a * 3], this.rest[b * 3 + 1] - this.rest[a * 3 + 1], this.rest[b * 3 + 2] - this.rest[a * 3 + 2]);
      }
    }
    this.edgeA = new Uint16Array(ea);
    this.edgeB = new Uint16Array(eb);
    this.edgeDelta = new Float32Array(ed);

    // --- tuning ---------------------------------------------------------
    this.stiffness = 300;        // jello spring, 1/s^2 — sets the wobble frequency (~2.8 Hz)
    this.wobbleDamping = 3.2;    // damping of motion relative to the centre of mass
    this.edgeStiffness = 0.22;
    this.gravity = -24;
    this.airDrag = 0.15;
    this.moveAccel = 34;
    this.brakeAccel = 20;
    this.maxSpeed = 6.2;
    this.airControl = 0.45;
    this.jumpSpeed = 9.4;
    this.friction = 0.55;        // idle grip (fraction of tangential slip removed per substep)
    this.moveFriction = 0.06;    // grip while driving: slimes slide
    this.shapeRate = 9;
    this.turnRate = 9;
    this.substeps = 3;

    // --- state ----------------------------------------------------------
    this.shape = [1, 1, 1];
    this.mode = 'cube';
    this.yaw = 0;
    this.center = { x: 0, y: 0, z: 0 };
    this.velocity = { x: 0, y: 0, z: 0 };
    this.grounded = false;
    this.groundTimer = 0;
    this.jumpCooldown = 0;
    this.groundNormal = { x: 0, y: 1, z: 0 };
    this.hop = 0;
    this.impact = 0;             // hardest landing speed in the last step (m/s)
    this.squeeze = 0;            // how hard the world is squashing us, 0..1-ish
    this.contactCount = 0;
    this.contacts = new Float32Array(count * 4); // x, y(surface), z, normalY of ground contacts
    this._candidates = [];

    this.reset(options.position ?? [0, 2, 0], options.yaw ?? 0);
  }

  reset(position, yaw = 0) {
    const [px, py, pz] = position;
    this.yaw = yaw;
    this.shape = [1, 1, 1];
    this.mode = 'cube';
    const c = Math.cos(yaw), s = Math.sin(yaw);
    for (let i = 0; i < this.count; i++) {
      const i3 = i * 3;
      const rx = this.rest[i3], ry = this.rest[i3 + 1], rz = this.rest[i3 + 2];
      this.pos[i3] = px + rx * c + rz * s;
      this.pos[i3 + 1] = py + ry;
      this.pos[i3 + 2] = pz - rx * s + rz * c;
    }
    this.prev.set(this.pos);
    this.snap.set(this.pos);
    this.groundTimer = 0;
    this.grounded = false;
    this._measure(1);
  }

  _measure(h) {
    let cx = 0, cy = 0, cz = 0, vx = 0, vy = 0, vz = 0;
    const p = this.pos, q = this.prev;
    for (let i = 0; i < p.length; i += 3) {
      cx += p[i]; cy += p[i + 1]; cz += p[i + 2];
      vx += p[i] - q[i]; vy += p[i + 1] - q[i + 1]; vz += p[i + 2] - q[i + 2];
    }
    const inv = 1 / this.count;
    this.center.x = cx * inv; this.center.y = cy * inv; this.center.z = cz * inv;
    this.velocity.x = vx * inv / h; this.velocity.y = vy * inv / h; this.velocity.z = vz * inv / h;
  }

  /** World-space extents of the body, measured in its own heading frame. */
  localBounds(out = { center: [0, 0, 0], half: [0, 0, 0] }, positions = this.pos) {
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const cx = this.center.x, cy = this.center.y, cz = this.center.z;
    for (let i = 0; i < positions.length; i += 3) {
      const dx = positions[i] - cx, dy = positions[i + 1] - cy, dz = positions[i + 2] - cz;
      const lx = dx * c - dz * s;
      const lz = dx * s + dz * c;
      if (lx < minX) minX = lx; if (lx > maxX) maxX = lx;
      if (dy < minY) minY = dy; if (dy > maxY) maxY = dy;
      if (lz < minZ) minZ = lz; if (lz > maxZ) maxZ = lz;
    }
    const mx = (minX + maxX) / 2, my = (minY + maxY) / 2, mz = (minZ + maxZ) / 2;
    out.center[0] = cx + mx * c + mz * s;
    out.center[1] = cy + my;
    out.center[2] = cz - mx * s + mz * c;
    out.half[0] = (maxX - minX) / 2 + this.pr;
    out.half[1] = (maxY - minY) / 2 + this.pr;
    out.half[2] = (maxZ - minZ) / 2 + this.pr;
    return out;
  }

  /**
   * input: { move: {x, z} (world, length <= 1), jump: bool, shape: 'cube'|'flat'|'tall' }
   */
  update(dt, input = {}) {
    const sub = this.substeps;
    const h = dt / sub;
    this.snap.set(this.pos);
    this.impact = 0;

    // --- shape -----------------------------------------------------------
    this.mode = input.shape && SHAPES[input.shape] ? input.shape : 'cube';
    const target = SHAPES[this.mode];
    const k = 1 - Math.exp(-this.shapeRate * dt);
    const S = this.shape;
    for (let a = 0; a < 3; a++) S[a] += (target[a] - S[a]) * k;

    const mx = input.move?.x || 0;
    const mz = input.move?.z || 0;
    const moveMag = Math.min(1, Math.hypot(mx, mz));
    const speedH = Math.hypot(this.velocity.x, this.velocity.z);

    // A squishy hop while driving on the ground — slimes waddle.
    let hopScale = 1;
    if (this.grounded && moveMag > 0.1) {
      this.hop += dt * (6 + speedH * 1.4);
      hopScale = 1 + 0.09 * Math.sin(this.hop) * moveMag;
    } else {
      this.hop = 0;
    }
    // Renormalise so the product stays exactly 1: the volume never changes.
    const sy = S[1] * hopScale;
    const vol = S[0] * sy * S[2];
    const norm = Math.cbrt(vol);
    const gx = S[0] / norm, gy = sy / norm, gz = S[2] / norm;

    // --- heading ---------------------------------------------------------
    if (moveMag > 0.15) {
      const want = Math.atan2(-mx, -mz);
      let d = want - this.yaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      this.yaw += d * (1 - Math.exp(-this.turnRate * dt));
    }
    else if (input.face !== undefined && this.grounded) {
      let d = input.face - this.yaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      this.yaw += d * (1 - Math.exp(-2.5 * dt));
    }
    const cy = Math.cos(this.yaw), sn = Math.sin(this.yaw);

    // --- jump ------------------------------------------------------------
    this.jumpCooldown = Math.max(0, this.jumpCooldown - dt);
    if (input.jump && this.groundTimer > 0 && this.jumpCooldown <= 0) {
      for (let i = 0; i < this.count; i++) {
        // The top leaves a touch faster than the bottom, so the body
        // stretches on take-off and wobbles back.
        const boost = this.jumpSpeed * (0.86 + 0.28 * this.heightFrac[i]) * h;
        this.prev[i * 3 + 1] = Math.min(this.prev[i * 3 + 1], this.pos[i * 3 + 1]) - boost;
      }
      this.groundTimer = 0;
      this.jumpCooldown = 0.25;
      this.jumped = true;
    } else {
      this.jumped = false;
    }

    // --- broadphase, once per step ---------------------------------------
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < this.pos.length; i += 3) {
      const x = this.pos[i], y = this.pos[i + 1], z = this.pos[i + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    const sweep = 0.6 + Math.hypot(this.velocity.x, this.velocity.y, this.velocity.z) * dt * 1.5;
    const boxes = this.world.query(minX - sweep, minY - sweep, minZ - sweep, maxX + sweep, maxY + sweep, maxZ + sweep, this._candidates);

    const drag = 1 - this.airDrag * h;
    const kSpring = this.stiffness;
    const cDamp = this.wobbleDamping;
    const grip = moveMag > 0.1 ? this.moveFriction : this.friction;
    const pr = this.pr;
    const pr2 = pr * pr;
    let groundContacts = 0;
    let squeeze = 0;
    let gnx = 0, gny = 0, gnz = 0;

    for (let step = 0; step < sub; step++) {
      this._measure(h);
      const cx = this.center.x, cyy = this.center.y, cz = this.center.z;
      const vcx = this.velocity.x, vcy = this.velocity.y, vcz = this.velocity.z;

      // Drive toward a target velocity, capped by how hard a slime can push.
      let ax = 0, az = 0;
      const onGround = this.groundTimer > 0;
      if (moveMag > 0.01 || onGround) {
        const wantX = mx * this.maxSpeed;
        const wantZ = mz * this.maxSpeed;
        let dvx = wantX - vcx, dvz = wantZ - vcz;
        const cap = (moveMag > 0.01 ? this.moveAccel : this.brakeAccel) * (onGround ? 1 : this.airControl);
        const resp = 8;
        ax = dvx * resp; az = dvz * resp;
        const mag = Math.hypot(ax, az);
        if (mag > cap) { ax *= cap / mag; az *= cap / mag; }
        if (moveMag <= 0.01 && !onGround) { ax = 0; az = 0; }
      }

      const p = this.pos, q = this.prev, r = this.rest;
      const h2 = h * h;
      for (let i = 0; i < this.count; i++) {
        const i3 = i * 3;
        const rx = r[i3] * gx, ry = r[i3 + 1] * gy, rz = r[i3 + 2] * gz;
        const goalX = cx + rx * cy + rz * sn;
        const goalY = cyy + ry;
        const goalZ = cz - rx * sn + rz * cy;
        const x = p[i3], y = p[i3 + 1], z = p[i3 + 2];
        const vx = (x - q[i3]) / h, vy = (y - q[i3 + 1]) / h, vz = (z - q[i3 + 2]) / h;
        const fx = kSpring * (goalX - x) - cDamp * (vx - vcx) + ax;
        const fy = kSpring * (goalY - y) - cDamp * (vy - vcy) + this.gravity;
        const fz = kSpring * (goalZ - z) - cDamp * (vz - vcz) + az;
        q[i3] = x; q[i3 + 1] = y; q[i3 + 2] = z;
        p[i3] = x + vx * h * drag + fx * h2;
        p[i3 + 1] = y + vy * h * drag + fy * h2;
        p[i3 + 2] = z + vz * h * drag + fz * h2;
      }

      // Soft lattice edges, at the current shape's rest lengths.
      const ea = this.edgeA, eb = this.edgeB, ed = this.edgeDelta;
      const ks = this.edgeStiffness * 0.5;
      for (let e = 0; e < ea.length; e++) {
        const a3 = ea[e] * 3, b3 = eb[e] * 3, e3 = e * 3;
        const rl = Math.hypot(ed[e3] * gx, ed[e3 + 1] * gy, ed[e3 + 2] * gz);
        const dx = p[b3] - p[a3], dy = p[b3 + 1] - p[a3 + 1], dz = p[b3 + 2] - p[a3 + 2];
        const len = Math.hypot(dx, dy, dz) || 1e-6;
        const f = ((len - rl) / len) * ks;
        p[a3] += dx * f; p[a3 + 1] += dy * f; p[a3 + 2] += dz * f;
        p[b3] -= dx * f; p[b3 + 1] -= dy * f; p[b3 + 2] -= dz * f;
      }

      // Contacts.
      const last = step === sub - 1;
      if (last) this.contactCount = 0;
      groundContacts = 0;
      for (let i = 0; i < this.count; i++) {
        const i3 = i * 3;
        let x = p[i3], y = p[i3 + 1], z = p[i3 + 2];
        for (let bi = 0; bi < boxes.length; bi++) {
          const b = boxes[bi];
          const bmin = b.min, bmax = b.max;
          if (x < bmin[0] - pr || x > bmax[0] + pr || y < bmin[1] - pr || y > bmax[1] + pr || z < bmin[2] - pr || z > bmax[2] + pr) continue;
          const qx = x < bmin[0] ? bmin[0] : x > bmax[0] ? bmax[0] : x;
          const qy = y < bmin[1] ? bmin[1] : y > bmax[1] ? bmax[1] : y;
          const qz = z < bmin[2] ? bmin[2] : z > bmax[2] ? bmax[2] : z;
          let dx = x - qx, dy = y - qy, dz = z - qz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > pr2) continue;
          let nx, ny, nz, pen;
          if (d2 > 1e-12) {
            const d = Math.sqrt(d2);
            nx = dx / d; ny = dy / d; nz = dz / d;
            pen = pr - d;
          } else {
            // Centre inside the box: leave by the nearest face.
            const faces = [x - bmin[0], bmax[0] - x, y - bmin[1], bmax[1] - y, z - bmin[2], bmax[2] - z];
            let best = 0;
            for (let f = 1; f < 6; f++) if (faces[f] < faces[best]) best = f;
            nx = best === 0 ? -1 : best === 1 ? 1 : 0;
            ny = best === 2 ? -1 : best === 3 ? 1 : 0;
            nz = best === 4 ? -1 : best === 5 ? 1 : 0;
            pen = faces[best] + pr;
          }
          x += nx * pen; y += ny * pen; z += nz * pen;
          squeeze += pen;

          // Velocity response relative to the box (moving boxes carry us).
          const bvx = b.vel[0] * h, bvy = b.vel[1] * h, bvz = b.vel[2] * h;
          let rvx = x - q[i3] - bvx, rvy = y - q[i3 + 1] - bvy, rvz = z - q[i3 + 2] - bvz;
          const vn = rvx * nx + rvy * ny + rvz * nz;
          if (vn < 0) {
            if (ny > 0.55 && -vn / h > this.impact) this.impact = -vn / h;
            q[i3] += nx * vn; q[i3 + 1] += ny * vn; q[i3 + 2] += nz * vn;
            rvx -= nx * vn; rvy -= ny * vn; rvz -= nz * vn;
          }
          const vn2 = rvx * nx + rvy * ny + rvz * nz;
          const tx = rvx - nx * vn2, ty = rvy - ny * vn2, tz = rvz - nz * vn2;
          const g = ny > 0.55 ? grip : grip * 0.5;
          q[i3] += tx * g; q[i3 + 1] += ty * g; q[i3 + 2] += tz * g;

          if (ny > 0.55) {
            groundContacts++;
            gnx += nx; gny += ny; gnz += nz;
            if (last && this.contactCount < this.count) {
              const c4 = this.contactCount * 4;
              this.contacts[c4] = x;
              this.contacts[c4 + 1] = y - pr;
              this.contacts[c4 + 2] = z;
              this.contacts[c4 + 3] = ny;
              this.contactCount++;
            }
          }
        }
        p[i3] = x; p[i3 + 1] = y; p[i3 + 2] = z;
      }

      if (groundContacts > 0) this.groundTimer = 0.12;
    }

    this.groundTimer = Math.max(0, this.groundTimer - dt);
    this.grounded = groundContacts > 0;
    if (gny > 0) {
      const l = Math.hypot(gnx, gny, gnz);
      this.groundNormal.x = gnx / l; this.groundNormal.y = gny / l; this.groundNormal.z = gnz / l;
    }
    this.squeeze = squeeze / (sub * 4);
    this._measure(h);

    // A slime that has gone NaN is not coming back by itself.
    if (!Number.isFinite(this.center.x + this.center.y + this.center.z)) {
      this.reset([0, 5, 0], this.yaw);
    }
  }

  /** Physical size of the current shape, for the HUD and the tests. */
  extents() {
    return this.shape.map((s) => s * this.size + this.pr * 2);
  }
}
