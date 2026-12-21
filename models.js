// ============================================================================
// models.js — procedural Apollo 11 hardware + celestial body visuals
// All geometry is authored in metres, then visually scaled only where needed.
// ============================================================================

import * as THREE from 'three';
import { latLonToDir } from './physics.js';
import { SphericalTileOverlay } from './tileGlobe.js';

const MOON_SITE_LOCAL_GLOBAL = latLonToDir(0.674, 23.473);
// Normalized LOLA elevation at Mare Tranquillitatis (sampled from ldem_16_uint.tif)
const MOON_SITE_HEIGHT_NORM = 0.353384;

// ---------------------------------------------------------------------------
// Texture loading
// ---------------------------------------------------------------------------

export function loadTextures(onProgress = () => {}) {
  const manager = new THREE.LoadingManager();
  manager.onProgress = (url, loaded, total) => onProgress(loaded / total, url);
  const loader = new THREE.TextureLoader(manager);
  const load = (path, srgb = true) => new Promise((resolve) => {
    loader.load(path, (tex) => {
      tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.anisotropy = 8;
      resolve(tex);
    }, undefined, () => resolve(null));
  });
  // The standalone (double-click) HTML build embeds every texture as a data
  // URI. When present, load those instead of requesting neighbouring files,
  // so the simulation works from file:// with no server or network.
  const inline = globalThis.__APOLLO_STANDALONE_TEXTURES__;
  const specs = inline
    ? [
        [inline.day, true],
        [inline.night, true],
        [inline.clouds, false],
        [inline.spec, false],
        [inline.normal, false],
        [inline.moon, true],
        [inline.moonNormal, false],
        [inline.moonHeight, false],
      ]
    : [
        ['./assets/earth_day_8k.webp', true],
        ['./assets/earth_night_4k.webp', true],
        ['./assets/earth_clouds_4k.webp', false],
        ['./assets/earth_spec_4k.webp', false],
        ['./assets/earth_normal_4k.webp', false],
        ['./assets/moon_albedo_8k.webp', true],
        ['./assets/moon_normal_4k.webp', false],
        ['./assets/moon_height_4k.webp', false],
      ];
  return Promise.all(specs.map(([src, srgb]) => (src ? load(src, srgb) : Promise.resolve(null))))
    .then(([day, night, clouds, spec, normal, moon, moonNormal, moonHeight]) => {
      onProgress(1, '');
      return { day, night, clouds, spec, normal, moon, moonNormal, moonHeight };
    });
}

