import * as THREE from 'three';

/**
 * Stylized PBR. Everything here is a stock three.js PBR material with a few
 * shader chunks swapped in, so the lighting model — energy conserving GGX,
 * shadows, environment reflections — is untouched, and the stylization lives
 * in what goes *into* it: painted albedo, grass that drips over cliff edges,
 * wet slime that drops roughness to near zero, light filtered through jello.
 */

// Shared GLSL: value noise and the caustic web.
const NOISE_GLSL = /* glsl */ `
  float hash13(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
  }
  float vnoise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(hash13(i), hash13(i + vec3(1, 0, 0)), f.x), mix(hash13(i + vec3(0, 1, 0)), hash13(i + vec3(1, 1, 0)), f.x), f.y),
      mix(mix(hash13(i + vec3(0, 0, 1)), hash13(i + vec3(1, 0, 1)), f.x), mix(hash13(i + vec3(0, 1, 1)), hash13(i + vec3(1, 1, 1)), f.x), f.y),
      f.z);
  }
  // Caustic web: the zero set of a domain-warped sum of sines. Sampling it on
  // a surface gives thin, bright, slowly crawling lines — the look of light
  // focused through a wobbling body.
  float causticWeb(vec3 p, float t) {
    vec3 q = p;
    q += 0.55 * sin(q.zxy * 1.31 + t * vec3(0.9, 0.7, 1.1));
    q += 0.33 * sin(q.yzx * 2.07 - t * vec3(0.6, 1.0, 0.8));
    float v = sin(q.x) + sin(q.y) + sin(q.z);
    float lines = 1.0 - smoothstep(0.0, 0.6, abs(v));
    return lines * lines * lines;
  }
`;

/**
 * Uniforms shared by every world material and the slime: where the slime
 * is (for the caustic shadow), the trail map, the sun, time.
 */
export function createSharedUniforms() {
  return {
    uTime: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0.5, 0.75, 0.3).normalize() },
    uSunColor: { value: new THREE.Color(1, 0.92, 0.8) },
    uSlimeColor: { value: new THREE.Color(0x7dff6a) },
    uSlimeDeep: { value: new THREE.Color(0x14a35a) },
    uCubeCenter: { value: new THREE.Vector3(0, -999, 0) },
    uCubeRot: { value: new THREE.Matrix3() },   // world -> cube frame
    uCubeHalf: { value: new THREE.Vector3(0.6, 0.6, 0.6) },
    uCausticStrength: { value: 2.6 },
    uAbsorb: { value: new THREE.Vector3(2.4, 0.42, 1.5) },
    uTrail: { value: null },
    uTrailMin: { value: new THREE.Vector2(0, 0) },
    uTrailSize: { value: new THREE.Vector2(1, 1) },
    uTrailTexel: { value: new THREE.Vector2(1 / 512, 1 / 512) },
    uTrailH: { value: new THREE.Vector2(0, 1) },
  };
}

/**
 * The material for all level geometry. Colours come from per-vertex
 * attributes (top, side, emissive, [topY, roughness]) so the whole static
 * level is a single draw call.
 */
