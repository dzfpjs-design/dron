import * as THREE from "three";

/** 程序生成的小场景，只用于没有来安网格时的管线演示。不是来安。 */
export function buildSyntheticCity(): THREE.Group {
  const root = new THREE.Group();
  root.name = "synthetic-city";

  const checker = new THREE.CanvasTexture(makeChecker());
  checker.wrapS = THREE.RepeatWrapping;
  checker.wrapT = THREE.RepeatWrapping;
  checker.repeat.set(8, 8);
  checker.colorSpace = THREE.SRGBColorSpace;
  checker.anisotropy = 4;

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(80, 80),
    new THREE.MeshBasicMaterial({ map: checker }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = 0;
  ground.name = "ground";
  root.add(ground);

  const grid = new THREE.GridHelper(80, 16, 0x223044, 0x2a3544);
  grid.position.y = 0.03;
  root.add(grid);

  addBox(root, 0xc23b3b, 8, 6, 8, -16, 3, -8);
  addBox(root, 0x2f9e6b, 10, 12, 10, 14, 6, -10);
  addBox(root, 0x3a6ea5, 7, 9, 14, -6, 4.5, 12);
  addBox(root, 0xd6a423, 16, 7, 0.8, 2, 3.5, -1.2);

  return root;
}

function addBox(
  root: THREE.Group,
  color: number,
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(w, h, d),
    new THREE.MeshLambertMaterial({ color }),
  );
  mesh.position.set(x, y, z);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  root.add(mesh);
}

function makeChecker(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const g = c.getContext("2d")!;
  const n = 8;
  const s = c.width / n;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      g.fillStyle = (x + y) % 2 === 0 ? "#f4f1e8" : "#1b1f24";
      g.fillRect(x * s, y * s, s, s);
    }
  }
  return c;
}

export function makeFiducials(
  specs: { position: THREE.Vector3; color: number }[],
  radius: number,
): THREE.Group {
  const group = new THREE.Group();
  group.name = "simulated-fiducials";
  for (const spec of specs) {
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(radius, 20, 14),
      new THREE.MeshBasicMaterial({ color: spec.color }),
    );
    mesh.position.copy(spec.position);
    group.add(mesh);
  }
  return group;
}

export function syntheticFiducials(): THREE.Group {
  return makeFiducials(
    [
      { position: new THREE.Vector3(-28, 1.2, -28), color: 0xff2a2a },
      { position: new THREE.Vector3(28, 1.2, -28), color: 0x2dff6a },
      { position: new THREE.Vector3(-28, 1.2, 28), color: 0x3aa0ff },
      { position: new THREE.Vector3(28, 1.2, 28), color: 0xffd23a },
    ],
    0.7,
  );
}