// ---------------------------------------------------------------------------
// Shared procedural textures & materials
// ---------------------------------------------------------------------------

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function seededRandom(seed = 1) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export function createStarfield() {
  const w = 4096;
  const h = 2048;
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext('2d');
  const rnd = seededRandom(19690716);

  ctx.fillStyle = '#010208';
  ctx.fillRect(0, 0, w, h);

  // Deep-space nebula wash
  for (let i = 0; i < 40; i++) {
    const x = rnd() * w;
    const y = rnd() * h;
    const r = 100 + rnd() * 700;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    const col = i % 3 === 0 ? '80,110,160' : i % 3 === 1 ? '120,70,110' : '50,110,130';
    g.addColorStop(0, `rgba(${col},${0.018 + rnd() * 0.025})`);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Milky Way band
  ctx.save();
  ctx.translate(w * 0.52, h * 0.53);
  ctx.rotate(-0.2);
  const band = ctx.createLinearGradient(0, -h * 0.23, 0, h * 0.23);
  band.addColorStop(0, 'rgba(0,0,0,0)');
  band.addColorStop(0.25, 'rgba(80,100,140,0.10)');
  band.addColorStop(0.5, 'rgba(150,160,190,0.14)');
  band.addColorStop(0.75, 'rgba(70,90,120,0.10)');
  band.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = band;
  ctx.fillRect(-w, -h * 0.23, w * 2, h * 0.46);
  for (let i = 0; i < 2800; i++) {
    const x = (rnd() - 0.5) * w * 1.7;
    const y = (rnd() + rnd() + rnd() - 1.5) * h * 0.16;
    const r = rnd() < 0.92 ? 0.35 : 1.2;
    ctx.fillStyle = `rgba(195,210,240,${0.12 + rnd() * 0.5})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // Stars (uniform spherical distribution with equirectangular longitude compensation)
  const colors = ['255,255,255', '200,220,255', '255,228,190', '175,200,255', '255,180,150'];
  for (let i = 0; i < 16000; i++) {
    const x = rnd() * w;
    const sinLat = rnd() * 2 - 1;
    const lat = Math.asin(sinLat);
    const cosLat = Math.max(0.14, Math.cos(lat));
    const y = (0.5 - lat / Math.PI) * h;
    const r = rnd() < 0.985 ? 0.35 + rnd() * 0.8 : 1.2 + rnd() * 1.6;
    const rx = Math.min(r / cosLat, r * 6);
    const a = 0.25 + rnd() * 0.75;
    ctx.fillStyle = `rgba(${colors[Math.floor(rnd() * colors.length)]},${a})`;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, r, 0, 0, Math.PI * 2);
    ctx.fill();
    if (r > 1.7 && cosLat > 0.35) {
      ctx.fillStyle = `rgba(255,255,255,${a * 0.14})`;
      ctx.beginPath();
      ctx.ellipse(x, y, rx * 4.0, r * 4.0, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.mapping = THREE.EquirectangularReflectionMapping;
  return tex;
}

export function createSunTexture() {
  const w = 1024;
  const h = 512;
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  const hash = (x, y) => {
    let n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
    return n - Math.floor(n);
  };
  const noise = (x, y) => {
    const xi = Math.floor(x); const yi = Math.floor(y);
    const xf = x - xi; const yf = y - yi;
    const u = xf * xf * (3 - 2 * xf);
    const v = yf * yf * (3 - 2 * yf);
    return hash(xi, yi) * (1 - u) * (1 - v) + hash(xi + 1, yi) * u * (1 - v)
      + hash(xi, yi + 1) * (1 - u) * v + hash(xi + 1, yi + 1) * u * v;
  };
  const fbm = (x, y) => {
    let f = 0; let amp = 0.55; let freq = 1;
    for (let i = 0; i < 5; i++) {
      f += amp * noise(x * freq, y * freq);
      freq *= 2.13; amp *= 0.5;
    }
    return f;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / w * 22;
      const v = y / h * 11;
      const n = fbm(u, v);
      const n2 = fbm(u * 3.4 + 5, v * 3.4 - 2);
      const heat = Math.min(1, Math.max(0, n * 0.7 + n2 * 0.45));
      const r = 255;
      const g = 120 + heat * 135;
      const b = 20 + heat * 180;
      const i = (y * w + x) * 4;
      img.data[i] = r;
      img.data[i + 1] = g;
      img.data[i + 2] = b;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  // dark sunspots
  ctx.globalCompositeOperation = 'multiply';
  for (let i = 0; i < 30; i++) {
    const x = hash(i, 7) * w;
    const y = 120 + hash(i, 11) * (h - 240);
    const r = 8 + hash(i, 13) * 34;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(90,35,0,0.9)');
    g.addColorStop(1, 'rgba(255,210,120,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalCompositeOperation = 'source-over';
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  return tex;
}

export function createGlowTexture(inner = 'rgba(255,255,255,1)', outer = 'rgba(255,140,20,0)') {
  const size = 256;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, inner);
  g.addColorStop(0.18, 'rgba(255,245,210,0.8)');
  g.addColorStop(0.45, 'rgba(255,150,30,0.22)');
  g.addColorStop(1, outer);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createFoilTexture() {
  const size = 256;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const rnd = seededRandom(42);
  ctx.fillStyle = '#8a6a2e';
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 7000; i++) {
    const x = rnd() * size;
    const y = rnd() * size;
    const l = 40 + rnd() * 130;
    ctx.fillStyle = `rgba(${l + 70},${l + 45},${l * 0.3},${0.08 + rnd() * 0.18})`;
    ctx.fillRect(x, y, 1 + rnd() * 8, 1);
  }
  ctx.strokeStyle = 'rgba(60,40,10,0.35)';
  for (let i = 0; i < 40; i++) {
    ctx.beginPath();
    const x = rnd() * size; const y = rnd() * size;
    ctx.moveTo(x, y);
    ctx.lineTo(x + (rnd() - 0.5) * 60, y + (rnd() - 0.5) * 60);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function createRegolithTexture() {
  const size = 512;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const rnd = seededRandom(777);
  ctx.fillStyle = '#78766f';
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 90000; i++) {
    const v = 60 + Math.floor(rnd() * 90);
    ctx.fillStyle = `rgba(${v},${v - 3},${v - 8},${0.1 + rnd() * 0.4})`;
    const r = rnd() < 0.98 ? 1 : 2;
    ctx.fillRect(rnd() * size, rnd() * size, r, r);
  }
  for (let i = 0; i < 44; i++) {
    const x = rnd() * size; const y = rnd() * size;
    const r = 3 + rnd() * 24;
    const g = ctx.createRadialGradient(x - r * 0.2, y - r * 0.2, r * 0.15, x, y, r);
    g.addColorStop(0, 'rgba(150,148,140,0.6)');
    g.addColorStop(0.55, 'rgba(95,93,88,0.65)');
    g.addColorStop(0.8, 'rgba(40,39,37,0.5)');
    g.addColorStop(1, 'rgba(120,118,112,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

function liveryTexture() {
  const w = 1024; const h = 512;
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#e9e6dc';
  ctx.fillRect(0, 0, w, h);
  // subtle panel lines
  ctx.strokeStyle = 'rgba(40,45,48,0.08)';
  for (let y = 0; y < h; y += 24) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }
  for (let x = 0; x < w; x += 44) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }
  // black quadrants
  ctx.fillStyle = '#141719';
  ctx.fillRect(0, 0, 90, h);
  ctx.fillRect(w - 90, 0, 90, h);
  ctx.fillRect(0, h - 42, w, 42);
  // USA
  ctx.save();
  ctx.translate(w * 0.5, h * 0.28);
  ctx.fillStyle = '#15181b';
  ctx.font = '700 108px "Arial Narrow", Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.letterSpacing = '8px';
  ctx.fillText('USA', 0, 0);
  ctx.restore();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.repeat.set(1, 1);
  return tex;
}

// ---------------------------------------------------------------------------
// Materials
// ---------------------------------------------------------------------------

const white = () => new THREE.MeshStandardMaterial({ color: 0xe5e1d7, roughness: 0.62, metalness: 0.08 });
const black = () => new THREE.MeshStandardMaterial({ color: 0x0c0f11, roughness: 0.82, metalness: 0.05 });
const silver = () => new THREE.MeshStandardMaterial({ color: 0xaeb4b8, roughness: 0.35, metalness: 0.72 });
const darkMetal = () => new THREE.MeshStandardMaterial({ color: 0x24282b, roughness: 0.45, metalness: 0.8 });
const gold = (foil) => new THREE.MeshStandardMaterial({ map: foil, color: 0xc8a34a, roughness: 0.48, metalness: 0.4 });
const foilMat = new THREE.MeshStandardMaterial({ color: 0xb69345, roughness: 0.55, metalness: 0.35 });
const engineBell = new THREE.MeshStandardMaterial({ color: 0x2b2e30, roughness: 0.3, metalness: 0.85, side: THREE.DoubleSide });

// ---------------------------------------------------------------------------
// Plume
// ---------------------------------------------------------------------------

const plumeVert = `
#include <common>
#include <logdepthbuf_pars_vertex>
varying vec2 vUv;
varying vec3 vNormalV;
varying vec3 vViewPos;
void main(){
  vUv = uv;
  vNormalV = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewPos = -mv.xyz;
  gl_Position = projectionMatrix * mv;
  #include <logdepthbuf_vertex>
}
`;
const plumeOuterFrag = `
#include <logdepthbuf_pars_fragment>
uniform vec3 uColor;
uniform float uTime;
uniform float uIntensity;
varying vec2 vUv;
varying vec3 vNormalV;
varying vec3 vViewPos;
float hash(vec2 p){ return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453); }
float noise(vec2 p){
  vec2 i=floor(p), f=fract(p); vec2 u=f*f*(3.0-2.0*f);
  return mix(mix(hash(i),hash(i+vec2(1,0)),u.x), mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),u.x), u.y);
}
void main(){
  // vUv.y = 1.0 at nozzle throat, 0.0 at plume tail
  float topFade = 1.0 - smoothstep(0.92, 1.0, vUv.y);
  float tailFade = smoothstep(0.0, 0.85, vUv.y);
  float fres = pow(abs(dot(normalize(vNormalV), normalize(vViewPos))), 0.65);
  float n1 = noise(vec2(vUv.x * 14.0, vUv.y * 8.0 + uTime * 18.0));
  float n2 = noise(vec2(vUv.x * 28.0 + 3.1, vUv.y * 16.0 + uTime * 31.0));
  float turb = 0.55 + 0.45 * (n1 * 0.65 + n2 * 0.35);
  float alpha = fres * topFade * tailFade * turb * uIntensity * 0.95;
  vec3 hotCore = vec3(1.0, 0.97, 0.86);
  vec3 midFlame = uColor;
  vec3 tailRed = mix(uColor * 0.45, vec3(0.95, 0.22, 0.04), 0.55);
  vec3 col = mix(tailRed, midFlame, smoothstep(0.05, 0.6, vUv.y));
  col = mix(col, hotCore, smoothstep(0.58, 0.98, vUv.y));
  gl_FragColor = vec4(col * (1.2 + 0.6 * uIntensity), alpha);
  #include <logdepthbuf_fragment>
}
`;
const plumeCoreFrag = `
#include <logdepthbuf_pars_fragment>
uniform vec3 uColor;
uniform float uTime;
uniform float uIntensity;
varying vec2 vUv;
varying vec3 vNormalV;
varying vec3 vViewPos;
void main(){
  float fres = pow(abs(dot(normalize(vNormalV), normalize(vViewPos))), 0.85);
  float tailFade = smoothstep(0.05, 0.92, vUv.y) * (1.0 - smoothstep(0.94, 1.0, vUv.y));
  float shock = 0.5 + 0.5 * sin(vUv.y * 28.0 + uTime * 42.0);
  float diamond = mix(0.45, 1.25, pow(shock, 2.0));
  float alpha = fres * tailFade * diamond * uIntensity * 0.9;
  vec3 col = mix(uColor, vec3(1.0, 0.98, 0.92), 0.65 + 0.35 * shock);
  gl_FragColor = vec4(col * 1.45, alpha);
  #include <logdepthbuf_fragment>
}
`;

export class Plume {
  constructor({ radius = 0.8, length = 6, color = 0xffa84a, smoke = false, light = false } = {}) {
    this.group = new THREE.Group();
    this.mat = new THREE.ShaderMaterial({
      vertexShader: plumeVert,
      fragmentShader: plumeOuterFrag,
      uniforms: {
        uColor: { value: new THREE.Color(color) },
        uTime: { value: 0 },
        uIntensity: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.cone = new THREE.Mesh(
      new THREE.CylinderGeometry(radius * 0.72, radius * 1.45, length, 28, 24, true),
      this.mat,
    );
    this.cone.position.y = -length / 2;
    this.cone.frustumCulled = false;
    this.cone.renderOrder = 4;
    this.group.add(this.cone);

    this.coreMat = new THREE.ShaderMaterial({
      vertexShader: plumeVert,
      fragmentShader: plumeCoreFrag,
      uniforms: {
        uColor: { value: new THREE.Color(color) },
        uTime: { value: 0 },
        uIntensity: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.core = new THREE.Mesh(
      new THREE.CylinderGeometry(radius * 0.44, radius * 0.14, length * 0.78, 20, 16, true),
      this.coreMat,
    );
    this.core.position.y = -(length * 0.78) / 2;
    this.core.frustumCulled = false;
    this.core.renderOrder = 5;
    this.group.add(this.core);

    // Exhaust particle stream
    const pCount = 80;
    const pPos = new Float32Array(pCount * 3);
    const pSeed = new Float32Array(pCount * 3);
    const rnd = seededRandom(Math.round(radius * 1000) + 17);
    for (let i = 0; i < pCount; i++) {
      pSeed[i * 3] = rnd();               // phase 0..1
      pSeed[i * 3 + 1] = rnd() * Math.PI * 2; // angle
      pSeed[i * 3 + 2] = 0.25 + rnd() * 0.75; // radial factor
    }
    this.pSeed = pSeed;
    this.pCount = pCount;
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
    this.pGeo = pGeo;
    this.pMat = new THREE.PointsMaterial({
      map: createGlowTexture('rgba(255,248,220,1)', 'rgba(255,120,20,0)'),
      color: smoke ? 0xffcc88 : color,
      size: radius * (smoke ? 2.6 : 1.6),
      transparent: true,
      opacity: 0.75,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true,
    });
    this.particles = new THREE.Points(pGeo, this.pMat);
    this.particles.frustumCulled = false;
    this.particles.renderOrder = 5;
    this.group.add(this.particles);

    this.glow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: createGlowTexture('rgba(255,255,245,1)', 'rgba(255,110,14,0)'),
      color,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      opacity: 0,
    }));
    this.glow.scale.setScalar(radius * 6.5);
    this.glow.frustumCulled = false;
    this.glow.renderOrder = 5;
    this.group.add(this.glow);

    if (light) {
      this.light = new THREE.PointLight(0xffb464, 0, radius * 60, 1.5);
      this.light.position.y = -radius * 1.5;
      this.group.add(this.light);
    }

    this.length = length;
    this.radius = radius;
    this.smoke = smoke;
    this.simTime = 0;
    this.group.visible = false;
  }

  setThrottle(v, dt = 0.016) {
    const t = Math.max(0, Math.min(1, v));
    this.group.visible = t > 0.02;
    const step = Math.max(dt, 0.016);
    const nextInt = this.mat.uniforms.uIntensity.value + (t - this.mat.uniforms.uIntensity.value) * Math.min(1, step * 24);
    this.mat.uniforms.uIntensity.value = nextInt;
    this.coreMat.uniforms.uIntensity.value = nextInt;
    this.simTime += step;
    this.mat.uniforms.uTime.value = this.simTime;
    this.coreMat.uniforms.uTime.value = this.simTime;
    this.glow.material.opacity = nextInt * 0.85;
    if (this.light) this.light.intensity = nextInt * 12.0;

    const flicker = 0.92 + Math.random() * 0.16;
    const lenScale = (0.55 + t * 0.55) * flicker;
    this.cone.scale.set(1, lenScale, 1);
    this.cone.position.y = -(this.length * lenScale) / 2;
    this.core.scale.set(1, lenScale, 1);
    this.core.position.y = -(this.length * 0.78 * lenScale) / 2;
    this.glow.scale.setScalar(this.radius * (4.5 + t * 4.5));

    // Animate downward exhaust particles
    if (this.group.visible) {
      const pos = this.pGeo.attributes.position;
      const maxLen = this.length * (this.smoke ? 1.55 : 1.15) * (0.65 + 0.45 * t);
      for (let i = 0; i < this.pCount; i++) {
        const phase = (this.pSeed[i * 3] + this.simTime * (1.8 + t * 1.6)) % 1;
        const ang = this.pSeed[i * 3 + 1] + phase * 1.4;
        const spread = this.radius * (0.45 + phase * (this.smoke ? 2.2 : 1.25)) * this.pSeed[i * 3 + 2];
        pos.setXYZ(i, Math.cos(ang) * spread, -phase * maxLen, Math.sin(ang) * spread);
      }
      pos.needsUpdate = true;
      this.pMat.opacity = nextInt * 0.78;
    }
  }
}

// ---------------------------------------------------------------------------
// Solar system bodies
// ---------------------------------------------------------------------------

export class SunView {
  constructor() {
    this.group = new THREE.Group();
    this.texture = createSunTexture();
    const mat = new THREE.MeshBasicMaterial({ map: this.texture, color: 0xffffff, toneMapped: false });
    this.mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 48), mat);
    this.group.add(this.mesh);
    const glowTex = createGlowTexture('rgba(255,255,245,1)', 'rgba(255,95,0,0)');
    this.glows = [];
    for (const [s, o] of [[3.4, 0.85], [8, 0.28], [18, 0.1]]) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex, color: 0xffd8a0, transparent: true,
        blending: THREE.AdditiveBlending, depthWrite: false, opacity: o, toneMapped: false,
      }));
      sprite.scale.setScalar(2 * s);
      this.group.add(sprite);
      this.glows.push(sprite);
    }
    this.mesh.rotation.y = 0.4;
  }
  update(radius) {
    this.mesh.scale.setScalar(radius);
    for (const g of this.glows) {
      // sprites are children; keep their world scale proportional to radius
      const base = g === this.glows[0] ? 3.4 : g === this.glows[1] ? 8 : 18;
      g.scale.setScalar(radius * base);
    }
    this.mesh.rotation.y += 0.00003;
  }
}

export class EarthView {
  constructor(textures) {
    this.group = new THREE.Group();
    const geo = new THREE.SphereGeometry(1, 192, 128);
    this.sharedUniforms = {
      nightMap: { value: textures.night },
      cloudMap: { value: textures.clouds },
      specMap: { value: textures.spec },
      normalMap: { value: textures.normal },
      sunDir: { value: new THREE.Vector3(-1, 0, 0) },
      cloudShift: { value: 0 },
      time: { value: 0 },
      hasNormal: { value: textures.normal ? 1 : 0 },
      uCamDirLocal: { value: new THREE.Vector3(0, 0, 1) },
      uFadeInner: { value: 0.72 },
      uFadeOuter: { value: 0.45 },
    };

    const makeEarthMat = (dayMapTex, isTile = false) => new THREE.ShaderMaterial({
      uniforms: {
        ...this.sharedUniforms,
        dayMap: { value: dayMapTex },
        uTileOpacity: { value: isTile ? 0.0 : 1.0 },
      },
      vertexShader: `
        #include <common>
        #include <logdepthbuf_pars_vertex>
        ${isTile ? 'attribute vec2 uvGlobal;' : ''}
        varying vec2 vUv;
        varying vec2 vUvGlobal;
        varying vec3 vNormalW;
        varying vec3 vNormalL;
        varying vec3 vTangentW;
        varying vec3 vBitangentW;
        varying vec3 vPosW;
        void main(){
          vUv = uv;
          vUvGlobal = ${isTile ? 'uvGlobal' : 'uv'};
          vNormalL = normalize(normal);
          vNormalW = normalize(mat3(modelMatrix) * normal);
          vec3 upRefL = abs(vNormalL.y) < 0.999 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
          vec3 tLoc = normalize(cross(upRefL, vNormalL));
          vec3 bLoc = cross(vNormalL, tLoc);
          vTangentW = normalize(mat3(modelMatrix) * tLoc);
          vBitangentW = normalize(mat3(modelMatrix) * bLoc);
          vec4 world = modelMatrix * vec4(position, 1.0);
          vPosW = world.xyz;
          gl_Position = projectionMatrix * viewMatrix * world;
          #include <logdepthbuf_vertex>
        }
      `,
      fragmentShader: `
        #include <logdepthbuf_pars_fragment>
        uniform sampler2D dayMap;
        uniform sampler2D nightMap;
        uniform sampler2D cloudMap;
        uniform sampler2D specMap;
        uniform sampler2D normalMap;
        uniform vec3 sunDir;
        uniform float cloudShift;
        uniform float time;
        uniform float hasNormal;
        uniform float uTileOpacity;
        uniform vec3 uCamDirLocal;
        uniform float uFadeInner;
        uniform float uFadeOuter;
        varying vec2 vUv;
        varying vec2 vUvGlobal;
        varying vec3 vNormalW;
        varying vec3 vNormalL;
        varying vec3 vTangentW;
        varying vec3 vBitangentW;
        varying vec3 vPosW;

        void main(){
          vec3 Nloc = normalize(vNormalL);
          vec3 Ngeom = normalize(vNormalW);
          vec3 Tw = normalize(vTangentW);
          vec3 Bw = normalize(vBitangentW);
          vec3 N = Ngeom;
          if (hasNormal > 0.5) {
            vec3 mapN = texture2D(normalMap, vUvGlobal).xyz * 2.0 - 1.0;
            mapN.xy *= 0.85;
            N = normalize(Tw * mapN.x + Bw * mapN.y + Ngeom * mapN.z);
          }
          vec3 V = normalize(cameraPosition - vPosW);

          float ndlGeom = dot(Ngeom, sunDir);
          float ndl = dot(N, sunDir);
          float day = smoothstep(-0.10, 0.16, ndlGeom);
          float diffuse = max(ndl, 0.0);

          vec3 dayCol = texture2D(dayMap, vUv).rgb;
          vec3 nightCol = texture2D(nightMap, vUvGlobal).rgb;

          // Cloud layer + smooth cloud shadow (RepeatWrapping avoids fract() seam)
          vec2 cuv = vec2(vUvGlobal.x + cloudShift, vUvGlobal.y);
          float cloud = texture2D(cloudMap, cuv).r;
          float sunShiftX = clamp(dot(sunDir, Tw) * 3.0, -1.0, 1.0);
          vec2 shadowOff = vec2(0.0020 * sunShiftX, 0.0007);
          float cloudShadow = texture2D(cloudMap, vec2(cuv.x + shadowOff.x, clamp(cuv.y + shadowOff.y, 0.0, 1.0))).r;
          dayCol *= 1.0 - cloudShadow * 0.26 * day;

          // Ocean specular glint (smoothed mask avoids WebP block artifacts)
          float ocean = smoothstep(0.18, 0.82, texture2D(specMap, vUvGlobal).r);
          vec3 H = normalize(sunDir + V);
          float spec = pow(max(dot(N, H), 0.0), 60.0) * ocean * day * (1.0 - cloud * 0.75);

          // City lights on dark side (attenuated by thick clouds)
          vec3 city = nightCol * vec3(1.0, 0.72, 0.36) * 1.45 * (1.0 - cloud * 0.65);

          vec3 litDay = dayCol * (0.04 + 1.12 * diffuse) + vec3(0.65, 0.78, 0.92) * spec * 0.68;
          vec3 base = mix(city, litDay, day);

          // Clouds lit by sun only
          float cloudLight = 0.02 + 1.15 * max(ndlGeom, 0.0);
          vec3 cloudCol = vec3(0.95, 0.97, 1.0) * cloudLight;
          base = mix(base, cloudCol, cloud * (0.08 + 0.84 * day));

          // Rayleigh / Mie terminator warmth & aerial perspective
          float term = exp(-pow((ndlGeom + 0.01) / 0.13, 2.0));
          base += vec3(1.0, 0.36, 0.10) * term * 0.20 * (1.0 - cloud * 0.45);
          float fres = pow(1.0 - max(dot(Ngeom, V), 0.0), 3.4);
          base += vec3(0.18, 0.46, 0.95) * fres * (0.04 + 0.72 * day);

          gl_FragColor = vec4(base, ${isTile ? 'uTileOpacity' : '1.0'});
          #include <logdepthbuf_fragment>
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });

    this.material = makeEarthMat(textures.day, false);
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.renderOrder = 0;
    this.group.add(this.mesh);

    // Physically smooth Rayleigh atmosphere limb & launch sky dome
    this.atmoMat = new THREE.ShaderMaterial({
      uniforms: {
        sunDir: this.sharedUniforms.sunDir,
        uCamPosL: { value: new THREE.Vector3(0, 0, 3) },
      },
      vertexShader: `
        #include <common>
        #include <logdepthbuf_pars_vertex>
        varying vec3 vPosL;
        varying vec3 vNW;
        void main(){
          vPosL = position;
          vNW = normalize(mat3(modelMatrix) * normal);
          vec4 w = modelMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * viewMatrix * w;
          #include <logdepthbuf_vertex>
        }
      `,
      fragmentShader: `
        #include <logdepthbuf_pars_fragment>
        uniform vec3 sunDir;
        uniform vec3 uCamPosL;
        varying vec3 vPosL;
        varying vec3 vNW;
        void main(){
          vec3 rayDir = normalize(vPosL - uCamPosL);
          float camR = length(uCamPosL);
          float tClosest = max(0.0, -dot(uCamPosL, rayDir));
          vec3 pClosest = uCamPosL + rayDir * tClosest;
          float rClosest = length(pClosest);
          float hNorm = clamp((rClosest - 1.0) / 0.036, 0.0, 1.0);
          // Smooth exponential falloff reaching exact 0 at outer shell (r = 1.036)
          float outerDensity = exp(-5.2 * hNorm) * (1.0 - smoothstep(0.72, 1.0, hNorm));
          // When camera is inside the atmosphere, blend smoothly by upward elevation angle
          float sinElev = max(0.0, dot(uCamPosL / max(camR, 1e-5), rayDir));
          float innerDensity = exp(-5.5 * sinElev) * (1.0 - smoothstep(0.55, 0.95, sinElev));
          float density = mix(innerDensity, outerDensity, smoothstep(1.012, 1.042, camR));

          vec3 N = normalize(vNW);
          float ndl = dot(N, sunDir);
          float sunlit = smoothstep(-0.22, 0.35, ndl);
          float sunset = exp(-pow((ndl + 0.02) / 0.16, 2.0));
          vec3 dayGlow = vec3(0.22, 0.54, 1.0);
          vec3 duskGlow = vec3(0.95, 0.42, 0.16);
          vec3 col = mix(dayGlow, duskGlow, sunset * 0.45);

          float insideScale = mix(0.68, 0.85, smoothstep(1.0, 1.05, camR));
          float alpha = density * insideScale * (0.03 + 0.97 * sunlit);
          gl_FragColor = vec4(col, alpha);
          #include <logdepthbuf_fragment>
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.BackSide,
    });
    this.atmo = new THREE.Mesh(new THREE.SphereGeometry(1.036, 96, 64), this.atmoMat);
    this.atmo.renderOrder = 3;
    this.group.add(this.atmo);

    // Elevated 3D cloud shell modulated by sunDir (fades out at low launch altitudes)
    if (textures.clouds) {
      const cloudTex = textures.clouds.clone();
      cloudTex.needsUpdate = true;
      this.cloudMat = new THREE.ShaderMaterial({
        uniforms: {
          cloudMap: { value: cloudTex },
          sunDir: this.sharedUniforms.sunDir,
          uCloudFade: { value: 1.0 },
        },
        vertexShader: `
          #include <common>
          #include <logdepthbuf_pars_vertex>
          varying vec2 vUv;
          varying vec3 vNW;
          void main(){
            vUv = uv;
            vNW = normalize(mat3(modelMatrix) * normal);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            #include <logdepthbuf_vertex>
          }
        `,
        fragmentShader: `
          #include <logdepthbuf_pars_fragment>
          uniform sampler2D cloudMap;
          uniform vec3 sunDir;
          uniform float uCloudFade;
          varying vec2 vUv;
          varying vec3 vNW;
          void main(){
            float c = texture2D(cloudMap, vUv).r;
            float ndl = dot(normalize(vNW), sunDir);
            float day = smoothstep(-0.12, 0.25, ndl);
            gl_FragColor = vec4(0.82, 0.90, 1.0, c * 0.22 * day * uCloudFade);
            #include <logdepthbuf_fragment>
          }
        `,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      this.cloudMesh = new THREE.Mesh(new THREE.SphereGeometry(1.0045, 96, 64), this.cloudMat);
      this.cloudMesh.renderOrder = 2;
      this.group.add(this.cloudMesh);
    }

    this.tileOverlay = new SphericalTileOverlay({
      mode: 'earth',
      createMaterial: (tex) => makeEarthMat(tex, true),
    });
    this.group.add(this.tileOverlay.group);
    this.exhaust = null;
  }

  setGoogleKey(key) {
    this.tileOverlay.setGoogleKey(key);
  }

  update(frame, radius, met, opts = {}) {
    this.group.scale.setScalar(radius);
    this.group.quaternion.copy(frame.earthQuat);
    this.sharedUniforms.sunDir.value.copy(frame.earthSunDir);
    this.sharedUniforms.cloudShift.value = ((met / 240000) % 1);
    this.sharedUniforms.time.value = met;
    if (this.cloudMesh) this.cloudMesh.rotation.y = (met / 2000000) % (Math.PI * 2);
    if (opts.camera) {
      const camVec = opts.camera.position.clone().sub(this.group.position);
      const invQ = this.group.quaternion.clone().invert();
      const camPosL = camVec.applyQuaternion(invQ).divideScalar(Math.max(radius, 1));
      this.atmoMat.uniforms.uCamPosL.value.copy(camPosL);
      if (this.cloudMat) {
        const camR = camPosL.length();
        const t = Math.max(0, Math.min(1, (camR - 1.006) / 0.016));
        this.cloudMat.uniforms.uCloudFade.value = t * t * (3 - 2 * t);
      }
      this.tileOverlay.update({
        enabled: opts.liveTiles !== false,
        camera: opts.camera,
        bodyGroup: this.group,
        radius,
        dt: opts.dt || 0.016,
      });
    }
  }
}

function createTranquilityTerrain(regolithTex) {
  const group = new THREE.Group();
  const radius = 0.00072; // ~1,250 m in unit-radius Moon coordinates
  const geo = new THREE.CircleGeometry(radius, 96, 0, Math.PI * 2);
  // Subdivide radially by replacing with a custom polar grid for smooth 3D craters
  geo.dispose();
  const rings = 48;
  const sectors = 96;
  const pos = [];
  const uvs = [];
  const idx = [];
  const rnd = seededRandom(19690720);
  const craters = [];
  for (let i = 0; i < 28; i++) {
    const a = rnd() * Math.PI * 2;
    const dist = (0.12 + rnd() * 0.78) * radius;
    const cr = (0.025 + rnd() * 0.095) * radius;
    craters.push({
      x: Math.cos(a) * dist,
      z: Math.sin(a) * dist,
      r: cr,
      depth: cr * (0.22 + rnd() * 0.14),
    });
  }

  const heightAt = (x, z) => {
    const distNorm = Math.sqrt(x * x + z * z) / radius;
    const fade = Math.max(0, 1 - Math.pow(distNorm, 2.5));
    let h = (Math.sin(x * 18000) * Math.cos(z * 18000)) * 0.0000008;
    for (const c of craters) {
      const dx = x - c.x;
      const dz = z - c.z;
      const d = Math.sqrt(dx * dx + dz * dz) / c.r;
      if (d < 1.35) {
        if (d < 0.88) {
          const t = d / 0.88;
          h -= c.depth * (1 - t * t);
        } else {
          const t = (d - 0.88) / 0.47;
          h += c.depth * 0.24 * Math.sin(t * Math.PI);
        }
      }
    }
    return h * fade;
  };

  pos.push(0, heightAt(0, 0), 0);
  uvs.push(0.5, 0.5);
  for (let ir = 1; ir <= rings; ir++) {
    const rr = radius * Math.pow(ir / rings, 1.35);
    for (let is = 0; is < sectors; is++) {
      const a = (is / sectors) * Math.PI * 2;
      const x = Math.cos(a) * rr;
      const z = Math.sin(a) * rr;
      pos.push(x, heightAt(x, z), z);
      uvs.push(0.5 + (x / radius) * 0.5, 0.5 + (z / radius) * 0.5);
    }
  }
  for (let is = 0; is < sectors; is++) {
    const next = (is + 1) % sectors;
    idx.push(0, 1 + next, 1 + is);
  }
  for (let ir = 1; ir < rings; ir++) {
    const r0 = 1 + (ir - 1) * sectors;
    const r1 = 1 + ir * sectors;
    for (let is = 0; is < sectors; is++) {
      const next = (is + 1) % sectors;
      const a = r0 + is;
      const b = r0 + next;
      const c = r1 + is;
      const d = r1 + next;
      idx.push(a, b, d, a, d, c);
    }
  }
  const terrainGeo = new THREE.BufferGeometry();
  terrainGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  terrainGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  terrainGeo.setIndex(idx);
  terrainGeo.computeVertexNormals();

  regolithTex.repeat.set(8, 8);
  const patchMat = new THREE.MeshStandardMaterial({
    map: regolithTex,
    bumpMap: regolithTex,
    bumpScale: 0.0000018,
    roughness: 0.98,
    metalness: 0.0,
    color: 0xa2a098,
    transparent: true,
    opacity: 0.94,
  });
  patchMat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <dithering_fragment>',
      `
      float edgeDist = length(vMapUv - vec2(0.5)) * 2.0;
      gl_FragColor.a *= 1.0 - smoothstep(0.68, 1.0, edgeDist);
      #include <dithering_fragment>
      `,
    );
  };
  const terrainMesh = new THREE.Mesh(terrainGeo, patchMat);
  group.add(terrainMesh);

  // Instanced lunar rocks/boulders scattered around Tranquility Base
  const rockGeo = new THREE.DodecahedronGeometry(0.0000009, 0);
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x6f6d66, roughness: 0.95, metalness: 0.02 });
  const rockCount = 55;
  const rocks = new THREE.InstancedMesh(rockGeo, rockMat, rockCount);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < rockCount; i++) {
    const a = rnd() * Math.PI * 2;
    const d = (0.04 + rnd() * 0.55) * radius;
    const rx = Math.cos(a) * d;
    const rz = Math.sin(a) * d;
    dummy.position.set(rx, heightAt(rx, rz), rz);
    dummy.rotation.set(rnd() * Math.PI, rnd() * Math.PI, rnd() * Math.PI);
    const s = 0.4 + rnd() * 1.8;
    dummy.scale.set(s * (0.7 + rnd() * 0.6), s * (0.4 + rnd() * 0.5), s * (0.7 + rnd() * 0.6));
    dummy.updateMatrix();
    rocks.setMatrixAt(i, dummy.matrix);
  }
  rocks.instanceMatrix.needsUpdate = true;
  group.add(rocks);

  return group;
}

export class MoonView {
  constructor(textures) {
    this.group = new THREE.Group();
    this.sharedUniforms = {
      moonNormal: { value: textures.moonNormal },
      moonHeight: { value: textures.moonHeight },
      sunDir: { value: new THREE.Vector3(-1, 0, 0) },
      earthDir: { value: new THREE.Vector3(1, 0, 0) },
      hasNormal: { value: textures.moonNormal ? 1 : 0 },
      hasHeight: { value: textures.moonHeight ? 1 : 0 },
      dispScale: { value: 0.0085 },
      siteBias: { value: MOON_SITE_HEIGHT_NORM },
      detailFade: { value: 0.0 },
      uCamDirLocal: { value: new THREE.Vector3(0, 0, 1) },
      uFadeInner: { value: 0.72 },
      uFadeOuter: { value: 0.45 },
    };

    const makeMoonMat = (albedoTex, isTile = false) => new THREE.ShaderMaterial({
      uniforms: {
        ...this.sharedUniforms,
        albedoMap: { value: albedoTex },
        uTileOpacity: { value: isTile ? 0.0 : 1.0 },
      },
      vertexShader: `
        #include <common>
        #include <logdepthbuf_pars_vertex>
        uniform sampler2D moonHeight;
        uniform float hasHeight;
        uniform float dispScale;
        uniform float siteBias;
        ${isTile ? 'attribute vec2 uvGlobal;' : ''}
        varying vec2 vUv;
        varying vec2 vUvGlobal;
        varying vec3 vNormalW;
        varying vec3 vNormalL;
        varying vec3 vTangentW;
        varying vec3 vBitangentW;
        varying vec3 vPosW;
        void main(){
          vUv = uv;
          vUvGlobal = ${isTile ? 'uvGlobal' : 'uv'};
          vNormalL = normalize(normal);
          vec3 displaced = position;
          if (hasHeight > 0.5) {
            float h = texture2D(moonHeight, vUvGlobal).r;
            displaced += vNormalL * ((h - siteBias) * dispScale);
          }
          vNormalW = normalize(mat3(modelMatrix) * normal);
          vec3 upRefL = abs(vNormalL.y) < 0.999 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
          vec3 tLoc = normalize(cross(upRefL, vNormalL));
          vec3 bLoc = cross(vNormalL, tLoc);
          vTangentW = normalize(mat3(modelMatrix) * tLoc);
          vBitangentW = normalize(mat3(modelMatrix) * bLoc);
          vec4 world = modelMatrix * vec4(displaced, 1.0);
          vPosW = world.xyz;
          gl_Position = projectionMatrix * viewMatrix * world;
          #include <logdepthbuf_vertex>
        }
      `,
      fragmentShader: `
        #include <logdepthbuf_pars_fragment>
        uniform sampler2D albedoMap;
        uniform sampler2D moonNormal;
        uniform vec3 sunDir;
        uniform vec3 earthDir;
        uniform float hasNormal;
        uniform float detailFade;
        uniform float uTileOpacity;
        uniform vec3 uCamDirLocal;
        uniform float uFadeInner;
        uniform float uFadeOuter;
        varying vec2 vUv;
        varying vec2 vUvGlobal;
        varying vec3 vNormalW;
        varying vec3 vNormalL;
        varying vec3 vTangentW;
        varying vec3 vBitangentW;
        varying vec3 vPosW;

        float hash2(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float noise2(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(hash2(i), hash2(i + vec2(1.0, 0.0)), u.x),
            mix(hash2(i + vec2(0.0, 1.0)), hash2(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }

        void main(){
          vec3 Nloc = normalize(vNormalL);
          vec3 Ngeom = normalize(vNormalW);
          vec3 Tw = normalize(vTangentW);
          vec3 Bw = normalize(vBitangentW);
          vec3 N = Ngeom;
          if (hasNormal > 0.5) {
            vec3 mapN = texture2D(moonNormal, vUvGlobal).xyz * 2.0 - 1.0;
            mapN.xy *= 1.15;
            N = normalize(Tw * mapN.x + Bw * mapN.y + Ngeom * mapN.z);
          }
          // Multi-scale procedural micro-regolith detail near surface
          if (detailFade > 0.01) {
            vec2 p1 = vUvGlobal * vec2(18000.0, 9000.0);
            float e = 0.25;
            float gx = noise2(p1 + vec2(e, 0.0)) - noise2(p1 - vec2(e, 0.0));
            float gy = noise2(p1 + vec2(0.0, e)) - noise2(p1 - vec2(0.0, e));
            N = normalize(N - (Tw * gx + Bw * gy) * detailFade * 0.45);
          }

          vec3 V = normalize(cameraPosition - vPosW);
          float ndlGeom = dot(Ngeom, sunDir);
          float ndl = max(dot(N, sunDir), 0.0);
          float ndv = max(dot(N, V), 0.05);

          // Lommel-Seeliger + Lambert hybrid for authentic lunar regolith photometry
          float ls = (2.0 * ndl) / max(ndl + ndv, 0.08);
          float shadow = smoothstep(-0.03, 0.04, ndlGeom);
          float illum = mix(ndl, ls * 0.72, 0.55) * shadow;

          vec3 albedo = texture2D(albedoMap, vUv).rgb${isTile ? ' * vec3(1.06, 1.05, 1.03)' : ''};
          float earthshine = max(dot(N, earthDir), 0.0) * 0.035;
          vec3 col = albedo * (0.008 + 1.25 * illum) + albedo * vec3(0.55, 0.72, 1.0) * earthshine;

          gl_FragColor = vec4(col, ${isTile ? 'uTileOpacity' : '1.0'});
          #include <logdepthbuf_fragment>
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });

    this.material = makeMoonMat(textures.moon, false);
    this.mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 256, 192), this.material);
    this.group.add(this.mesh);
    this.terminatorMat = null;

    // Landing site ring + beacon
    this.siteGroup = new THREE.Group();
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xffc766, transparent: true, opacity: 0.75,
      side: THREE.DoubleSide, depthWrite: false, toneMapped: false,
    });
    this.siteRing = new THREE.Mesh(new THREE.RingGeometry(0.000004, 0.000006, 64), ringMat);
    this.siteRing.rotation.x = -Math.PI / 2;
    this.siteGroup.add(this.siteRing);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.0000005, 0.0000005, 0.0000016, 8),
      new THREE.MeshBasicMaterial({ color: 0xffd37a, toneMapped: false }));
    pole.position.y = 0.0000008;
    this.siteGroup.add(pole);
    this.siteBeacon = new THREE.Sprite(new THREE.SpriteMaterial({
      map: createGlowTexture('rgba(255,240,190,1)', 'rgba(255,140,20,0)'),
      color: 0xffc766, transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, toneMapped: false,
    }));
    this.siteBeacon.scale.setScalar(0.000005);
    this.siteBeacon.position.y = 0.0000018;
    this.siteGroup.add(this.siteBeacon);
    this.siteGroup.position.copy(MOON_SITE_LOCAL_GLOBAL).multiplyScalar(1.0000001);
    this.group.add(this.siteGroup);

    // 3D cratered Tranquility Base local terrain
    const rt = createRegolithTexture();
    this.patch = createTranquilityTerrain(rt);
    this.patch.position.set(0, 0.0000001, 0);
    this.siteGroup.add(this.patch);
    this.patch.visible = false;
    this.craters = [];

    this.tileOverlay = new SphericalTileOverlay({
      mode: 'moon',
      createMaterial: (tex) => makeMoonMat(tex, true),
    });
    this.group.add(this.tileOverlay.group);
  }

  update(frame, radius, cameraDistance, opts = {}) {
    this.group.scale.setScalar(radius);
    this.group.quaternion.copy(frame.moonQuat);
    this.sharedUniforms.sunDir.value.copy(frame.moonSunDir);
    if (frame.moonEarthDir) this.sharedUniforms.earthDir.value.copy(frame.moonEarthDir);

    const alt = Math.max(0, cameraDistance - radius);
    const detailFade = 1 - Math.min(1, Math.max(0, (alt / Math.max(radius, 1) - 0.01) / 0.35));
    this.sharedUniforms.detailFade.value = detailFade;

    // Orient the local site marker: local direction MOON_SITE_LOCAL.
    const local = frame.lunarSiteLocal;
    this.siteGroup.position.copy(local).multiplyScalar(1.0000001);
    this.siteGroup.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), local.clone().normalize());
    this.patch.visible = alt < 40000;

    // Adaptive landing-site reticle scaling so it stays readable from orbit
    const markerScale = Math.max(1, Math.min(800, alt / 6000));
    this.siteRing.scale.setScalar(markerScale);
    this.siteBeacon.scale.setScalar(0.000005 * markerScale);

    if (opts.camera) {
      this.tileOverlay.update({
        enabled: opts.liveTiles !== false,
        camera: opts.camera,
        bodyGroup: this.group,
        radius,
        dt: opts.dt || 0.016,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Apollo hardware
// ---------------------------------------------------------------------------

function addRing(group, radius, y, height, mat, seg = 48) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, height, seg, 1, true), mat);
  m.position.y = y;
  group.add(m);
  return m;
}

