import * as THREE from 'three';

// Shared, mutable scene state. Modules read from it every frame; UI and input write to it.
export const state = {
  entropy: 0.16,        // 0 = 创生 (creation), 1 = 尽头 (the end)
  auto: true,           // entropy drifts upward on its own
  rewinding: false,     // user is holding to rewind
  flow: 1,              // smoothed signed time-flow multiplier
  time: 0,              // scene time (scaled by flow)
  clock: 0,             // wall time, never scaled
  pulse: 1,             // collapse pulse progress, 1 = idle
  pulsePower: 0,        // decaying strength of the last pulse
  pointer: new THREE.Vector2(0, 0),   // NDC
  pointerLocal: new THREE.Vector3(999, 0, 999), // hit point on the disk plane, disk space
  pointerHeat: 0,       // 0..1 smoothed pointer presence on the disk
  quality: 1,           // 1 = full, lowered adaptively on slow devices
  autoRate: 1 / 150,    // entropy per second in auto mode
};

export const params = new URLSearchParams(location.search);
export const QUALITY = params.get('quality'); // 'low' | 'high' | null

export const DISK = {
  inner: 2.5,
  outer: 8.6,
  shadow: 1.5,          // apparent radius of the black hole shadow in world units
};