export function createWorldMaterial(shared, options = {}) {
  const material = new THREE.MeshStandardMaterial({
    roughness: 1,
    metalness: options.metalness ?? 0,
    envMapIntensity: options.envMapIntensity ?? 0.8,
  });

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, shared);

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec3 aTop;
        attribute vec3 aSide;
        attribute vec3 aEmit;
        attribute vec2 aParams;
        varying vec3 vTop;
        varying vec3 vSide;
        varying vec3 vEmit;
        varying vec2 vParams;
        varying vec3 vWPos;
        varying vec3 vWNrm;`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        vTop = aTop; vSide = aSide; vEmit = aEmit; vParams = aParams;
        vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vWNrm = normalize(mat3(modelMatrix) * objectNormal);`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uSlimeColor;
        uniform vec3 uSlimeDeep;
        uniform vec3 uCubeCenter;
        uniform mat3 uCubeRot;
        uniform vec3 uCubeHalf;
        uniform float uCausticStrength;
        uniform vec3 uAbsorb;
        uniform sampler2D uTrail;
        uniform vec2 uTrailMin;
        uniform vec2 uTrailSize;
        uniform vec2 uTrailTexel;
        uniform vec2 uTrailH;
        varying vec3 vTop;
        varying vec3 vSide;
        varying vec3 vEmit;
        varying vec2 vParams;
        varying vec3 vWPos;
        varying vec3 vWNrm;
        ${NOISE_GLSL}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        vec3 wn = normalize(vWNrm);
        float nA = vnoise(vWPos * 0.55);
        float nB = vnoise(vWPos * 2.4);
        float nC = vnoise(vWPos * 7.0);

        // Grass caps every upward face and drips a ragged fringe down the
        // sides; below it, the side colour gets painterly strata.
        float fringe = 0.16 + 0.32 * vnoise(vec3(vWPos.x * 1.9, 0.0, vWPos.z * 1.9) + wn * 3.0);
        float capTop = smoothstep(0.5, 0.75, wn.y);
        float capSide = (1.0 - smoothstep(0.25, 0.5, abs(wn.y))) * smoothstep(vParams.x - fringe - 0.03, vParams.x - fringe, vWPos.y);
        float grass = max(capTop, capSide);
        vec3 side = vSide * (0.82 + 0.3 * nA) * (0.93 + 0.07 * sin(vWPos.y * 5.0 + nB * 4.0));
        side *= 1.0 - 0.07 * smoothstep(0.5, 0.9, vnoise(vWPos * 3.1));
        vec3 top = vTop * (0.84 + 0.26 * nA + 0.1 * (nC - 0.5));
        // Painterly patches: drift between a lush and a sun-bleached tone.
        float tone = smoothstep(0.35, 0.7, vnoise(vWPos * 0.16 + 4.0));
        top = mix(top, top * vec3(1.12, 1.04, 0.62), tone * 0.5);
        top *= 1.0 - 0.12 * smoothstep(0.6, 0.85, nC);
        // A darker band right under the fringe reads as the grass's shadow.
        side *= 1.0 - 0.22 * (1.0 - capSide) * (1.0 - capTop) * smoothstep(vParams.x - fringe - 0.35, vParams.x - fringe - 0.03, vWPos.y);
        vec3 albedo = mix(side, top, grass);

        // Slime trail: a top-down map of how recently slime was here (r) and
        // at what height (g), so a trail on the floor does not show up on a
        // ledge above it.
        vec2 tuv = (vWPos.xz - uTrailMin) / uTrailSize;
        vec4 trailSample = texture2D(uTrail, tuv);
        float trailH = uTrailH.x + trailSample.g * uTrailH.y;
        float hMatch = 1.0 - smoothstep(0.18, 0.4, abs(vWPos.y - trailH));
        float slimeAmt = trailSample.r * hMatch * smoothstep(0.55, 0.85, wn.y);
        float slime = smoothstep(0.16, 0.36, slimeAmt + (nB - 0.5) * 0.16 + (nC - 0.5) * 0.06);
        float slimeCore = smoothstep(0.45, 0.8, slimeAmt);
        // Wet goo: darker and greener than what it sits on, a deeper core.
        vec3 goo = mix(albedo * uSlimeColor * 0.9, uSlimeDeep * 0.55, 0.35 + 0.4 * slimeCore);
        albedo = mix(albedo, goo, slime * 0.85);
        diffuseColor.rgb = albedo;`)
      .replace('#include <roughnessmap_fragment>', `
        float roughnessFactor = mix(vParams.y * (0.88 + 0.24 * nB), 0.07, slime);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        if (slime > 0.01) {
          // Raised, glossy goo: bend the normal along the trail's gradient.
          float hx = texture2D(uTrail, tuv + vec2(uTrailTexel.x, 0.0)).r - texture2D(uTrail, tuv - vec2(uTrailTexel.x, 0.0)).r;
          float hz = texture2D(uTrail, tuv + vec2(0.0, uTrailTexel.y)).r - texture2D(uTrail, tuv - vec2(0.0, uTrailTexel.y)).r;
          vec3 g = vec3(-hx, 0.0, -hz) * 2.2 * slime;
          g.xz += (vec2(vnoise(vWPos * 5.0 + 1.7), vnoise(vWPos * 5.0 - 4.1)) - 0.5) * 0.25 * slime;
          normal = normalize(normal + (viewMatrix * vec4(g, 0.0)).xyz);
        }`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        totalEmissiveRadiance += vEmit * (0.85 + 0.15 * sin(uTime * 2.2 + vWPos.x * 0.7 + vWPos.z * 0.5));
        totalEmissiveRadiance += uSlimeColor * slime * 0.05;`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        {
          // Light through jello. Trace from this point toward the sun and
          // through the slime's bounding box: the distance travelled inside it
          // filters the direct light (Beer–Lambert, so the shadow is green
          // rather than grey) and a caustic web focuses some of it back into
          // bright lines. Only direct light is touched, so anything already in
          // shadow stays dark.
          vec3 lp = uCubeRot * (vWPos - uCubeCenter);
          vec3 ld = uCubeRot * uSunDir;
          ld = sign(ld) * max(abs(ld), vec3(1e-4));
          vec3 t0 = (-uCubeHalf - lp) / ld;
          vec3 t1 = (uCubeHalf - lp) / ld;
          vec3 tmn = min(t0, t1);
          vec3 tmx = max(t0, t1);
          float tn = max(max(tmn.x, tmn.y), max(tmn.z, 0.0));
          float tf = min(min(tmx.x, tmx.y), tmx.z);
          float path = max(tf - tn, 0.0);
          if (path > 0.0) {
            vec3 mid = lp + ld * (tn + tf) * 0.5;
            vec3 room = uCubeHalf - abs(mid);
            float soft = smoothstep(0.0, 0.22, min(room.x, room.z));
            vec3 absorb = exp(-uAbsorb * path);
            vec3 dd = reflectedLight.directDiffuse;
            float web = causticWeb(vec3(mid.x * 3.4, mid.z * 3.4, uTime * 0.7) + vec3(0.0, 0.0, mid.y), uTime * 0.9);
            float web2 = causticWeb(vec3(mid.z * 5.1 + 3.0, mid.x * 5.1, uTime * 0.5), uTime * 1.3 + 2.0);
            float focus = (web * 0.8 + web2 * 0.45) * (1.0 - exp(-path * 1.6));
            reflectedLight.directDiffuse = mix(dd, dd * absorb + dd * uSlimeColor * focus * uCausticStrength, soft * 0.92);
          }
        }`);
  };
  material.customProgramCacheKey = () => 'cube-world-v1' + (options.metalness ?? 0);
  return material;
}

/**
 * The slime. MeshPhysicalMaterial with transmission does the real work —
 * three renders the scene behind the body and refracts it, attenuation tints
 * thick parts deep green — and the injections add:
 *   - caustics *inside* the body: one web pinned to the jello's rest
 *     coordinates (so it squashes with the body) and two more sampled deeper
 *     in along the view ray, which reads as volume;
 *   - sun shining through it when you look toward the light (fake subsurface);
 *   - a fresnel rim.
 */
export function createSlimeMaterial(shared, options = {}) {
  const material = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(0xb6ff9a),
    roughness: 0.12,
    metalness: 0,
    transmission: options.transmission ?? 1,
    thickness: 1.1,
    ior: 1.33,
    attenuationColor: new THREE.Color(0x2ec86a),
    attenuationDistance: 1.0,
    clearcoat: 1,
    clearcoatRoughness: 0.06,
    specularIntensity: 1,
    sheen: 0.6,
    sheenRoughness: 0.4,
    sheenColor: new THREE.Color(0xd9ffc4),
    iridescence: 0.2,
    iridescenceIOR: 1.22,
    envMapIntensity: 1.1,
  });

  const own = {
    uSquish: { value: 0 },
    uRimBoost: { value: material.transmission > 0 ? 1 : 2 },
  };
  material.userData.uniforms = own;

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, shared, own);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec3 aRest;
        varying vec3 vRest;
        varying vec3 vSlimeW;`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        vRest = aRest;
        vSlimeW = (modelMatrix * vec4(transformed, 1.0)).xyz;`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uSlimeColor;
        uniform vec3 uSlimeDeep;
        uniform vec3 uCubeCenter;
        uniform mat3 uCubeRot;
        uniform float uSquish;
        uniform float uRimBoost;
        varying vec3 vRest;
        varying vec3 vSlimeW;
        ${NOISE_GLSL}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        {
          vec3 Vw = normalize(cameraPosition - vSlimeW);
          vec3 Nw = normalize(inverseTransformDirection(normal, viewMatrix));
          float ndv = saturate(dot(normal, normalize(vViewPosition)));
          float fres = pow(1.0 - ndv, 3.0);

          vec3 local = uCubeRot * (vSlimeW - uCubeCenter);
          vec3 Vl = uCubeRot * Vw;
          float t = uTime;
          // Surface web rides the jello; the deeper two parallax with the view.
          float c0 = causticWeb(vRest * 3.6 + vec3(0.0, t * 0.22, 0.0), t * 0.8);
          float c1 = causticWeb((local - Vl * 0.28) * 2.7 + 11.0, t * 1.05);
          float c2 = causticWeb((local - Vl * 0.6) * 1.9 + 23.0, t * 0.7);
          float sunFacing = saturate(dot(Nw, uSunDir) * 0.5 + 0.5);
          float caustic = (c0 * 0.5 + c1 * 0.55 + c2 * 0.4) * (0.35 + 0.65 * sunFacing) * (0.8 + uSquish * 1.2);
          totalEmissiveRadiance += mix(uSlimeColor, vec3(1.0, 1.0, 0.85), 0.35) * caustic * 0.55;

          // Sun shining through the body toward the camera.
          float back = pow(saturate(dot(-Vw, uSunDir)), 3.0);
          float thin = 0.4 + 0.6 * fres;
          totalEmissiveRadiance += uSunColor * uSlimeColor * back * thin * 0.9;

          // Wet rim and a little inner glow so it never goes dead in shadow.
          totalEmissiveRadiance += mix(uSlimeColor, vec3(1.0), 0.4) * fres * 0.38 * uRimBoost;
          totalEmissiveRadiance += uSlimeDeep * 0.06;
        }`);
  };
  material.customProgramCacheKey = () => 'cube-slime-v1';
  return material;
}

/** Shared GLSL for anything else that wants the caustic web (droplets, portal). */
export { NOISE_GLSL };