function makeBell(radius = 1.8, length = 3.2, mat = engineBell) {
  const g = new THREE.Group();
  const bell = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.34, radius, length, 24, 1, true), mat);
  bell.position.y = -length / 2;
  g.add(bell);
  const throat = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.34, radius * 0.42, 0.4, 16), darkMetal());
  throat.position.y = 0.2;
  g.add(throat);
  return g;
}

function addRCS(group, positions, scale = 0.25) {
  for (const p of positions) {
    const q = new THREE.Group();
    for (let i = 0; i < 4; i++) {
      const n = new THREE.Mesh(new THREE.ConeGeometry(0.03 * scale, 0.12 * scale, 6), darkMetal());
      n.rotation.z = Math.PI / 2;
      n.rotation.y = (i / 4) * Math.PI * 2;
      n.position.x = 0.07 * scale;
      q.add(n);
    }
    q.position.copy(p);
    group.add(q);
  }
}

export class SaturnV {
  constructor() {
    this.group = new THREE.Group();
    this.parts = {};
    this.plumes = {};
    const livery = liveryTexture();

    // --- S-IC: 42 m, 10.1 m diameter
    const sic = new THREE.Group();
    const sicBody = new THREE.Mesh(new THREE.CylinderGeometry(5.05, 5.05, 42, 48, 1, true),
      new THREE.MeshStandardMaterial({ map: livery, roughness: 0.55, metalness: 0.1, color: 0xf3f0e4 }));
    sicBody.position.y = 21;
    sic.add(sicBody);
    const baseRing = new THREE.Mesh(new THREE.CylinderGeometry(5.05, 5.05, 1.5, 48), black());
    baseRing.position.y = 0.5;
    sic.add(baseRing);
    const band = new THREE.Mesh(new THREE.CylinderGeometry(5.06, 5.06, 1.2, 48, 1, true), black());
    band.position.y = 40;
    sic.add(band);
    // fins
    for (let i = 0; i < 4; i++) {
      const fin = new THREE.Mesh(new THREE.BoxGeometry(0.35, 6.5, 3.2), black());
      fin.position.set(0, 4.6, 5.1);
      fin.rotation.y = i * Math.PI / 2;
      // shift outward in the fin direction
      const dir = new THREE.Vector3(0, 0, 1).applyAxisAngle(new THREE.Vector3(0, 1, 0), i * Math.PI / 2);
      fin.position.set(dir.x * 5.6, 7.0, dir.z * 5.6);
      fin.rotation.set(0, i * Math.PI / 2, 0);
      sic.add(fin);
    }
    // five F-1 engines
    const enginePositions = [
      [0, 0], [2.6, 0], [-2.6, 0], [0, 2.6], [0, -2.6],
    ];
    for (const [x, z] of enginePositions) {
      const bell = makeBell(1.6, 3.4);
      bell.position.set(x, -0.1, z);
      sic.add(bell);
    }
    this.plumes.ic = new Plume({ radius: 4.8, length: 68, color: 0xff9b38, smoke: true, light: true });
    this.plumes.ic.group.position.set(0, -2.8, 0);
    sic.add(this.plumes.ic.group);
    // S-IC/S-II interstage drops with S-IC so S-II's 5 J-2 engines are cleanly exposed after staging
    const interstage = new THREE.Mesh(new THREE.CylinderGeometry(5.05, 5.05, 5.5, 48, 1, true), black());
    interstage.position.y = 45.3;
    sic.add(interstage);
    this.parts.sIC = sic;
    this.group.add(sic);

    // --- S-II: 24.8 m, 10.1 m; starts at y=47.5
    const s2Base = 47.5;
    const sii = new THREE.Group();
    const siiBody = new THREE.Mesh(new THREE.CylinderGeometry(5.05, 5.05, 24.8, 48, 1, true),
      new THREE.MeshStandardMaterial({ map: livery, roughness: 0.55, metalness: 0.1, color: 0xf3f0e4 }));
    siiBody.position.y = s2Base + 12.4;
    sii.add(siiBody);
    const s2band = new THREE.Mesh(new THREE.CylinderGeometry(5.06, 5.06, 1.0, 48, 1, true), black());
    s2band.position.y = s2Base + 23.8;
    sii.add(s2band);
    for (let i = 0; i < 4; i++) {
      const eng = makeBell(1.2, 2.4);
      const a = i * Math.PI / 2 + Math.PI / 4;
      eng.position.set(Math.cos(a) * 2.3, s2Base + 0.3, Math.sin(a) * 2.3);
      sii.add(eng);
    }
    const s2Center = makeBell(1.2, 2.4);
    s2Center.position.set(0, s2Base + 0.3, 0);
    sii.add(s2Center);
    this.plumes.sii = new Plume({ radius: 3.6, length: 42, color: 0xffb85c });
    this.plumes.sii.group.position.set(0, s2Base - 1.8, 0);
    sii.add(this.plumes.sii.group);
    // S-II/S-IVB interstage frustum drops with S-II so S-IVB's J-2 engine is cleanly exposed
    const adapter = new THREE.Mesh(new THREE.CylinderGeometry(3.3, 5.05, 6.0, 40, 1, true), white());
    adapter.position.y = 75.5;
    sii.add(adapter);
    this.parts.sII = sii;
    this.group.add(sii);

    // --- S-IVB: 17.8 m, 6.6 m; starts at y=78.5
    const s4Base = 78.5;
    const sivb = new THREE.Group();
    const s4Body = new THREE.Mesh(new THREE.CylinderGeometry(3.3, 3.3, 17.8, 40, 1, true),
      new THREE.MeshStandardMaterial({ map: livery, roughness: 0.55, metalness: 0.1, color: 0xf3f0e4 }));
    s4Body.position.y = s4Base + 8.9;
    sivb.add(s4Body);
    const s4band = new THREE.Mesh(new THREE.CylinderGeometry(3.31, 3.31, 0.9, 40, 1, true), black());
    s4band.position.y = s4Base + 17.0;
    sivb.add(s4band);
    const j2 = makeBell(1.3, 3.0);
    j2.position.y = s4Base + 0.1;
    sivb.add(j2);
    this.plumes.sivb = new Plume({ radius: 2.6, length: 30, color: 0x9ad4ff });
    this.plumes.sivb.group.position.set(0, s4Base - 1.5, 0);
    sivb.add(this.plumes.sivb.group);
    this.parts.sIVB = sivb;
    this.group.add(sivb);

    // --- SLA / LM shroud
    const slaBase = 96.3;
    const sla = new THREE.Group();
    const cone = new THREE.Mesh(new THREE.CylinderGeometry(2.0, 3.3, 7.6, 8, 1, true), white());
    cone.position.y = slaBase + 3.8;
    sla.add(cone);
    const slaTop = new THREE.Mesh(new THREE.CylinderGeometry(2.0, 2.0, 0.15, 8), silver());
    slaTop.position.y = slaBase + 7.6;
    sla.add(slaTop);
    this.parts.sla = sla;
    this.group.add(sla);

    // --- CSM on top
    this.csm = new CSM(false);
    this.csm.group.position.y = slaBase + 7.6;
    this.group.add(this.csm.group);
    this.parts.csm = this.csm.group;

    // --- Launch escape tower
    const les = new THREE.Group();
    const towerMat = new THREE.MeshStandardMaterial({ color: 0x4b4f52, roughness: 0.6, metalness: 0.4 });
    for (let i = 0; i < 4; i++) {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 8.5, 6), towerMat);
      const a = i * Math.PI / 2 + Math.PI / 4;
      leg.position.set(Math.cos(a) * 1.1, 4.25, Math.sin(a) * 1.1);
      les.add(leg);
    }
    for (let i = 0; i < 4; i++) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(1.1, 0.035, 4, 16), towerMat);
      ring.rotation.x = Math.PI / 2;
      ring.position.y = 1.5 + i * 2.0;
      les.add(ring);
    }
    const escapeMotor = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.5, 2.4, 12), white());
    escapeMotor.position.y = 9.4;
    les.add(escapeMotor);
    const escapeCone = new THREE.Mesh(new THREE.ConeGeometry(0.35, 1.8, 12), black());
    escapeCone.position.y = 11.4;
    les.add(escapeCone);
    les.position.y = slaBase + 7.6 + 11.9;
    this.parts.les = les;
    this.group.add(les);

    this.group.visible = true;
    this.height = 120;
    this.centerY = 60;
  }

  setVisible(parts) {
    this.parts.sIC.visible = !!parts.sIC;
    this.parts.sII.visible = !!parts.sII;
    this.parts.sIVB.visible = !!parts.sIVB;
    this.parts.les.visible = !!parts.les;
    this.parts.sla.visible = !!parts.sIC || !!parts.sII || !!parts.sIVB;
    this.parts.csm.visible = true;
  }

  setThrottle(stage, v, dt) {
    this.plumes.ic.setThrottle(stage === 0 ? v : 0, dt);
    this.plumes.sii.setThrottle(stage === 1 ? v : 0, dt);
    this.plumes.sivb.setThrottle(stage === 2 ? v : 0, dt);
  }
}

