import * as THREE from 'three';

// A tiny HDR environment built from emissive shapes: the disk as a hot equatorial ring,
// cool light from above, magenta from below. The brass rings reflect this instead of the void.
export function createEnvironment(renderer) {
  const scene = new THREE.Scene();
  const mat = (r, g, b, side = THREE.DoubleSide) =>
    new THREE.MeshBasicMaterial({ color: new THREE.Color(r, g, b), side });

  scene.add(new THREE.Mesh(new THREE.SphereGeometry(70, 32, 16), mat(0.012, 0.016, 0.03, THREE.BackSide)));

  const disk = new THREE.Mesh(new THREE.TorusGeometry(5, 1.7, 12, 64), mat(7.5, 3.7, 1.3));
  disk.rotation.x = Math.PI / 2;
  disk.scale.z = 0.1;
  scene.add(disk);

  const halo = new THREE.Mesh(new THREE.TorusGeometry(20, 5, 8, 48), mat(0.1, 0.16, 0.42));
  halo.rotation.x = Math.PI / 2;
  halo.scale.z = 0.06;
  scene.add(halo);

  const top = new THREE.Mesh(new THREE.PlaneGeometry(46, 46), mat(0.16, 0.3, 0.72));
  top.position.y = 38;
  top.rotation.x = Math.PI / 2;
  scene.add(top);

  const bottom = new THREE.Mesh(new THREE.PlaneGeometry(46, 46), mat(0.46, 0.13, 0.3));
  bottom.position.y = -38;
  bottom.rotation.x = Math.PI / 2;
  scene.add(bottom);

  // a few hard points of light so polished edges catch glints
  let seed = 7;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let i = 0; i < 14; i++) {
    const s = new THREE.Mesh(new THREE.SphereGeometry(1.1, 8, 6), mat(5, 4.6, 4.2));
    const a = rnd() * Math.PI * 2;
    const y = (rnd() * 2 - 1) * 30;
    const r = 34;
    s.position.set(Math.cos(a) * r, y, Math.sin(a) * r);
    scene.add(s);
  }

  const pmrem = new THREE.PMREMGenerator(renderer);
  const rt = pmrem.fromScene(scene, 0.035);
  pmrem.dispose();
  scene.traverse((o) => {
    if (o.isMesh) {
      o.geometry.dispose();
      o.material.dispose();
    }
  });
  return rt.texture;
}
