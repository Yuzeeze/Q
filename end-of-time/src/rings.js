import * as THREE from 'three';
import { state } from './state.js';
import { makeBandTextures, makeGlyphAtlas } from './textures.js';

const EARTHLY = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];
const SOLAR_TERMS = [
  '立春', '雨水', '惊蛰', '春分', '清明', '谷雨',
  '立夏', '小满', '芒种', '夏至', '小暑', '大暑',
  '立秋', '处暑', '白露', '秋分', '寒露', '霜降',
  '立冬', '小雪', '大雪', '冬至', '小寒', '大寒',
];

// radius, width, thickness in world units; tilt in radians; spin/precess in rad per scene-second
const DEFS = [
  { name: 'dial', radius: 10.2, width: 1.15, thickness: 0.11, segments: 60, major: 5,
    labels: EARTHLY, cols: 4, rows: 3, vertical: false, glyph: 0.82, variant: 'meander', units: 11,
    tilt: [0.2, 0, 0], spin: 0.03, precess: 0.012, breakAt: 0.16 },
  { name: 'terms', radius: 12.0, width: 0.78, thickness: 0.09, segments: 72, major: 3,
    labels: SOLAR_TERMS, cols: 6, rows: 4, vertical: true, glyph: 0.62, variant: 'meander', units: 7,
    tilt: [0.95, 0, -0.4], spin: -0.02, precess: -0.02, breakAt: 0.1 },
  { name: 'vernier', radius: 13.6, width: 0.42, thickness: 0.065, segments: 120, major: 10,
    labels: null, variant: 'scale', tilt: [-1.1, 0, 0.55], spin: 0.014, precess: 0.03, breakAt: 0.2 },
];

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One arc of a ring band: an octagonal cross-section (chamfered rectangle) swept through phiLength.
function makeArcBand(r0, r1, t, c, phiLength, sub) {
  const h = t / 2;
  const prof = [
    [r0, -h + c], [r0 + c, -h], [r1 - c, -h], [r1, -h + c],
    [r1, h - c], [r1 - c, h], [r0 + c, h], [r0, h - c],
  ];
  const vOf = [0, 0, 1, 1, 1, 1, 0, 0];
  const pos = [];
  const nor = [];
  const uv = [];
  const idx = [];
  const n = prof.length;
  for (let e = 0; e < n; e++) {
    const a = prof[e];
    const b = prof[(e + 1) % n];
    let dr = b[0] - a[0];
    let dy = b[1] - a[1];
    const len = Math.hypot(dr, dy) || 1;
    dr /= len;
    dy /= len;
    const nr = dy;
    const ny = -dr;
    const base = pos.length / 3;
    for (let j = 0; j <= sub; j++) {
      const u = j / sub;
      const phi = (u - 0.5) * phiLength;
      const cs = Math.cos(phi);
      const sn = Math.sin(phi);
      pos.push(a[0] * cs, a[1], a[0] * sn, b[0] * cs, b[1], b[0] * sn);
      nor.push(nr * cs, ny, nr * sn, nr * cs, ny, nr * sn);
      uv.push(u, vOf[e], u, vOf[(e + 1) % n]);
    }
    for (let j = 0; j < sub; j++) {
      const A = base + j * 2;
      idx.push(A, A + 1, A + 2, A + 1, A + 3, A + 2);
    }
  }
  for (const sign of [-1, 1]) {
    const phi = (sign * phiLength) / 2;
    const cs = Math.cos(phi);
    const sn = Math.sin(phi);
    const base = pos.length / 3;
    for (let i = 0; i < n; i++) {
      pos.push(prof[i][0] * cs, prof[i][1], prof[i][0] * sn);
      nor.push(-sign * sn, 0, sign * cs);
      uv.push(0.5, 0.02);
    }
    for (let i = 1; i < n - 1; i++) {
      if (sign > 0) idx.push(base, base + i, base + i + 1);
      else idx.push(base, base + i + 1, base + i);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

function makeHand(r0, r1, w) {
  const g = new THREE.BufferGeometry();
  const mid = r0 + (r1 - r0) * 0.2;
  g.setAttribute('position', new THREE.Float32BufferAttribute([r0, 0, 0, mid, 0, w, r1, 0, 0, mid, 0, -w], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  return g;
}

function patchGlyphUv(material) {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aUvRect;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\n#ifdef USE_MAP\nvMapUv = uv * aUvRect.zw + aUvRect.xy;\n#endif');
  };
  material.customProgramCacheKey = () => 'glyph-uv';
}

const _m = new THREE.Matrix4();
const _f = new THREE.Matrix4();
const _t = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _o = new THREE.Vector3();
const _p = new THREE.Vector3();
const _camDir = new THREE.Vector3();

function buildRing(def, ctx, index) {
  const N = def.segments;
  const arc = (Math.PI * 2) / N;
  const r0 = def.radius - def.width / 2;
  const r1 = def.radius + def.width / 2;
  const t = def.thickness;
  const rnd = rng(977 + index * 131);
  const geo = makeArcBand(r0, r1, t, t * 0.2, arc * 0.986, N > 100 ? 2 : 3);
  const tex = makeBandTextures({ units: def.units ?? 11, variant: def.variant });
  const tickGeo = new THREE.BoxGeometry(1, 1, 1);

  const sides = [ctx.backPlane, ctx.frontPlane].map((plane) => {
    const pre = new THREE.Group();
    const tilt = new THREE.Group();
    const spin = new THREE.Group();
    tilt.rotation.set(def.tilt[0], 0, def.tilt[2]);
    pre.add(tilt);
    tilt.add(spin);

    const bandMat = new THREE.MeshStandardMaterial({
      map: tex.map,
      roughnessMap: tex.roughnessMap,
      bumpMap: tex.bumpMap,
      bumpScale: 1.0,
      emissiveMap: tex.emissiveMap,
      emissive: 0xffffff,
      emissiveIntensity: 1.5,
      metalness: 1,
      roughness: 1,
      envMap: ctx.envMap,
      envMapIntensity: 1.4,
      clippingPlanes: [plane],
    });
    const band = new THREE.InstancedMesh(geo, bandMat, N);
    const tickMat = new THREE.MeshBasicMaterial({ color: 0xffffff, clippingPlanes: [plane] });
    const ticks = new THREE.InstancedMesh(tickGeo, tickMat, N);
    band.frustumCulled = false;
    ticks.frustumCulled = false;
    spin.add(band, ticks);
    return { pre, spin, band, ticks, bandMat, tickMat, num: null, numMat: null, hands: [] };
  });

  // the two halves share one set of instance transforms
  sides[1].band.instanceMatrix = sides[0].band.instanceMatrix;
  sides[1].ticks.instanceMatrix = sides[0].ticks.instanceMatrix;
  sides[0].band.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

  // --- per-segment data: where it sits, when it breaks, where it drifts
  const cracks = [rnd() * Math.PI * 2, rnd() * Math.PI * 2, rnd() * Math.PI * 2];
  const segs = [];
  const tickLocal = [];
  const numLocal = [];
  const labels = def.labels || [];
  for (let i = 0; i < N; i++) {
    const phi = i * arc;
    const cs = Math.cos(phi);
    const sn = Math.sin(phi);
    let dist = Math.PI;
    for (const c of cracks) {
      const d = Math.abs(Math.atan2(Math.sin(phi - c), Math.cos(phi - c)));
      dist = Math.min(dist, d);
    }
    const axis = new THREE.Vector3(rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 2 - 1).normalize();
    const dir = new THREE.Vector3(cs * (0.7 + rnd() * 1.2), (rnd() - 0.5) * 1.3, sn * (0.7 + rnd() * 1.2))
      .add(new THREE.Vector3(rnd() - 0.5, rnd() - 0.5, rnd() - 0.5).multiplyScalar(1.4))
      .normalize();
    const isMajor = i % def.major === 0;
    segs.push({
      center: new THREE.Vector3(cs * def.radius, 0, sn * def.radius),
      delay: def.breakAt + 0.55 * (dist / Math.PI) + rnd() * 0.08,
      axis,
      dir,
      angle: (rnd() < 0.5 ? -1 : 1) * (0.7 + rnd() * 2.6),
      dist: 3 + rnd() * 9,
      spin: (rnd() - 0.5) * 0.9,
      speed: 0.25 + rnd() * 0.9,
      phase: 0,
      drift: 0,
      bandLocal: new THREE.Matrix4().makeRotationY(-phi),
      fr: new THREE.Matrix4(),
    });
    const len = isMajor ? def.width * 0.78 : def.width * 0.3;
    const rad = isMajor ? def.radius : r1 - def.width * 0.2;
    const local = new THREE.Matrix4()
      .makeRotationY(-phi)
      .multiply(_t.makeTranslation(rad, 0, 0))
      .multiply(new THREE.Matrix4().makeScale(len, t + 0.05, isMajor ? 0.06 : 0.035));
    tickLocal.push(local);

    if (isMajor && labels.length) {
      const k = i / def.major;
      const base = new THREE.Matrix4()
        .makeRotationY(-phi)
        .multiply(_t.makeTranslation(def.radius, t / 2 + 0.006, 0));
      const face = new THREE.Matrix4().makeRotationY(-Math.PI / 2).multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
      const top = base.clone().multiply(face);
      const bottom = base.clone().multiply(_t.makeTranslation(0, -t - 0.012, 0)).multiply(new THREE.Matrix4().makeRotationX(Math.PI)).multiply(face);
      numLocal.push({ seg: i, top, bottom });
    }
  }
  const minDelay = Math.min(...segs.map((s) => s.delay));

  if (labels.length) {
    const atlas = makeGlyphAtlas(labels, { cols: def.cols, rows: def.rows, vertical: def.vertical });
    const planeGeo = new THREE.PlaneGeometry(def.glyph, def.glyph);
    const rects = new Float32Array(labels.length * 2 * 4);
    labels.forEach((_, k) => {
      rects.set(atlas.rects[k], k * 8);
      rects.set(atlas.rects[k], k * 8 + 4);
    });
    planeGeo.setAttribute('aUvRect', new THREE.InstancedBufferAttribute(rects, 4));
    sides.forEach((s) => {
      const mat = new THREE.MeshBasicMaterial({
        map: atlas.tex,
        color: 0xffffff,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        clippingPlanes: s.bandMat.clippingPlanes,
      });
      patchGlyphUv(mat);
      const mesh = new THREE.InstancedMesh(planeGeo, mat, labels.length * 2);
      mesh.frustumCulled = false;
      mesh.renderOrder = 6;
      s.spin.add(mesh);
      s.num = mesh;
      s.numMat = mat;
    });
    sides[1].num.instanceMatrix = sides[0].num.instanceMatrix;
    sides[0].num.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  }

  // --- hands of the dial
  if (def.name === 'dial') {
    const specs = [
      { r0: 3.7, r1: 8.7, w: 0.22, color: new THREE.Color(1.35, 0.92, 0.45), period: 240 },
      { r0: 3.5, r1: 9.6, w: 0.12, color: new THREE.Color(1.05, 0.98, 0.86), period: 24 },
    ];
    specs.forEach((spec) => {
      const handGeo = makeHand(spec.r0, spec.r1, spec.w);
      sides.forEach((s) => {
        const mat = new THREE.MeshBasicMaterial({
          color: 0xffffff,
          transparent: true,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          side: THREE.DoubleSide,
          clippingPlanes: s.bandMat.clippingPlanes,
        });
        const mesh = new THREE.Mesh(handGeo, mat);
        mesh.frustumCulled = false;
        mesh.renderOrder = 7;
        s.spin.add(mesh);
        s.hands.push({ mesh, mat, spec });
      });
    });
  }

  const glow = new THREE.Color(0.78, 0.52, 0.25);
  const glyph = new THREE.Color(1.15, 0.82, 0.44);

  function updateMatrices(e, dtScene) {
    const bandMesh = sides[0].band;
    const tickMesh = sides[0].ticks;
    for (let i = 0; i < N; i++) {
      const s = segs[i];
      const f = smooth(s.delay, s.delay + 0.34, e);
      const scale = 1 - smooth(0.5, 1.0, f);
      if (f > 0) {
        s.phase += s.spin * dtScene * f;
        s.drift += s.speed * dtScene * f;
      }
      if (scale <= 0.0001) {
        s.fr.makeScale(0, 0, 0);
      } else {
        _o.copy(s.dir).multiplyScalar(Math.pow(f, 1.6) * s.dist + s.drift * 0.35);
        _q.setFromAxisAngle(s.axis, s.angle * f + s.phase);
        _p.copy(s.center).add(_o);
        s.fr.compose(_p, _q, _s.setScalar(scale));
        s.fr.multiply(_t.makeTranslation(-s.center.x, -s.center.y, -s.center.z));
      }
      bandMesh.setMatrixAt(i, _m.multiplyMatrices(s.fr, s.bandLocal));
      tickMesh.setMatrixAt(i, _m.multiplyMatrices(s.fr, tickLocal[i]));
    }
    bandMesh.instanceMatrix.needsUpdate = true;
    tickMesh.instanceMatrix.needsUpdate = true;
    if (sides[0].num) {
      const numMesh = sides[0].num;
      numLocal.forEach((n, k) => {
        const fr = segs[n.seg].fr;
        numMesh.setMatrixAt(k * 2, _m.multiplyMatrices(fr, n.top));
        numMesh.setMatrixAt(k * 2 + 1, _m.multiplyMatrices(fr, n.bottom));
      });
      numMesh.instanceMatrix.needsUpdate = true;
    }
  }

  return {
    def,
    sides,
    segs,
    minDelay,
    spinAngle: index * 1.7,
    precessAngle: index * 2.3,
    dirty: true,
    updateMatrices,
    setGlow(g) {
      for (const s of sides) {
        s.bandMat.emissiveIntensity = 1.1 * g;
        s.bandMat.envMapIntensity = 0.3 + 0.75 * g;
        s.tickMat.color.copy(glow).multiplyScalar(0.25 + 0.75 * g);
        if (s.numMat) s.numMat.color.copy(glyph).multiplyScalar(0.15 + 0.85 * g);
        for (const h of s.hands) h.mat.color.copy(h.spec.color).multiplyScalar(g);
      }
    },
    update(dtScene, camera, e, glowLevel) {
      const slow = Math.pow(1 - e, 2);
      this.spinAngle += def.spin * dtScene * slow;
      this.precessAngle += def.precess * dtScene * slow;
      for (const s of sides) {
        s.spin.rotation.y = this.spinAngle;
        s.pre.rotation.y = this.precessAngle;
      }
      const broken = e > minDelay;
      if (broken || this.dirty) {
        updateMatrices(e, dtScene);
        this.dirty = broken;
      }
      this.setGlow(glowLevel);
      if (sides[0].hands.length) {
        const k = smooth(0.6, 0.93, e);
        const fade = 1 - smooth(0.9, 0.985, e);
        sides.forEach((s) =>
          s.hands.forEach((h, i) => {
            const free = state.time * ((Math.PI * 2) / h.spec.period) + i * 1.9;
            const wrapped = Math.atan2(Math.sin(free), Math.cos(free));
            h.mesh.rotation.y = -wrapped * (1 - k);
            h.mesh.scale.setScalar(Math.max(fade, 0.0001));
          })
        );
      }
    },
  };
}

export function createRings(envMap) {
  const back = new THREE.Group();
  const front = new THREE.Group();
  back.name = 'rings-back';
  front.name = 'rings-front';
  const backPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
  const frontPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const ctx = { envMap, backPlane, frontPlane };
  const rings = DEFS.map((def, i) => buildRing(def, ctx, i));
  for (const r of rings) {
    back.add(r.sides[0].pre);
    front.add(r.sides[1].pre);
  }

  return {
    back,
    front,
    update(dtScene, camera) {
      _camDir.copy(camera.position).normalize();
      backPlane.normal.copy(_camDir).negate();
      frontPlane.normal.copy(_camDir);
      const e = state.entropy;
      const p = state.pulse;
      const flash = p < 1 ? Math.pow(1 - p, 2) * 1.6 : 0;
      const glow = Math.pow(1 - e, 1.4) * 0.92 + 0.08 + flash;
      for (const r of rings) r.update(dtScene, camera, e, glow);
    },
  };
}