export class CSM {
  constructor(withDockingAdapter = true) {
    this.group = new THREE.Group();
    this.sm = new THREE.Group();
    // Service module: 7.5 m long, 3.9 m diameter
    const smBody = new THREE.Mesh(new THREE.CylinderGeometry(1.95, 1.95, 7.5, 40, 1, true),
      new THREE.MeshStandardMaterial({ color: 0xb7bcc0, roughness: 0.42, metalness: 0.65 }));
    smBody.position.y = 3.75;
    this.sm.add(smBody);
    const smBand = new THREE.Mesh(new THREE.CylinderGeometry(1.96, 1.96, 0.5, 40, 1, true), darkMetal());
    smBand.position.y = 7.2;
    this.sm.add(smBand);
    // panels / radiator stripes
    for (let i = 0; i < 4; i++) {
      const p = new THREE.Mesh(new THREE.BoxGeometry(0.22, 5.0, 1.2), black());
      const a = i * Math.PI / 2;
      p.position.set(Math.cos(a) * 1.82, 4.1, Math.sin(a) * 1.82);
      p.rotation.y = -a;
      this.sm.add(p);
    }
    const sps = makeBell(1.25, 3.4, darkMetal());
    sps.position.y = 0.1;
    this.sm.add(sps);
    this.spsPlume = new Plume({ radius: 1.8, length: 18, color: 0xffa852 });
    this.spsPlume.group.position.y = -2.2;
    this.sm.add(this.spsPlume.group);
    addRCS(this.sm, [
      new THREE.Vector3(1.6, 6.0, 0), new THREE.Vector3(-1.6, 6.0, 0),
      new THREE.Vector3(0, 6.0, 1.6), new THREE.Vector3(0, 6.0, -1.6),
    ], 1.4);
    this.group.add(this.sm);

    // Command module: cone 3.9 m base, 3.5 m tall
    this.cm = new THREE.Group();
    const cmCone = new THREE.Mesh(new THREE.ConeGeometry(1.95, 3.4, 40, 1, false),
      new THREE.MeshStandardMaterial({ color: 0x9da3a7, roughness: 0.35, metalness: 0.65 }));
    cmCone.position.y = 7.5 + 1.7;
    this.cm.add(cmCone);
    const heatShield = new THREE.Mesh(new THREE.CylinderGeometry(1.95, 1.95, 0.35, 40), darkMetal());
    heatShield.position.y = 7.55;
    this.cm.add(heatShield);
    const nose = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.7, 0.8, 20), darkMetal());
    nose.position.y = 11.35;
    this.cm.add(nose);
    if (withDockingAdapter) {
      const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.6, 0.8, 20), silver());
      collar.position.y = 11.9;
      this.cm.add(collar);
    }
    // windows
    for (const x of [-0.42, 0.42]) {
      const w = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.28, 0.04), black());
      w.position.set(x, 9.05, 0.93);
      w.rotation.x = -0.55;
      w.rotation.y = x > 0 ? -0.2 : 0.2;
      this.cm.add(w);
    }
    // RCS/antenna housings
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 - Math.PI / 2;
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.25, 0.2), white());
      box.position.set(Math.cos(a) * 1.9, 8.0, Math.sin(a) * 1.9);
      box.rotation.y = -a;
      this.cm.add(box);
    }
    this.group.add(this.cm);
    this.plume = this.spsPlume;
    this.focusY = 4.8;
  }

  updateSmoke(v, dt) { this.spsPlume.setThrottle(v, dt); }
}

