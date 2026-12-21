// ============================================================================
// tileGlobe.js — Full-globe Spherical Quadtree LOD satellite tile streamer
//
// Streams high-resolution imagery tiles uniformly across the ENTIRE visible
// globe/frustum with atomic parent-to-4-children promotion (zero holes, zero
// partial middle-only tile patches):
//   • Moon: NASA Moon Trek LRO WAC 303ppd WMTS (equirectangular, zoom 1..8)
//   • Earth: Esri World Imagery (Web Mercator, zoom 2..12) or Google Maps 2D
//            Satellite Tiles when a user supplies a Google Map Tiles API key.
// ============================================================================

import * as THREE from 'three';

const DEG = Math.PI / 180;

function clamp(x, a, b) {
  return Math.min(b, Math.max(a, x));
}

function latLonUnit(latDeg, lonDeg) {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  return new THREE.Vector3(
    Math.cos(lat) * Math.cos(lon),
    Math.sin(lat),
    -Math.cos(lat) * Math.sin(lon),
  );
}

function tileBounds(projection, z, col, row) {
  let lonMin;
  let lonMax;
  let latMin;
  let latMax;
  let mSouth = 0;
  let mNorth = 0;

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
    latMax = Math.atan(Math.sinh(mNorth)) / DEG;
    latMin = Math.atan(Math.sinh(mSouth)) / DEG;
  }

  const latMid = (latMin + latMax) * 0.5;
  const lonMid = (lonMin + lonMax) * 0.5;
  const centerL = latLonUnit(latMid, lonMid);

  const samples = [
    latLonUnit(latMin, lonMin),
    latLonUnit(latMin, lonMax),
    latLonUnit(latMax, lonMin),
    latLonUnit(latMax, lonMax),
    latLonUnit(latMid, lonMin),
    latLonUnit(latMid, lonMax),
    latLonUnit(latMin, lonMid),
    latLonUnit(latMax, lonMid),
  ];

  let maxDist = 0;
  let minDot = 1;
  for (const p of samples) {
    const d = centerL.distanceTo(p);
    if (d > maxDist) maxDist = d;
    const dot = clamp(centerL.dot(p), -1, 1);
    if (dot < minDot) minDot = dot;
  }

  const angRadius = Math.acos(minDot);
  const arcL = Math.max(
    (latMax - latMin) * DEG,
    (lonMax - lonMin) * DEG * Math.max(Math.cos(latMid * DEG), 0.2),
  );

  return {
    lonMin, lonMax, latMin, latMax, mSouth, mNorth,
    centerL,
    boundR: maxDist + 0.015,
    angRadius,
    arcL,
  };
}

