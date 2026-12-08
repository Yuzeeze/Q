import * as THREE from 'three';
import { NOISE } from './glsl.js';
import { state } from './state.js';

export const GALACTIC = new THREE.Vector3(0.32, 0.86, -0.38).normalize();

const SKY_BAKE_FRAG = /* glsl */ `
precision highp float;
varying vec3 vDir;
uniform vec3 uPlane;
${NOISE}
void main(){
  vec3 d = normalize(vDir);
  vec3 p = d * 1.1;
  vec3 w = vec3(fbm3(p + vec3(0.0, 1.7, 3.1)), fbm3(p + vec3(5.2, 1.3, 2.8)), fbm3(p + vec3(2.1, 7.4, 0.9)));
  float n1 = fbm(p * 1.1 + w * 1.6);
  float n2 = fbm(p * 1.9 - w * 1.2 + 4.0);
  float plane = dot(d, uPlane);
  float band = exp(-plane * plane * 7.0);
  float wide = exp(-plane * plane * 1.8);
  float cloud = smoothstep(-0.1, 0.75, n1);
  float cloud2 = smoothstep(0.0, 0.8, n2);

  vec3 col = vec3(0.010, 0.022, 0.055) * cloud * (0.3 + 0.7 * wide);
  col += vec3(0.20, 0.035, 0.13) * pow(cloud2, 2.0) * (0.2 + 0.8 * wide) * 0.7;
  col += vec3(0.03, 0.12, 0.16) * pow(cloud * cloud2, 1.5) * wide * 0.8;
  col += vec3(0.75, 0.36, 0.13) * pow(cloud * 0.5 + cloud2 * 0.6, 3.0) * band * 0.6;
  float lane = smoothstep(0.0, 0.55, fbm3(p * 2.6 + w * 1.7 + 9.0));
  col *= 1.0 - 0.6 * lane * band;
  col += vec3(0.0025, 0.0035, 0.007);
  gl_FragColor = vec4(col, 1.0);
}`;

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main(){
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const SKY_FRAG = /* glsl */ `
precision highp float;
varying vec3 vDir;
uniform samplerCube tSky;
uniform float uEntropy;
void main(){
  vec3 col = textureCube(tSky, normalize(vDir)).rgb;
  float alive = 1.0 - smoothstep(0.30, 1.0, uEntropy);
  alive *= alive;
  // the cosmos reddens and cools before it goes dark
  float lum = dot(col, vec3(0.3, 0.55, 0.15));
  col = mix(col, vec3(lum) * vec3(1.05, 0.72, 0.5), smoothstep(0.25, 0.95, uEntropy) * 0.7);
  gl_FragColor = vec4(col * alive, 1.0);
}`;

const STAR_VERT = /* glsl */ `
attribute vec4 aStar; // size, temperature, phase, death threshold
uniform float uTime, uEntropy, uPixelRatio;
varying vec3 vColor;
varying float vAlpha;
varying float vFlare;
void main(){
  float death = aStar.w;
  float alive = 1.0 - smoothstep(death - 0.025, death + 0.025, uEntropy);
  float dying = exp(-pow((uEntropy - death + 0.03) / 0.022, 2.0));
  float tw = 0.72 + 0.28 * sin(uTime * (0.8 + aStar.z * 3.2) + aStar.z * 43.0);
  vec3 cold = vec3(0.62, 0.76, 1.0);
  vec3 warm = vec3(1.0, 0.74, 0.5);
  vec3 c = mix(cold, vec3(1.0), smoothstep(0.0, 0.55, aStar.y));
  c = mix(c, warm, smoothstep(0.55, 1.0, aStar.y));
  c = mix(c, vec3(1.0, 0.42, 0.22), dying * 0.8);
  vFlare = smoothstep(2.6, 4.4, aStar.x) + dying;
  vColor = c * (0.55 + 1.6 * pow(aStar.x / 4.6, 2.0)) * (1.0 + dying * 2.6);
  vAlpha = alive * tw;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aStar.x * uPixelRatio * (1.0 + dying * 0.9);
}`;

const STAR_FRAG = /* glsl */ `
precision highp float;
varying vec3 vColor;
varying float vAlpha;
varying float vFlare;
void main(){
  if (vAlpha <= 0.001) discard;
  vec2 c = gl_PointCoord - 0.5;
  float r = length(c) * 2.0;
  float core = exp(-r * r * 10.0);
  float spike = (exp(-abs(c.x) * 46.0) + exp(-abs(c.y) * 46.0)) * exp(-r * 3.4) * vFlare;
  float a = core + spike * 0.55;
  gl_FragColor = vec4(vColor * a * vAlpha, 1.0);
}`;

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createBackground(renderer, { cubeSize = 1024, starCount = 14000 } = {}) {
  const group = new THREE.Group();
  group.name = 'background';

  // --- bake the nebula into a cubemap once: expensive fbm is paid a single time
  const cubeRT = new THREE.WebGLCubeRenderTarget(cubeSize, {
    type: THREE.HalfFloatType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
  });
  const bakeMat = new THREE.ShaderMaterial({
    vertexShader: SKY_VERT,
    fragmentShader: SKY_BAKE_FRAG,
    uniforms: { uPlane: { value: GALACTIC } },
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
  });
  const bakeScene = new THREE.Scene();
  bakeScene.add(new THREE.Mesh(new THREE.SphereGeometry(50, 48, 32), bakeMat));
  const cubeCam = new THREE.CubeCamera(0.1, 100, cubeRT);
  cubeCam.update(renderer, bakeScene);
  bakeMat.dispose();

  const skyMat = new THREE.ShaderMaterial({
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    uniforms: { tSky: { value: cubeRT.texture }, uEntropy: { value: 0 } },
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(900, 48, 32), skyMat);
  sky.frustumCulled = false;
  sky.renderOrder = -10;
  group.add(sky);

  // --- stars: concentrated toward the galactic band, each with its own death threshold
  const rand = seededRandom(20261204);
  const positions = new Float32Array(starCount * 3);
  const stars = new Float32Array(starCount * 4);
  const v = new THREE.Vector3();
  let i = 0;
  while (i < starCount) {
    v.set(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1);
    if (v.lengthSq() > 1 || v.lengthSq() < 0.01) continue;
    v.normalize();
    const plane = v.dot(GALACTIC);
    if (rand() > 0.22 + 0.78 * Math.exp(-plane * plane * 7.0)) continue;
    v.multiplyScalar(420);
    positions[i * 3] = v.x; positions[i * 3 + 1] = v.y; positions[i * 3 + 2] = v.z;
    const big = Math.pow(rand(), 5.0);
    stars[i * 4] = 1.1 + big * 3.6 + rand() * 0.5;
    stars[i * 4 + 1] = rand();
    stars[i * 4 + 2] = rand();
    stars[i * 4 + 3] = i < 40 ? 1.2 : 0.04 + 0.96 * Math.pow(rand(), 0.62);
    i++;
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  starGeo.setAttribute('aStar', new THREE.BufferAttribute(stars, 4));
  const starMat = new THREE.ShaderMaterial({
    vertexShader: STAR_VERT,
    fragmentShader: STAR_FRAG,
    uniforms: {
      uTime: { value: 0 },
      uEntropy: { value: 0 },
      uPixelRatio: { value: 1 },
    },
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const starPoints = new THREE.Points(starGeo, starMat);
  starPoints.frustumCulled = false;
  starPoints.renderOrder = -5;
  group.add(starPoints);

  return {
    group,
    sky,
    update(camera, pixelRatio) {
      sky.position.copy(camera.position);
      skyMat.uniforms.uEntropy.value = state.entropy;
      starMat.uniforms.uTime.value = state.clock;
      starMat.uniforms.uEntropy.value = state.entropy;
      starMat.uniforms.uPixelRatio.value = pixelRatio;
    },
  };
}