export class LM {
  constructor() {
    this.group = new THREE.Group();
    this.descent = new THREE.Group();
    this.ascent = new THREE.Group();
    this.legs = new THREE.Group();
    const foil = createFoilTexture();
    const goldMat = new THREE.MeshStandardMaterial({
      map: foil, color: 0xd0aa55, roughness: 0.45, metalness: 0.38,
    });

    // Descent stage: octagonal, 2.1 m high, 4.2 m across
    const dBody = new THREE.Mesh(new THREE.CylinderGeometry(2.0, 2.1, 1.8, 8),
      new THREE.MeshStandardMaterial({ color: 0x7f7f77, roughness: 0.78, metalness: 0.18 }));
    dBody.position.y = 1.8;
    this.descent.add(dBody);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2;
      const panel = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 0.08), goldMat);
      panel.position.set(Math.cos(a) * 1.98, 1.82, Math.sin(a) * 1.98);
      panel.rotation.y = -a + Math.PI / 2;
      this.descent.add(panel);
    }
    const deck = new THREE.Mesh(new THREE.CylinderGeometry(1.85, 1.85, 0.12, 8), white());
    deck.position.y = 2.7;
    this.descent.add(deck);
    const dEngine = makeBell(0.8, 1.5, darkMetal());
    dEngine.position.y = 0.5;
    this.descent.add(dEngine);
    this.descentPlume = new Plume({ radius: 1.4, length: 12, color: 0xffbf62 });
    this.descentPlume.group.position.y = 0.1;
    this.descent.add(this.descentPlume.group);

    // Landing legs
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      const leg = new THREE.Group();
      const strut = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 2.35, 8), silver());
      strut.position.set(0.55, 0.95, 0);
      strut.rotation.z = -0.62;
      leg.add(strut);
      const brace = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 1.5, 6), silver());
      brace.position.set(0.42, 0.45, 0);
      brace.rotation.z = 1.15;
      leg.add(brace);
      const foot = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 0.08, 16), silver());
      foot.position.set(1.18, -0.05, 0);
      leg.add(foot);
      leg.position.set(Math.cos(a) * 1.75, 0.12, Math.sin(a) * 1.75);
      leg.rotation.y = -a;
      this.legs.add(leg);
    }
    this.descent.add(this.legs);

    // Ascent stage: faceted cabin, ~3 m tall
    const aBody = new THREE.Mesh(new THREE.CylinderGeometry(1.35, 1.75, 1.8, 8),
      new THREE.MeshStandardMaterial({ color: 0x96948a, roughness: 0.68, metalness: 0.22 }));
    aBody.position.y = 3.8;
    this.ascent.add(aBody);
    const aTop = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 1.3, 0.7, 8), silver());
    aTop.position.y = 4.95;
    this.ascent.add(aTop);
    const front = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.65, 0.08), black());
    front.position.set(0, 4.0, 1.55);
    front.rotation.x = 0.08;
    this.ascent.add(front);
    for (const x of [-0.34, 0.34]) {
      const win = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.16, 0.03),
        new THREE.MeshBasicMaterial({ color: 0x10222a }));
      win.position.set(x, 4.04, 1.59);
      this.ascent.add(win);
    }
    // docking port on top
    const dock = new THREE.Mesh(new THREE.CylinderGeometry(0.43, 0.5, 0.4, 16), darkMetal());
    dock.position.y = 5.5;
    this.ascent.add(dock);
    // antennas
    for (const [x, z] of [[0.9, 0.4], [-0.9, -0.2]]) {
      const boom = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.9, 5), white());
      boom.position.set(x, 4.8, z);
      boom.rotation.z = 0.7;
      this.ascent.add(boom);
      const dish = new THREE.Mesh(new THREE.SphereGeometry(0.3, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), white());
      dish.position.set(x + 0.28, 5.2, z);
      dish.rotation.x = Math.PI / 2;
      this.ascent.add(dish);
    }
    const aEngine = makeBell(0.55, 1.0, darkMetal());
    aEngine.position.y = 2.9;
    this.ascent.add(aEngine);
    this.ascentPlume = new Plume({ radius: 1.0, length: 8, color: 0xffc56a });
    this.ascentPlume.group.position.y = 2.85;
    this.ascent.add(this.ascentPlume.group);

    this.group.add(this.descent);
    this.group.add(this.ascent);
    this.group.visible = true;
    this.height = 6.2;
    this.focusY = 3.2;
    this.legsOffset = 0;
  }

  setMode(mode) {
    this.descent.visible = ['full', 'surface', 'descentOnly'].includes(mode);
    this.ascent.visible = ['full', 'surface', 'ascentOnly'].includes(mode);
    this.mode = mode;
  }

  setThrottle(descentV, ascentV, dt) {
    this.descentPlume.setThrottle(descentV, dt);
    this.ascentPlume.setThrottle(ascentV, dt);
  }
}