function buildTileGeometry({
  projection,
  bounds,
  segments = 16,
  radius = 1.0003,
}) {
  const { lonMin, lonMax, latMin, latMax, mSouth, mNorth } = bounds;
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
    maxCache = 260,
    maxConcurrent = 12,
  }) {
    this.mode = mode; // 'earth' | 'moon'
    this.projection = mode === 'moon' ? 'equirectangular' : 'mercator';
    this.minZoom = mode === 'moon' ? 1 : 2;
    this.maxZoom = mode === 'moon' ? 8 : 11;
    this.createMaterial = createMaterial;
    this.maxCache = maxCache;
    this.maxConcurrent = maxConcurrent;

    this.group = new THREE.Group();
    this.tiles = new Map(); // key -> node
    this.boundsCache = new Map();
    this.inFlight = 0;
    this.googleKey = '';
    this.googleSession = null;
    this.googleSessionPromise = null;
    this.activeProvider = mode === 'moon' ? 'NASA LRO TREK' : 'ESRI WORLD';
    this.activeZoom = this.minZoom;
    this.activeCount = 0;

    this._frustum = new THREE.Frustum();
    this._projScreenMatrix = new THREE.Matrix4();
    this._tmpSphere = new THREE.Sphere();
    this._tmpVec = new THREE.Vector3();
    this._tmpInvQ = new THREE.Quaternion();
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

  _tileKey(z, col, row) {
    return `${this.mode}:${this.googleKey ? 'g' : 'd'}:${z}/${col}/${row}`;
  }

  _getBounds(z, col, row) {
    const k = `${z}/${col}/${row}`;
    let b = this.boundsCache.get(k);
    if (!b) {
      b = tileBounds(this.projection, z, col, row);
      this.boundsCache.set(k, b);
    }
    return b;
  }

  _tileUrl(z, col, row) {
    if (this.mode === 'moon') {
      return `https://trek.nasa.gov/tiles/Moon/EQ/LRO_WAC_Mosaic_Global_303ppd_v02/1.0.0/default/default028mm/${z}/${row}/${col}.jpg`;
    }
    if (this.googleKey && this.googleSession) {
      return `https://tile.googleapis.com/v1/2dtiles/${z}/${col}/${row}?session=${encodeURIComponent(this.googleSession)}&key=${encodeURIComponent(this.googleKey)}`;
    }
    return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${row}/${col}`;
  }

  _startLoad(z, col, row, bounds, now) {
    const key = this._tileKey(z, col, row);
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
      col,
      row,
      bounds,
      status: 'loading',
      lastUsed: now,
      opacity: z === this.minZoom ? 0 : 1,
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
        bounds,
        segments: z <= 3 ? 20 : 16,
        radius: this.mode === 'moon' ? 1.0002 : 1.000001,
      });
      const mat = this.createMaterial(tex);
      mat.transparent = true;
      mat.depthWrite = false;
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -2;
      mat.polygonOffsetUnits = -2;
      if (mat.uniforms?.uTileOpacity) {
        mat.uniforms.uTileOpacity.value = entry.opacity;
      }

      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      mesh.visible = false;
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

  _evictIfNeeded(visibleSet) {
    if (this.tiles.size <= this.maxCache) return;
    const candidates = [];
    for (const entry of this.tiles.values()) {
      if (visibleSet.has(entry.key) || entry.z === this.minZoom || entry.status === 'loading') continue;
      candidates.push(entry);
    }
    candidates.sort((a, b) => a.lastUsed - b.lastUsed);
    while (this.tiles.size > this.maxCache && candidates.length > 0) {
      const victim = candidates.shift();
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

  _isVisible(bounds, camDirL, horizonAngle, bodyGroup, radius) {
    // 1. Horizon / hemisphere visibility test
    const maxAngle = Math.min(Math.PI, horizonAngle + bounds.angRadius + 0.12);
    if (bounds.centerL.dot(camDirL) < Math.cos(maxAngle)) return false;

    // 2. Camera frustum test in world space
    this._tmpVec.copy(bounds.centerL).multiplyScalar(radius).applyQuaternion(bodyGroup.quaternion).add(bodyGroup.position);
    this._tmpSphere.center.copy(this._tmpVec);
    this._tmpSphere.radius = bounds.boundR * radius;
    return this._frustum.intersectsSphere(this._tmpSphere);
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

    const camVec = camera.position.clone().sub(bodyGroup.position);
    const camDist = camVec.length();
    const altRatio = (camDist - radius) / Math.max(radius, 1);
    const minAltRatio = this.mode === 'earth' ? 0.0018 : -0.25;
    if (altRatio > 18.0 || altRatio < minAltRatio) {
      this.group.visible = false;
      this.activeCount = 0;
      return;
    }
    const lowAltFade = this.mode === 'earth'
      ? clamp((altRatio - 0.0018) / 0.0022, 0, 1)
      : 1;

    if (this.mode === 'earth' && this.googleKey && !this.googleSession) {
      this._ensureGoogleSession();
    }

    this.group.visible = true;
    const now = performance.now();

    // Update camera frustum (matrices are already updated by OrbitControls/renderer, ensure fresh)
    camera.updateMatrixWorld();
    this._projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(this._projScreenMatrix);

    // Camera position in body-local unit-sphere coordinates
    this._tmpInvQ.copy(bodyGroup.quaternion).invert();
    const camPosL = camVec.clone().applyQuaternion(this._tmpInvQ).divideScalar(Math.max(radius, 1));
    const camDistL = camPosL.length();
    const camDirL = camPosL.clone().divideScalar(Math.max(camDistL, 1e-6));
    const cosHorizon = 1.0 / Math.max(camDistL, 1.0001);
    const horizonAngle = Math.acos(clamp(cosHorizon, -1, 1));

    const viewportH = typeof window !== 'undefined' ? (window.innerHeight || 900) : 900;
    const fovFactor = viewportH / (2 * Math.tan((camera.fov * DEG) * 0.5));
    const splitPxThreshold = 290;
    const maxLeaves = 96;

    const toRender = new Set();
    const toLoad = [];
    let maxRenderedZ = this.minZoom;

    const makeLeaf = (z, col, row, bounds) => {
      const distToTile = Math.max(0.0005, camPosL.distanceTo(bounds.centerL) - bounds.boundR);
      const projectedPx = (bounds.arcL / distToTile) * fovFactor;
      return { z, col, row, bounds, projectedPx, held: false };
    };

    // Seed breadth-first frontier with all visible root tiles (full-globe coverage)
    const leaves = [];
    const rootCols = this.projection === 'equirectangular' ? (2 << this.minZoom) : (1 << this.minZoom);
    const rootRows = 1 << this.minZoom;
    for (let r = 0; r < rootRows; r++) {
      for (let c = 0; c < rootCols; c++) {
        const bounds = this._getBounds(this.minZoom, c, r);
        if (!this._isVisible(bounds, camDirL, horizonAngle, bodyGroup, radius)) continue;
        leaves.push(makeLeaf(this.minZoom, c, r, bounds));
      }
    }

    // Balanced breadth-first subdivision: always split the largest screen-space tile first
    // so every region of the viewport refines uniformly without quadrant starvation.
    while (leaves.length < maxLeaves) {
      let bestIdx = -1;
      let bestPx = splitPxThreshold;
      for (let i = 0; i < leaves.length; i++) {
        const lf = leaves[i];
        if (lf.held || lf.z >= this.maxZoom) continue;
        if (lf.projectedPx > bestPx) {
          bestPx = lf.projectedPx;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;

      const lf = leaves[bestIdx];
      const key = this._tileKey(lf.z, lf.col, lf.row);
      const entry = this.tiles.get(key);
      if (entry) entry.lastUsed = now;

      if (!entry) {
        toLoad.push({
          z: lf.z, col: lf.col, row: lf.row, bounds: lf.bounds,
          priority: lf.z * 1000 - lf.projectedPx,
        });
        lf.held = true;
        continue;
      }
      if (entry.status !== 'ready') {
        lf.held = true;
        continue;
      }

      const cz = lf.z + 1;
      const childCoords = [
        [cz, lf.col * 2, lf.row * 2],
        [cz, lf.col * 2 + 1, lf.row * 2],
        [cz, lf.col * 2, lf.row * 2 + 1],
        [cz, lf.col * 2 + 1, lf.row * 2 + 1],
      ];
      const visibleChildren = [];
      let allVisibleReady = true;
      for (const [cZ, cCol, cRow] of childCoords) {
        const cb = this._getBounds(cZ, cCol, cRow);
        if (!this._isVisible(cb, camDirL, horizonAngle, bodyGroup, radius)) continue;
        const childLeaf = makeLeaf(cZ, cCol, cRow, cb);
        visibleChildren.push(childLeaf);
        const ck = this._tileKey(cZ, cCol, cRow);
        const ce = this.tiles.get(ck);
        if (ce) ce.lastUsed = now;
        if (!ce || ce.status !== 'ready') {
          allVisibleReady = false;
          if (!ce) {
            toLoad.push({
              z: cZ, col: cCol, row: cRow, bounds: cb,
              priority: cZ * 1000 - childLeaf.projectedPx,
            });
          }
        }
      }

      if (visibleChildren.length > 0 && allVisibleReady && leaves.length - 1 + visibleChildren.length <= maxLeaves) {
        leaves.splice(bestIdx, 1, ...visibleChildren);
      } else {
        lf.held = true;
      }
    }

    // Collect final leaves to render (and queue any unloaded leaf roots)
    for (const lf of leaves) {
      const key = this._tileKey(lf.z, lf.col, lf.row);
      const entry = this.tiles.get(key);
      if (entry) {
        entry.lastUsed = now;
        if (entry.status === 'ready') {
          toRender.add(key);
          if (lf.z > maxRenderedZ) maxRenderedZ = lf.z;
        }
      } else {
        toLoad.push({
          z: lf.z, col: lf.col, row: lf.row, bounds: lf.bounds,
          priority: lf.z * 1000 - lf.projectedPx,
        });
      }
    }

    // Request needed tiles prioritized by lowest zoom first, then largest projected size
    const queuedKeys = new Set();
    toLoad.sort((a, b) => a.priority - b.priority);
    for (const req of toLoad) {
      if (this.inFlight >= this.maxConcurrent) break;
      const qk = this._tileKey(req.z, req.col, req.row);
      if (queuedKeys.has(qk)) continue;
      queuedKeys.add(qk);
      this._startLoad(req.z, req.col, req.row, req.bounds, now);
    }

    // Apply visibility and smooth fade-in
    let visibleCount = 0;
    for (const [key, entry] of this.tiles.entries()) {
      if (!entry.mesh) continue;
      if (toRender.has(key)) {
        entry.mesh.visible = true;
        entry.opacity = Math.min(1, entry.opacity + dt * 5.0);
        if (entry.mat.uniforms?.uTileOpacity) {
          entry.mat.uniforms.uTileOpacity.value = entry.opacity * lowAltFade;
        }
        visibleCount++;
      } else {
        entry.mesh.visible = false;
      }
    }

    this.activeZoom = maxRenderedZ;
    this.activeCount = visibleCount;
    this._evictIfNeeded(toRender);
  }
}
