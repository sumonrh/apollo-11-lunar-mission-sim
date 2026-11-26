// ============================================================================
// tileGlobe.js — Zero-dependency spherical quadtree satellite tile streamer
//
// Streams high-resolution imagery tiles onto Earth and Moon spheres when the
// camera zooms in:
//   • Moon: NASA Moon Trek LRO WAC 303ppd WMTS (equirectangular, zoom 0..8)
//   • Earth: Esri World Imagery (Web Mercator, zoom 2..13) or Google Maps 2D
//            Satellite Tiles when a user supplies a Google Map Tiles API key.
//
// Each tile patch uses exact projection math for its UVs while attaching a
// second attribute `uvGlobal` so it shares the parent body's lighting, normal
// map, LOLA displacement, clouds, ocean specular, and atmospheric scattering.
// ============================================================================

import * as THREE from 'three';

const DEG = Math.PI / 180;
const MAX_MERCATOR_LAT = 85.05112878;

function clamp(x, a, b) {
  return Math.min(b, Math.max(a, x));
}

function tileCenterDir(latDeg, lonDeg) {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  return new THREE.Vector3(
    Math.cos(lat) * Math.cos(lon),
    Math.sin(lat),
    -Math.cos(lat) * Math.sin(lon),
  );
}

function buildTileGeometry({
  projection,
  z,
  col,
  row,
  segments = 12,
  radius = 1.00018,
}) {
  let lonMin;
  let lonMax;
  let mSouth = 0;
  let mNorth = 0;
  let latMin = 0;
  let latMax = 0;

  if (projection === 'equirectangular') {
    const cols = 2 << z;
    const rows = 1 << z;
    lonMin = -180 + (col / cols) * 360;
    lonMax = -180 + ((col + 1) / cols) * 360;
    latMax = 90 - (row / rows) * 180;
    latMin = 90 - ((row + 1) / rows) * 180;
  } else {
    const n = 1 << z;
    lonMin = (col / n) * 360 - 180;
    lonMax = ((col + 1) / n) * 360 - 180;
    mNorth = Math.PI * (1 - (2 * row) / n);
    mSouth = Math.PI * (1 - (2 * (row + 1)) / n);
  }

  const count = (segments + 1) * (segments + 1);
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const uvGlobals = new Float32Array(count * 2);
  const indices = [];

  let ptr = 0;
  let uvPtr = 0;
  for (let iy = 0; iy <= segments; iy++) {
    const t = iy / segments;
    let latDeg;
    if (projection === 'equirectangular') {
      latDeg = latMin + (latMax - latMin) * t;
    } else {
      const m = mSouth + (mNorth - mSouth) * t;
      latDeg = Math.atan(Math.sinh(m)) / DEG;
    }
    const lat = latDeg * DEG;
    const cosLat = Math.cos(lat);
    const sinLat = Math.sin(lat);
    const vGlobal = (latDeg + 90) / 180;

    for (let ix = 0; ix <= segments; ix++) {
      const s = ix / segments;
      const lonDeg = lonMin + (lonMax - lonMin) * s;
      const lon = lonDeg * DEG;
      const nx = cosLat * Math.cos(lon);
      const ny = sinLat;
      const nz = -cosLat * Math.sin(lon);

      positions[ptr] = nx * radius;
      positions[ptr + 1] = ny * radius;
      positions[ptr + 2] = nz * radius;

      normals[ptr] = nx;
      normals[ptr + 1] = ny;
      normals[ptr + 2] = nz;
      ptr += 3;

      uvs[uvPtr] = s;
      uvs[uvPtr + 1] = t;
      uvGlobals[uvPtr] = (lonDeg + 180) / 360;
      uvGlobals[uvPtr + 1] = vGlobal;
      uvPtr += 2;
    }
  }

  const rowStride = segments + 1;
  for (let iy = 0; iy < segments; iy++) {
    for (let ix = 0; ix < segments; ix++) {
      const a = iy * rowStride + ix;
      const b = a + 1;
      const c = a + rowStride;
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setAttribute('uvGlobal', new THREE.BufferAttribute(uvGlobals, 2));
  geo.setIndex(indices);
  return geo;
}

export class SphericalTileOverlay {
  constructor({
    mode,
    createMaterial,
    maxCache = 110,
    maxConcurrent = 6,
  }) {
    this.mode = mode; // 'earth' | 'moon'
    this.projection = mode === 'moon' ? 'equirectangular' : 'mercator';
    this.createMaterial = createMaterial;
    this.maxCache = maxCache;
    this.maxConcurrent = maxConcurrent;

    this.group = new THREE.Group();
    this.group.renderOrder = 1;
    this.tiles = new Map(); // key -> { mesh, mat, geo, tex, status, lastUsed, opacity }
    this.inFlight = 0;
    this.googleKey = '';
    this.googleSession = null;
    this.googleSessionPromise = null;
    this.activeProvider = mode === 'moon' ? 'NASA LRO TREK' : 'ESRI WORLD';
    this.activeZoom = 0;
    this.activeCount = 0;
  }

  setGoogleKey(key) {
    const clean = (key || '').trim();
    if (clean === this.googleKey) return;
    this.googleKey = clean;
    this.googleSession = null;
    this.googleSessionPromise = null;
    this.activeProvider = this.mode === 'moon'
      ? 'NASA LRO TREK'
      : (clean ? 'GOOGLE SATELLITE' : 'ESRI WORLD');
    this.clear();
  }

  async _ensureGoogleSession() {
    if (!this.googleKey) return null;
    if (this.googleSession) return this.googleSession;
    if (this.googleSessionPromise) return this.googleSessionPromise;

    this.googleSessionPromise = fetch(
      `https://tile.googleapis.com/v1/createSession?key=${encodeURIComponent(this.googleKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mapType: 'satellite',
          language: 'en-US',
          region: 'US',
        }),
      },
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        this.googleSession = data?.session || null;
        return this.googleSession;
      })
      .catch(() => null)
      .finally(() => {
        this.googleSessionPromise = null;
      });
    return this.googleSessionPromise;
  }

  _tileUrl(z, col, row) {
    if (this.mode === 'moon') {
      return `https://trek.nasa.gov/tiles/Moon/EQ/LRO_WAC_Mosaic_Global_303ppd_v02/1.0.0/default/default028mm/${z}/${row}/${col}.jpg`;
    }
    if (this.googleKey && this.googleSession) {
      return `https://tile.googleapis.com/v1/2dtiles/${z}/${col}/${row}?session=${encodeURIComponent(this.googleSession)}&key=${encodeURIComponent(this.googleKey)}`;
    }
    // Esri World Imagery: {z}/{y}/{x} where y = row, x = col
    return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${row}/${col}`;
  }

  _desiredZoom(altRatio) {
    // altRatio = (cameraDist - radius) / radius
    if (this.mode === 'moon') {
      if (altRatio > 1.0) return 5;
      if (altRatio > 0.45) return 5;
      if (altRatio > 0.16) return 6;
      if (altRatio > 0.045) return 7;
      return 8;
    }
    if (altRatio > 0.55) return 6;
    if (altRatio > 0.24) return 7;
    if (altRatio > 0.09) return 8;
    if (altRatio > 0.035) return 9;
    if (altRatio > 0.014) return 10;
    if (altRatio > 0.006) return 11;
    return 12;
  }

  _selectVisibleTiles(localCamDir, z, cosHorizon) {
    const out = [];
    const subLat = Math.asin(clamp(localCamDir.y, -1, 1)) / DEG;
    const subLon = -Math.atan2(localCamDir.z, localCamDir.x) / DEG;

    if (this.projection === 'equirectangular') {
      const cols = 2 << z;
      const rows = 1 << z;
      const c0 = Math.floor(((subLon + 180) / 360) * cols);
      const r0 = clamp(Math.floor(((90 - subLat) / 180) * rows), 0, rows - 1);
      const span = z <= 2 ? 4 : 3;

      for (let dr = -span; dr <= span; dr++) {
        const r = r0 + dr;
        if (r < 0 || r >= rows) continue;
        const latCenter = 90 - ((r + 0.5) / rows) * 180;
        const cosScale = Math.max(Math.cos(latCenter * DEG), 0.2);
        const colSpan = Math.min(cols >> 1, Math.ceil(span / cosScale));
        for (let dc = -colSpan; dc <= colSpan; dc++) {
          const c = ((c0 + dc) % cols + cols) % cols;
          const lonCenter = -180 + ((c + 0.5) / cols) * 360;
          const dir = tileCenterDir(latCenter, lonCenter);
          const dot = dir.dot(localCamDir);
          if (dot < cosHorizon - 0.35) continue;
          out.push({ z, col: c, row: r, score: dot });
        }
      }
    } else {
      const n = 1 << z;
      const clampedLat = clamp(subLat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT);
      const latRad = clampedLat * DEG;
      const c0 = clamp(Math.floor(((subLon + 180) / 360) * n), 0, n - 1);
      const r0 = clamp(
        Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n),
        0,
        n - 1,
      );
      const span = 2;
      for (let dr = -span; dr <= span; dr++) {
        const r = r0 + dr;
        if (r < 0 || r >= n) continue;
        const mCenter = Math.PI * (1 - (2 * (r + 0.5)) / n);
        const latCenter = Math.atan(Math.sinh(mCenter)) / DEG;
        const cosScale = Math.max(Math.cos(latCenter * DEG), 0.25);
        const colSpan = Math.min(n >> 1, Math.ceil(span / cosScale));
        for (let dc = -colSpan; dc <= colSpan; dc++) {
          const c = ((c0 + dc) % n + n) % n;
          const lonCenter = -180 + ((c + 0.5) / n) * 360;
          const dir = tileCenterDir(latCenter, lonCenter);
          const dot = dir.dot(localCamDir);
          if (dot < cosHorizon - 0.35) continue;
          out.push({ z, col: c, row: r, score: dot });
        }
      }
    }

    out.sort((a, b) => b.score - a.score);
    return out.slice(0, 24);
  }

  _requestTile({ z, col, row }, now) {
    const key = `${this.mode}:${this.googleKey ? 'g' : 'd'}:${z}/${col}/${row}`;
    const existing = this.tiles.get(key);
    if (existing) {
      existing.lastUsed = now;
      return existing;
    }
    if (this.inFlight >= this.maxConcurrent) return null;

    const url = this._tileUrl(z, col, row);
    const entry = {
      key,
      z,
      status: 'loading',
      lastUsed: now,
      opacity: 0,
      mesh: null,
      mat: null,
      geo: null,
      tex: null,
    };
    this.tiles.set(key, entry);
    this.inFlight++;

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      this.inFlight = Math.max(0, this.inFlight - 1);
      if (!this.tiles.has(key)) return;
      const tex = new THREE.Texture(img);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.anisotropy = 4;
      tex.needsUpdate = true;

      const geo = buildTileGeometry({
        projection: this.projection,
        z,
        col,
        row,
        segments: z <= 4 ? 20 : 16,
        radius: this.mode === 'moon' ? 1.00065 : 1.00035,
      });
      const mat = this.createMaterial(tex);
      mat.transparent = true;
      mat.depthWrite = false;
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -4;
      mat.polygonOffsetUnits = -4;

      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      mesh.renderOrder = 1;
      this.group.add(mesh);

      entry.tex = tex;
      entry.geo = geo;
      entry.mat = mat;
      entry.mesh = mesh;
      entry.status = 'ready';
    };
    img.onerror = () => {
      this.inFlight = Math.max(0, this.inFlight - 1);
      entry.status = 'error';
    };
    img.src = url;
    return entry;
  }

  _evictIfNeeded() {
    if (this.tiles.size <= this.maxCache) return;
    const entries = [...this.tiles.values()]
      .filter((e) => !e.mesh || !e.mesh.visible)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    while (this.tiles.size > this.maxCache && entries.length > 0) {
      const victim = entries.shift();
      this._disposeEntry(victim);
      this.tiles.delete(victim.key);
    }
  }

  _disposeEntry(entry) {
    if (entry.mesh) this.group.remove(entry.mesh);
    if (entry.geo) entry.geo.dispose();
    if (entry.mat) entry.mat.dispose();
    if (entry.tex) entry.tex.dispose();
  }

  clear() {
    for (const entry of this.tiles.values()) {
      this._disposeEntry(entry);
    }
    this.tiles.clear();
    this.activeCount = 0;
  }

  update({
    enabled,
    camera,
    bodyGroup,
    radius,
    dt = 0.016,
  }) {
    if (!enabled || !camera || !bodyGroup) {
      this.group.visible = false;
      this.activeCount = 0;
      return;
    }

    const camDist = camera.position.distanceTo(bodyGroup.position);
    const altRatio = (camDist - radius) / Math.max(radius, 1);
    const maxAltRatio = this.mode === 'moon' ? 1.35 : 0.9;
    if (altRatio > maxAltRatio || altRatio < -0.2) {
      this.group.visible = false;
      this.activeCount = 0;
      return;
    }

    if (this.mode === 'earth' && this.googleKey && !this.googleSession) {
      this._ensureGoogleSession();
    }

    this.group.visible = true;
    const now = performance.now();

    // Camera direction in body-local space
    const camVec = camera.position.clone().sub(bodyGroup.position);
    const invQ = bodyGroup.quaternion.clone().invert();
    const localCamDir = camVec.applyQuaternion(invQ).normalize();
    const cosHorizon = radius / Math.max(camDist, radius * 1.001);

    const z = this._desiredZoom(altRatio);
    this.activeZoom = z;
    const wanted = this._selectVisibleTiles(localCamDir, z, cosHorizon);
    const wantedKeys = new Set();

    const fadeOuter = Math.max(-0.2, cosHorizon - 0.15);
    const fadeInner = Math.min(0.96, fadeOuter + 0.28);

    let visibleCount = 0;
    for (const spec of wanted) {
      const key = `${this.mode}:${this.googleKey ? 'g' : 'd'}:${spec.z}/${spec.col}/${spec.row}`;
      wantedKeys.add(key);
      const entry = this._requestTile(spec, now);
      if (entry && entry.status === 'ready' && entry.mesh) {
        entry.mesh.visible = true;
        entry.opacity = Math.min(1, entry.opacity + dt * 5.0);
        if (entry.mat.uniforms?.uTileOpacity) {
          entry.mat.uniforms.uTileOpacity.value = entry.opacity;
        }
        if (entry.mat.uniforms?.uCamDirLocal) {
          entry.mat.uniforms.uCamDirLocal.value.copy(localCamDir);
          entry.mat.uniforms.uFadeInner.value = fadeInner;
          entry.mat.uniforms.uFadeOuter.value = fadeOuter;
        }
        visibleCount++;
      }
    }

    for (const [key, entry] of this.tiles.entries()) {
      if (!wantedKeys.has(key) && entry.mesh) {
        entry.mesh.visible = false;
      }
    }

    this.activeCount = visibleCount;
    this._evictIfNeeded();
  }
}
