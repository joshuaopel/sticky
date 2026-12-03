/**
 * Collision world: axis-aligned boxes, some of which move. No three.js, so
 * the physics runs headless in the tests.
 *
 * Every box is { min, max, vel } with vel in m/s. Static boxes have zero vel;
 * movers recompute min/max/vel each fixed step from a closed-form path, so the
 * world is a pure function of time and two runs of a level stay in lockstep.
 */
export class PhysicsWorld {
  constructor(level) {
    this.time = 0;
    this.boxes = [];
    for (const b of level.boxes) {
      if (b.collide === false) continue;
      this.boxes.push({ min: b.min.slice(), max: b.max.slice(), vel: [0, 0, 0], moving: false });
    }
    this.movers = (level.movers || []).map((spec) => {
      const box = { min: [0, 0, 0], max: [0, 0, 0], vel: [0, 0, 0], moving: true, spec, offset: 0 };
      this.boxes.push(box);
      return box;
    });
    this._placeMovers(0, 0);
  }

  /** Where along its path (0..travel) a mover is at time t. */
  static moverOffset(spec, t) {
    const p = ((t / spec.period + spec.phase) % 1 + 1) % 1;
    if (spec.kind === 'piston') {
      // Slam down fast, sit, rise slowly, hover — a crusher, not a sine.
      let u;
      if (p < 0.12) { const k = p / 0.12; u = 1 - k * k; }
      else if (p < 0.36) u = 0;
      else if (p < 0.8) { const k = (p - 0.36) / 0.44; u = k * k * (3 - 2 * k); }
      else u = 1;
      return u * spec.travel;
    }
    return (0.5 - 0.5 * Math.cos(p * Math.PI * 2)) * spec.travel;
  }

  _placeMovers(t, dt) {
    for (const box of this.movers) {
      const spec = box.spec;
      const offset = PhysicsWorld.moverOffset(spec, t);
      const cx = spec.center[0] + spec.axis[0] * offset;
      const cy = spec.center[1] + spec.axis[1] * offset;
      const cz = spec.center[2] + spec.axis[2] * offset;
      const hx = spec.size[0] / 2, hy = spec.size[1] / 2, hz = spec.size[2] / 2;
      if (dt > 0) {
        box.vel[0] = (cx - (box.min[0] + hx)) / dt;
        box.vel[1] = (cy - (box.min[1] + hy)) / dt;
        box.vel[2] = (cz - (box.min[2] + hz)) / dt;
      }
      box.min[0] = cx - hx; box.min[1] = cy - hy; box.min[2] = cz - hz;
      box.max[0] = cx + hx; box.max[1] = cy + hy; box.max[2] = cz + hz;
      box.offset = offset;
    }
  }

  update(dt) {
    this.time += dt;
    this._placeMovers(this.time, dt);
  }

  /** Boxes overlapping an AABB, appended to `out`. */
  query(minX, minY, minZ, maxX, maxY, maxZ, out) {
    out.length = 0;
    for (const b of this.boxes) {
      if (b.max[0] < minX || b.min[0] > maxX) continue;
      if (b.max[1] < minY || b.min[1] > maxY) continue;
      if (b.max[2] < minZ || b.min[2] > maxZ) continue;
      out.push(b);
    }
    return out;
  }

  /** Slab raycast against every box. Returns the nearest hit or null. */
  raycast(origin, dir, maxDist = 100) {
    let best = maxDist;
    let hit = null;
    let nAxis = 0;
    let nSign = 0;
    const o = [origin.x, origin.y, origin.z];
    const d = [dir.x, dir.y, dir.z];
    for (const b of this.boxes) {
      let t0 = 0;
      let t1 = best;
      let axis = -1;
      let sign = 0;
      let ok = true;
      for (let a = 0; a < 3; a++) {
        if (Math.abs(d[a]) < 1e-9) {
          if (o[a] < b.min[a] || o[a] > b.max[a]) { ok = false; break; }
          continue;
        }
        const inv = 1 / d[a];
        let tn = (b.min[a] - o[a]) * inv;
        let tf = (b.max[a] - o[a]) * inv;
        let s = -1;
        if (tn > tf) { const tmp = tn; tn = tf; tf = tmp; s = 1; }
        if (tn > t0) { t0 = tn; axis = a; sign = s; }
        if (tf < t1) t1 = tf;
        if (t0 > t1) { ok = false; break; }
      }
      if (!ok || axis < 0) continue; // origin inside a box: ignore it
      if (t0 < best) {
        best = t0;
        hit = b;
        nAxis = axis;
        nSign = sign;
      }
    }
    if (!hit) return null;
    const normal = [0, 0, 0];
    normal[nAxis] = nSign;
    return {
      distance: best,
      point: { x: o[0] + d[0] * best, y: o[1] + d[1] * best, z: o[2] + d[2] * best },
      normal: { x: normal[0], y: normal[1], z: normal[2] },
      box: hit,
    };
  }

  /** Is the point inside any box? Used for droplets. */
  inside(x, y, z, pad = 0) {
    for (const b of this.boxes) {
      if (x > b.min[0] - pad && x < b.max[0] + pad &&
          y > b.min[1] - pad && y < b.max[1] + pad &&
          z > b.min[2] - pad && z < b.max[2] + pad) return b;
    }
    return null;
  }
}