export class Capsule {
  constructor() {
    this.group = new THREE.Group();
    const cone = new THREE.Mesh(new THREE.ConeGeometry(1.95, 3.4, 40, 1, false),
      new THREE.MeshStandardMaterial({ color: 0x8e969b, roughness: 0.4, metalness: 0.7 }));
    cone.position.y = 1.7;
    this.group.add(cone);
    const shield = new THREE.Mesh(new THREE.CylinderGeometry(1.95, 1.95, 0.35, 40), darkMetal());
    shield.position.y = 0.1;
    this.group.add(shield);
    const nose = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.65, 0.6, 16), darkMetal());
    nose.position.y = 3.6;
    this.group.add(nose);
    // parachutes
    this.chute = new THREE.Group();
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3;
      const canopy = new THREE.Mesh(
        new THREE.SphereGeometry(2.2, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2.5),
        new THREE.MeshStandardMaterial({ color: 0xe8e6de, roughness: 0.9, side: THREE.DoubleSide }),
      );
      canopy.scale.y = 0.55;
      canopy.position.set(Math.cos(a) * 4.2, 9 + (i % 2) * 0.8, Math.sin(a) * 4.2);
      const lineGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 3.9, 0), canopy.position.clone(),
      ]);
      this.chute.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: 0xd8d4c8, transparent: true, opacity: 0.8 })));
      this.chute.add(canopy);
    }
    this.chute.visible = false;
    this.group.add(this.chute);
    this.plasma = createReentryPlasma();
    this.group.add(this.plasma.group);
    this.focusY = 2;
  }
  setParachute(v) { this.chute.visible = v; }
  setPlasma(v, dt) { this.plasma.update(v, dt); }
}

