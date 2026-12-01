/** 只写位置、法线、顶点色和 16 位索引的单个三角网格。 */

export interface MeshBuffers {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint16Array;
}

export function encodeGlb(mesh: MeshBuffers, meshName: string): Uint8Array {
  const parts = [mesh.positions, mesh.normals, mesh.colors, mesh.indices];
  const bytes = parts.map((part) => new Uint8Array(part.buffer, part.byteOffset, part.byteLength));
  const views: { offset: number; length: number }[] = [];
  let cursor = 0;
  const bins: Uint8Array[] = [];
  for (const bin of bytes) {
    const aligned = cursor + (4 - (cursor % 4 || 4)) % 4;
    if (aligned !== cursor) bins.push(new Uint8Array(aligned - cursor));
    views.push({ offset: aligned, length: bin.byteLength });
    bins.push(bin);
    cursor = aligned + bin.byteLength;
  }
  const binLength = cursor + (4 - (cursor % 4 || 4)) % 4;
  if (binLength !== cursor) bins.push(new Uint8Array(binLength - cursor));
  const count = mesh.positions.length / 3;
  const indexCount = mesh.indices.length;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], mesh.positions[i + k]);
      max[k] = Math.max(max[k], mesh.positions[i + k]);
    }
  }
  const json = {
    asset: { version: "2.0", generator: "drone-video-projector" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: meshName }],
    meshes: [{
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 },
        indices: 3,
        material: 0,
      }],
    }],
    materials: [{
      doubleSided: true,
      pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 },
    }],
    buffers: [{ byteLength: binLength }],
    bufferViews: [
      { buffer: 0, byteOffset: views[0].offset, byteLength: views[0].length, target: 34962 },
      { buffer: 0, byteOffset: views[1].offset, byteLength: views[1].length, target: 34962 },
      { buffer: 0, byteOffset: views[2].offset, byteLength: views[2].length, target: 34962 },
      { buffer: 0, byteOffset: views[3].offset, byteLength: views[3].length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count, type: "VEC3", min, max },
      { bufferView: 1, componentType: 5126, count, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count, type: "VEC3" },
      { bufferView: 3, componentType: 5123, count: indexCount, type: "SCALAR" },
    ],
  };
  const jsonText = JSON.stringify(json);
  const jsonBytes = new TextEncoder().encode(jsonText);
  const jsonPad = (4 - (jsonBytes.length % 4 || 4)) % 4;
  const jsonChunk = jsonBytes.length + jsonPad;
  const total = 12 + 8 + jsonChunk + 8 + binLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonChunk, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonChunk);
  const binHeader = 20 + jsonChunk;
  view.setUint32(binHeader, binLength, true);
  view.setUint32(binHeader + 4, 0x004e4942, true);
  let at = binHeader + 8;
  for (const bin of bins) {
    out.set(bin, at);
    at += bin.byteLength;
  }
  return out;
}
