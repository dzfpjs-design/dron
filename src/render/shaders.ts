export const depthVertex = /* glsl */ `
varying float vDist;
void main() {
  vec4 viewPos = viewMatrix * modelMatrix * vec4(position, 1.0);
  vDist = -viewPos.z;
  gl_Position = projectionMatrix * viewPos;
}
`;

export const depthFragment = /* glsl */ `
precision highp float;
varying float vDist;
uniform float uInvScale;
void main() {
  if (vDist <= 0.0) discard;
  gl_FragColor = vec4(vDist * uInvScale, 0.0, 0.0, 1.0);
}
`;

export const projectionVertex = /* glsl */ `
varying vec3 vWorld;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
  gl_Position.z -= 0.002 * gl_Position.w;
}
`;

export const projectionFragment = /* glsl */ `
precision highp float;
varying vec3 vWorld;
uniform sampler2D uVideo;
uniform sampler2D uDepth;
uniform mat4 uProjectorView;
uniform mat4 uProjectorProj;
uniform float uOpacity;
uniform float uBias;
uniform float uStoredScale;
uniform float uMarkEdge;
uniform float uUseDistortion;
uniform vec4 uK;
uniform vec4 uDist;
uniform float uK3;
uniform vec2 uImageSize;
uniform float uContrast;
uniform float uGapFill;
void main() {
  vec4 world = vec4(vWorld, 1.0);
  vec4 viewPos = uProjectorView * world;
  float dist = -viewPos.z;
  if (dist <= 0.0) discard;
  vec4 clip = uProjectorProj * viewPos;
  if (clip.w <= 1e-5) discard;
  vec3 ndc = clip.xyz / clip.w;
  if (ndc.x < -1.0 || ndc.x > 1.0 || ndc.y < -1.0 || ndc.y > 1.0) discard;
  if (ndc.z < -1.0 || ndc.z > 1.0) discard;
  vec2 uv = ndc.xy * 0.5 + 0.5;
  if (uUseDistortion > 0.5 && uK.x > 1.0 && uK.y > 1.0) {
    vec2 pix = uv * uImageSize;
    vec2 xn = (pix - vec2(uK.z, uK.w)) / vec2(uK.x, uK.y);
    float r2 = dot(xn, xn);
    float r4 = r2 * r2;
    float radial = 1.0 + uDist.x * r2 + uDist.y * r4 + uK3 * r4 * r2;
    vec2 tang = vec2(
      2.0 * uDist.z * xn.x * xn.y + uDist.w * (r2 + 2.0 * xn.x * xn.x),
      uDist.z * (r2 + 2.0 * xn.y * xn.y) + 2.0 * uDist.w * xn.x * xn.y
    );
    vec2 distorted = (xn * radial + tang) * vec2(uK.x, uK.y) + vec2(uK.z, uK.w);
    uv = distorted / uImageSize;
  }
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) discard;
  float stored = texture2D(uDepth, uv).r * uStoredScale;
  // uGapFill==1 is the DSM-height video stamp: paint every in-frustum pixel
  // (mesh clones still occlude so ground under a canopy does not overwrite it).
  if (uGapFill < 0.5 && stored > 0.0 && dist > stored + uBias) {
    discard;
  }
  vec4 col = texture2D(uVideo, uv);
  vec3 rgb = clamp((col.rgb - 0.5) * uContrast + 0.5, 0.0, 1.0);
  float rim = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  if (uMarkEdge > 0.5 && rim < 0.018) rgb = mix(rgb, vec3(0.15, 0.95, 1.0), 0.85);
  gl_FragColor = vec4(rgb, uOpacity);
}
`;