function createReentryPlasma() {
  const group = new THREE.Group();
  const mat = new THREE.ShaderMaterial({
    vertexShader: plumeVert,
    fragmentShader: `
      #include <logdepthbuf_pars_fragment>
      uniform float uTime; uniform float uIntensity; varying vec2 vUv;
      void main(){
        float edge = smoothstep(0.0,0.22,vUv.x) * smoothstep(1.0,0.78,vUv.x);
        float band = smoothstep(0.0,0.22,vUv.y) * (1.0-smoothstep(0.62,1.0,vUv.y));
        float ripple = 0.78 + 0.22*sin(vUv.x*18.0 + vUv.y*12.0 - uTime*3.0);
        vec3 col = mix(vec3(1.0,0.16,0.01), vec3(1.0,0.82,0.5), smoothstep(0.0,0.75,vUv.y));
        gl_FragColor=vec4(col, band*edge*uIntensity*0.42*ripple);
        #include <logdepthbuf_fragment>
      }
    `,
    uniforms: { uTime: { value: 0 }, uIntensity: { value: 0 } },
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
  });
  const cone = new THREE.Mesh(new THREE.ConeGeometry(3.4, 13, 24, 1, true), mat);
  cone.position.y = -6.5;
  group.add(cone);
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: createGlowTexture('rgba(255,240,200,1)', 'rgba(255,60,0,0)'),
    color: 0xff8a3c, transparent: true, blending: THREE.AdditiveBlending,
    depthWrite: false, opacity: 0,
  }));
  glow.scale.setScalar(9);
  group.add(glow);
  return {
    group,
    update(v, dt) {
      mat.uniforms.uIntensity.value = v;
      mat.uniforms.uTime.value += dt;
      glow.material.opacity = v * 0.55;
      group.visible = v > 0.01;
      glow.scale.setScalar(5 + v * 4 + Math.random() * 1.5);
    },
  };
}

// ---------------------------------------------------------------------------
// Site / effects
// ---------------------------------------------------------------------------

export function createFlag() {
  const g = new THREE.Group();
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 2.2, 8), silver());
  pole.position.y = 1.1;
  g.add(pole);
  const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 1.4, 8), silver());
  bar.rotation.z = Math.PI / 2;
  bar.position.set(0.7, 2.1, 0);
  g.add(bar);
  const flag = new THREE.Mesh(new THREE.PlaneGeometry(1.35, 0.85, 16, 8), new THREE.MeshStandardMaterial({
    color: 0xdedbd0, roughness: 0.9, side: THREE.DoubleSide,
  }));
  flag.position.set(0.7, 1.7, 0);
  // tiny stripes
  const stripe = new THREE.Mesh(new THREE.PlaneGeometry(1.35, 0.16), new THREE.MeshBasicMaterial({ color: 0xb2382f }));
  stripe.position.set(0.7, 1.32, 0.001);
  g.add(flag); g.add(stripe);
  g.visible = false;
  return g;
}

export function createSplashRings() {
  const g = new THREE.Group();
  for (let i = 0; i < 4; i++) {
    const r = new THREE.Mesh(new THREE.RingGeometry(0.7 + i * 0.7, 1.1 + i * 0.7, 64),
      new THREE.MeshBasicMaterial({
        color: 0xcfe8ee, transparent: true, opacity: 0.32 - i * 0.06,
        side: THREE.DoubleSide, depthWrite: false,
      }));
    r.rotation.x = -Math.PI / 2;
    g.add(r);
  }
  g.visible = false;
  return g;
}

