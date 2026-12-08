import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { Pass } from 'three/addons/postprocessing/Pass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { HASH } from './glsl.js';
import { state } from './state.js';

// Renders the world in two layers:
//   back  — sky, stars, and the half of everything that lies behind the hole  → lensed
//   front — the lens quad (which draws the shadow) plus the half in front    → drawn over it
class ScenePass extends Pass {
  constructor(camera, backScene, frontScene) {
    super();
    this.camera = camera;
    this.backScene = backScene;
    this.frontScene = frontScene;
    this.rtBack = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
    this.needsSwap = true;
  }

  setSize(w, h) {
    this.rtBack.setSize(w, h);
  }

  render(renderer, writeBuffer) {
    const old = renderer.autoClear;
    renderer.autoClear = true;
    renderer.setRenderTarget(this.rtBack);
    renderer.render(this.backScene, this.camera);
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    renderer.render(this.frontScene, this.camera);
    renderer.autoClear = old;
  }
}

const FinalShader = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uEntropy: { value: 0 },
    uFlash: { value: 0 },
    uAberration: { value: 1 },
    uExposure: { value: 1 },
    uRes: { value: new THREE.Vector2(1, 1) },
    uHole: { value: new THREE.Vector3(0, 0, 0.1) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D tDiffuse;
    uniform float uTime, uEntropy, uFlash, uAberration, uExposure;
    uniform vec2 uRes;
    uniform vec3 uHole;
    ${HASH}
    vec3 aces(vec3 x){
      return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
    }
    void main(){
      vec2 c = vUv - 0.5;
      float r2 = dot(c, c);
      float ab = uAberration * (0.0004 + r2 * 0.0045);
      vec3 col;
      col.r = texture2D(tDiffuse, vUv + c * ab).r;
      col.g = texture2D(tDiffuse, vUv).g;
      col.b = texture2D(tDiffuse, vUv - c * ab).b;
      col *= uExposure;

      // bloom would otherwise fog the shadow: keep its core deep
      vec2 hd = (vUv * 2.0 - 1.0 - uHole.xy) * vec2(uRes.x / uRes.y, 1.0);
      col *= mix(1.0, 0.42, smoothstep(uHole.z * 1.02, uHole.z * 0.6, length(hd)));

      // split tone: cold shadows, warm highlights
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(col, col * vec3(0.90, 0.98, 1.14), 1.0 - smoothstep(0.0, 0.3, l));
      col = mix(col, col * vec3(1.07, 1.0, 0.9), smoothstep(0.45, 2.0, l));

      float v = smoothstep(0.95, 0.2, length(c * vec2(1.05, 1.0)));
      col *= mix(0.34, 1.0, v) * mix(1.0, 0.86, uEntropy);
      col += uFlash * vec3(0.5, 0.68, 1.0) * 0.15 * v;

      col = aces(col);
      float g = hash21(vUv * uRes + fract(uTime * 7.31) * 311.7) - 0.5;
      col += g * 0.014 * (1.0 - 0.6 * smoothstep(0.0, 1.0, l));
      col = pow(max(col, 0.0), vec3(1.0 / 2.2));
      gl_FragColor = vec4(col, 1.0);
    }`,
};

export function createPostFX(renderer, camera, backScene, frontScene) {
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const target = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  const scenePass = new ScenePass(camera, backScene, frontScene);
  const bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), 0.46, 0.5, 0.46);
  const final = new ShaderPass(FinalShader);
  composer.addPass(scenePass);
  composer.addPass(bloom);
  composer.addPass(final);

  return {
    composer,
    scenePass,
    bloom,
    final,
    setSize(width, height, pixelRatio) {
      composer.setPixelRatio(pixelRatio);
      composer.setSize(width, height);
      final.uniforms.uRes.value.set(width * pixelRatio, height * pixelRatio);
    },
    render(dt) {
      const u = final.uniforms;
      u.uTime.value = state.clock;
      u.uEntropy.value = state.entropy;
      u.uFlash.value = state.pulse < 1 ? Math.exp(-state.pulse * 9) : 0;
      // the lens smears colour further apart as time runs out
      u.uAberration.value = 1 + state.entropy * 1.2 + u.uFlash.value * 3;
      composer.render(dt);
    },
  };
}
