import * as THREE from 'three';

const _forward = new THREE.Vector3();
const _right = new THREE.Vector3();
const _desired = new THREE.Vector3();
const _toCam = new THREE.Vector3();

/**
 * Input and a third-person orbit camera. Mouse look is pointer-locked; the
 * arm pulls in when level geometry is between the camera and the slime, and
 * leans in a little when you are squashed flat so low tunnels stay readable.
 */
export class Controls {
  constructor(camera, dom, world) {
    this.camera = camera;
    this.dom = dom;
    this.world = world;
    this.yaw = 0;
    this.pitch = 0.32;
    this.distance = 7;
    this.currentDistance = 7;
    this.sensitivity = 0.0022;
    this.keys = new Set();
    this.mouse = { left: false, right: false };
    this.locked = false;
    this.isTouch = false;
    this.touch = { x: 0, y: 0, flat: false, tall: false };
    this.touchSensitivity = 0.004;
    this.jumpPressed = false;
    this.respawnPressed = false;
    this.skipPressed = false;
    this.target = new THREE.Vector3();
    this.move = new THREE.Vector3();
    this._bind();
  }

  _bind() {
    document.addEventListener('mousemove', (e) => {
      if (!this.locked || this.isTouch) return;
      this.yaw -= e.movementX * this.sensitivity;
      this.pitch = THREE.MathUtils.clamp(this.pitch - e.movementY * this.sensitivity, -0.5, 1.25);
    });
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === this.dom;
      document.body.classList.toggle('playing', this.locked);
      if (!this.locked) { this.keys.clear(); this.mouse.left = this.mouse.right = false; }
    });
    this.dom.addEventListener('mousedown', (e) => {
      if (!this.locked) return;
      if (e.button === 0) this.mouse.left = true;
      if (e.button === 2) this.mouse.right = true;
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.mouse.left = false;
      if (e.button === 2) this.mouse.right = false;
    });
    this.dom.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('keydown', (e) => {
      if (e.repeat) return;
      this.keys.add(e.code);
      if (e.code === 'Space') { this.jumpPressed = true; e.preventDefault(); }
      if (e.code === 'KeyR') this.respawnPressed = true;
      if (e.code === 'KeyN') this.skipPressed = true;
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
  }

  start() {
    if (!this.isTouch) {
      this.dom.requestPointerLock?.();
      return;
    }
    this.locked = true;
    document.body.classList.add('playing');
    document.documentElement.requestFullscreen?.().then(
      () => screen.orientation?.lock?.('landscape').catch(() => {}),
      () => {}
    );
  }

  get shape() {
    const k = this.keys;
    const flat = this.touch.flat || this.mouse.right || k.has('KeyQ') || k.has('KeyC') || k.has('ControlLeft');
    const tall = this.touch.tall || this.mouse.left || k.has('KeyE') || k.has('ShiftLeft') || k.has('ShiftRight');
    if (flat && !tall) return 'flat';
    if (tall && !flat) return 'tall';
    return 'cube';
  }

  moveDirection(out = this.move) {
    _forward.set(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
    _right.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    out.set(0, 0, 0);
    if (!this.locked) return out;
    const k = this.keys;
    if (k.has('KeyW') || k.has('ArrowUp')) out.add(_forward);
    if (k.has('KeyS') || k.has('ArrowDown')) out.sub(_forward);
    if (k.has('KeyD') || k.has('ArrowRight')) out.add(_right);
    if (k.has('KeyA') || k.has('ArrowLeft')) out.sub(_right);
    if (this.touch.x || this.touch.y) {
      out.addScaledVector(_forward, -this.touch.y);
      out.addScaledVector(_right, this.touch.x);
    }
    const l = out.length();
    if (l > 1) out.divideScalar(l);
    return out;
  }

  consume() {
    const s = { jump: this.jumpPressed, respawn: this.respawnPressed, skip: this.skipPressed };
    this.jumpPressed = this.respawnPressed = this.skipPressed = false;
    return s;
  }

  /** Swing the camera behind a heading (used on spawn). */
  face(heading) {
    this.yaw = heading;
  }

  update(dt, focus, height, speed) {
    // Look at a point that rides with the slime's height, so a tall slime
    // does not slide off the top of the frame.
    _desired.set(focus.x, focus.y + 0.35 + Math.max(0, height - 1.3) * 0.25, focus.z);
    this.target.lerp(_desired, 1 - Math.pow(0.0005, dt));

    const cp = Math.cos(this.pitch);
    _toCam.set(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp).normalize();

    let distance = this.distance;
    const hit = this.world?.raycast(this.target, _toCam, distance + 0.5);
    if (hit) distance = Math.max(0.8, Math.min(distance, hit.distance - 0.3));
    this.currentDistance = THREE.MathUtils.lerp(this.currentDistance, distance,
      1 - Math.pow(distance < this.currentDistance ? 1e-7 : 0.03, dt));

    _desired.copy(this.target).addScaledVector(_toCam, this.currentDistance);
    this.camera.position.lerp(_desired, 1 - Math.pow(1e-5, dt));
    this.camera.lookAt(this.target);

    const fov = THREE.MathUtils.clamp(58 + speed * 0.9, 58, 70);
    this.camera.fov += (fov - this.camera.fov) * (1 - Math.pow(0.05, dt));
    this.camera.updateProjectionMatrix();
  }
}

/**
 * Touch: floating stick on the left half, drag-to-look on the right, and
 * hold buttons for the shapes.
 */
export function setupTouch(controls, canvas, ui) {
  const radius = 60;
  const deadzone = 0.15;
  let stickId = null, lookId = null, ox = 0, oy = 0, lx = 0, ly = 0;

  const setStick = (x, y) => {
    const m = Math.hypot(x, y);
    if (m < deadzone) { controls.touch.x = 0; controls.touch.y = 0; }
    else {
      const k = Math.pow((m - deadzone) / (1 - deadzone), 1.3) / m;
      controls.touch.x = x * k; controls.touch.y = y * k;
    }
    ui.knob.style.transform = `translate(${x * radius}px, ${y * radius}px)`;
  };
  const capture = (el, id) => { try { el.setPointerCapture(id); } catch { /* ignore */ } };

  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    capture(canvas, e.pointerId);
    if (e.clientX < innerWidth * 0.45 && stickId === null) {
      stickId = e.pointerId; ox = e.clientX; oy = e.clientY;
      ui.stick.style.left = `${ox}px`; ui.stick.style.top = `${oy}px`;
      ui.stick.classList.add('visible');
      setStick(0, 0);
    } else if (lookId === null) {
      lookId = e.pointerId; lx = e.clientX; ly = e.clientY;
    }
    e.preventDefault();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerId === stickId) {
      const dx = e.clientX - ox, dy = e.clientY - oy;
      const l = Math.hypot(dx, dy) || 1;
      const c = Math.min(l, radius) / radius;
      setStick((dx / l) * c, (dy / l) * c);
    } else if (e.pointerId === lookId) {
      controls.yaw -= (e.clientX - lx) * controls.touchSensitivity;
      controls.pitch = Math.max(-0.5, Math.min(1.25, controls.pitch - (e.clientY - ly) * controls.touchSensitivity));
      lx = e.clientX; ly = e.clientY;
    }
    e.preventDefault();
  });
  const release = (e) => {
    if (e.pointerId === stickId) { stickId = null; ui.stick.classList.remove('visible'); setStick(0, 0); }
    else if (e.pointerId === lookId) lookId = null;
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  const button = (el, down, up) => {
    if (!el) return;
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); capture(el, e.pointerId); el.classList.add('pressed'); down(); });
    const end = (e) => { e.preventDefault(); el.classList.remove('pressed'); up?.(); };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  };
  button(ui.jump, () => { controls.jumpPressed = true; });
  button(ui.flat, () => { controls.touch.flat = true; }, () => { controls.touch.flat = false; });
  button(ui.tall, () => { controls.touch.tall = true; }, () => { controls.touch.tall = false; });
  button(ui.respawn, () => { controls.respawnPressed = true; });
}