export function createLaunchPad() {
  const g = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial({ color: 0xffc766, transparent: true, opacity: 0.85, toneMapped: false });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.0035, 0.006, 48), mat);
  ring.rotation.x = -Math.PI / 2;
  g.add(ring);
  const dot = new THREE.Mesh(new THREE.CircleGeometry(0.0015, 16), mat);
  dot.rotation.x = -Math.PI / 2;
  g.add(dot);
  return g;
}

export function createDust() {
  const rnd = seededRandom(11);
  const count = 180;
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const a = rnd() * Math.PI * 2;
    const r = rnd() * 5;
    positions[i * 3] = Math.cos(a) * r;
    positions[i * 3 + 1] = rnd() * 3;
    positions[i * 3 + 2] = Math.sin(a) * r;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const mat = new THREE.PointsMaterial({
    color: 0x9d968a, size: 0.45, transparent: true, opacity: 0,
    depthWrite: false, sizeAttenuation: true,
  });
  const pts = new THREE.Points(geo, mat);
  pts.visible = false;
  let life = 0;
  return {
    object: pts,
    burst() { life = 1.8; pts.visible = true; mat.opacity = 0.7; },
    update(dt) {
      if (life <= 0) return;
      life -= dt;
      const p = geo.attributes.position;
      for (let i = 0; i < p.count; i++) {
        p.setY(i, p.getY(i) + dt * 0.8);
      }
      p.needsUpdate = true;
      mat.opacity = Math.max(0, life / 1.8) * 0.55;
      if (life <= 0) pts.visible = false;
    },
  };
}

export function createBeacon(color = 0x6fe3ff, size = 2) {
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: createGlowTexture('rgba(255,255,255,1)', 'rgba(0,0,0,0)'),
    color, transparent: true, blending: THREE.AdditiveBlending,
    depthWrite: false, depthTest: true, toneMapped: false,
  }));
  sprite.scale.setScalar(size);
  return sprite;
}


// ---------------------------------------------------------------------------
// Ground complex at the launch site
// ---------------------------------------------------------------------------
export function createLaunchComplex() {
  const g = new THREE.Group();

  // A 16 km local terrain footprint: coastline, scrub and sand. This hides the
  // single cloud-texture texel visible at the launch-pad close-up and gives
  // the camera a horizon to read against.
  const tw = 1024; const tc = document.createElement('canvas'); tc.width = tw; tc.height = tw;
  const tctx = tc.getContext('2d');
  const trnd = (() => { let s = 19690720; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; })();
  // ocean to the east
  const sea = tctx.createLinearGradient(0, 0, tw, 0);
  sea.addColorStop(0, '#516f5a');
  sea.addColorStop(0.52, '#4f6b58');
  sea.addColorStop(0.60, '#54654d');
  sea.addColorStop(0.62, '#7b8a83');
  sea.addColorStop(0.66, '#75857f');
  sea.addColorStop(0.70, '#274b62');
  sea.addColorStop(1, '#18384e');
  tctx.fillStyle = sea; tctx.fillRect(0, 0, tw, tw);
  // land noise
  for (let i = 0; i < 22000; i++) {
    const x = trnd() * tw * 0.66; const y = trnd() * tw;
    const v = 40 + trnd() * 55;
    tctx.fillStyle = `rgba(${v + 22},${v + 30},${v + 10},${0.05 + trnd() * 0.2})`;
    tctx.fillRect(x, y, 1 + trnd() * 5, 1 + trnd() * 5);
  }
  // coastline waviness
  tctx.beginPath();
  for (let y = 0; y <= tw; y += 4) {
    const x = tw * 0.64 + Math.sin(y * 0.013) * 18 + Math.sin(y * 0.041) * 7;
    if (y === 0) tctx.moveTo(x, y); else tctx.lineTo(x, y);
  }
  tctx.lineTo(tw, tw); tctx.lineTo(tw, 0); tctx.closePath();
  tctx.fillStyle = '#1b3d52'; tctx.fill();
  // beach
  tctx.strokeStyle = 'rgba(196,184,146,0.7)'; tctx.lineWidth = 5;
  tctx.beginPath();
  for (let y = 0; y <= tw; y += 4) {
    const x = tw * 0.64 + Math.sin(y * 0.013) * 18 + Math.sin(y * 0.041) * 7;
    if (y === 0) tctx.moveTo(x, y); else tctx.lineTo(x, y);
  }
  tctx.stroke();
  // radial alpha fade
  tctx.globalCompositeOperation = 'destination-in';
  const fade = tctx.createRadialGradient(tw / 2, tw / 2, tw * 0.15, tw / 2, tw / 2, tw * 0.49);
  fade.addColorStop(0, 'rgba(0,0,0,1)');
  fade.addColorStop(0.78, 'rgba(0,0,0,1)');
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  tctx.fillStyle = fade; tctx.fillRect(0, 0, tw, tw);
  tctx.globalCompositeOperation = 'source-over';
  const terrainTex = new THREE.CanvasTexture(tc);
  terrainTex.colorSpace = THREE.SRGBColorSpace;
  terrainTex.anisotropy = 8;
  const terrain = new THREE.Mesh(
    new THREE.CircleGeometry(45000, 96),
    new THREE.MeshStandardMaterial({
      map: terrainTex,
      roughness: 0.98,
      metalness: 0,
      transparent: true,
      alphaTest: 0.02,
      depthWrite: true,
    }),
  );
  terrain.rotation.x = -Math.PI / 2;
  terrain.position.y = -4.2;
  terrain.renderOrder = 0;
  g.userData.terrainDisk = terrain;
  g.add(terrain);
  const concrete = new THREE.MeshStandardMaterial({ color: 0x55564f, roughness: 0.95, metalness: 0.02 });
  const concreteDark = new THREE.MeshStandardMaterial({ color: 0x33352f, roughness: 0.9 });
  const steel = new THREE.MeshStandardMaterial({ color: 0x464c4b, roughness: 0.62, metalness: 0.4 });
  const red = new THREE.MeshStandardMaterial({ color: 0x793229, roughness: 0.7, metalness: 0.15 });
  const warm = new THREE.MeshBasicMaterial({ color: 0xffd18a, toneMapped: false });

  const apron = new THREE.Mesh(new THREE.CylinderGeometry(150, 158, 6, 48), concrete);
  apron.position.y = -3;
  g.add(apron);
  const apron2 = new THREE.Mesh(new THREE.CylinderGeometry(240, 246, 2.4, 48), concreteDark);
  apron2.position.y = -4.5;
  g.add(apron2);

  // Saturn V launch mount
  const mount = new THREE.Mesh(new THREE.CylinderGeometry(17, 22, 8, 8), steel);
  mount.position.y = -1.0;
  g.add(mount);
  const hole = new THREE.Mesh(new THREE.CylinderGeometry(11, 11, 1, 24), new THREE.MeshBasicMaterial({ color: 0x070909 }));
  hole.position.y = 3.1;
  g.add(hole);

  // Flame trench
  const trench = new THREE.Mesh(new THREE.BoxGeometry(120, 2, 16), new THREE.MeshStandardMaterial({ color: 0x181a19, roughness: 1 }));
  trench.position.set(95, -1.2, 0);
  g.add(trench);

  // Service tower
  const tower = new THREE.Group();
  const tx = 58; const tz = 18;
  for (let ix = -1; ix <= 1; ix += 2) {
    for (let iz = -1; iz <= 1; iz += 2) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(1.4, 126, 1.4), steel);
      leg.position.set(tx + ix * 7, 63, tz + iz * 7);
      tower.add(leg);
    }
  }
  for (let y = 8; y < 126; y += 11) {
    const ring = new THREE.Mesh(new THREE.BoxGeometry(15.5, 0.7, 0.7), steel);
    ring.position.set(tx, y, tz - 7);
    tower.add(ring);
    const ring2 = new THREE.Mesh(new THREE.BoxGeometry(15.5, 0.7, 0.7), steel);
    ring2.position.set(tx, y, tz + 7);
    tower.add(ring2);
    const cross = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.7, 14.2), steel);
    cross.position.set(tx - 7, y, tz);
    tower.add(cross);
    const cross2 = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.7, 14.2), steel);
    cross2.position.set(tx + 7, y, tz);
    tower.add(cross2);
  }
  // swing arms
  for (const y of [42, 68, 94]) {
    const arm = new THREE.Mesh(new THREE.BoxGeometry(34, 2.0, 2.4), steel);
    arm.position.set(32, y, tz);
    tower.add(arm);
  }
  const crane = new THREE.Mesh(new THREE.BoxGeometry(30, 2.4, 2.4), red);
  crane.position.set(tx, 132, tz);
  tower.add(crane);
  const cab = new THREE.Mesh(new THREE.BoxGeometry(9, 7, 8), steel);
  cab.position.set(tx + 6, 124, tz);
  tower.add(cab);
  g.add(tower);

  // floodlights
  for (let i = 0; i < 4; i++) {
    const a = i * Math.PI / 2 + Math.PI / 4;
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.55, 38, 6), steel);
    pole.position.set(Math.cos(a) * 190, 19, Math.sin(a) * 190);
    g.add(pole);
    const light = new THREE.Mesh(new THREE.SphereGeometry(1.2, 8, 6), warm);
    light.position.set(Math.cos(a) * 190, 38, Math.sin(a) * 190);
    g.add(light);
  }

  // small blockhouse + service buildings
  const block = new THREE.Mesh(new THREE.BoxGeometry(26, 9, 16), concrete);
  block.position.set(-105, 4.5, 85);
  g.add(block);
  const block2 = new THREE.Mesh(new THREE.BoxGeometry(16, 6, 12), concreteDark);
  block2.position.set(-75, 3, 112);
  g.add(block2);

  // crawlerway strip
  const way = new THREE.Mesh(new THREE.BoxGeometry(42, 0.6, 600), new THREE.MeshStandardMaterial({ color: 0x5f5d55, roughness: 1 }));
  way.position.set(-260, -0.2, 0);
  g.add(way);

  g.visible = false;
  return g;
}
