// ============================================================================
// physics.js — SI-unit N-body celestial mechanics, RK4 integrator + targeting
//
// Coordinate frame: right-handed inertial frame, +Y = ecliptic north.
// All positions are metres and velocities m/s. Nothing in this file is
// render-scaled. The renderer applies visual scaling and a floating origin.
// ============================================================================

import { Vector3 } from 'three';
import {
  G, SUN, EARTH, MOON, MU_EARTH, AU, EARTH_ORBIT_A, EARTH_ORBIT_E, DEG, DAY,
} from './config.js';

const Y_AXIS = new Vector3(0, 1, 0);
const SOFTENING2 = 1e8; // 10 km, only matters at pathological distances

export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const lerp = (a, b, t) => a + (b - a) * t;
export const invLerp = (a, b, v) => clamp((v - a) / (b - a), 0, 1);
export const smoothstep = (a, b, x) => {
  const t = invLerp(a, b, x);
  return t * t * (3 - 2 * t);
};

// ---------------------------------------------------------------------------
// Initial Sun–Earth–Moon system
// ---------------------------------------------------------------------------

/**
 * Build an inertial N-body system with:
 *  - Earth on a 1 AU, e=0.0167 heliocentric orbit
 *  - Moon on its real semi-major axis, e=0.0549, inclined 5.145° to the ecliptic
 *  - zero total linear momentum (the Sun receives the barycentric reflex)
 * The Moon is started at perigee; Earth at perihelion.
 */
export function createSolarSystem() {
  const sunMass = SUN.mass;
  const earthMass = EARTH.mass;
  const moonMass = MOON.mass;
  const total = sunMass + earthMass + moonMass;

  // Earth–Moon barycentre on a heliocentric perihelion state
  const rEarthSun = EARTH_ORBIT_A * (1 - EARTH_ORBIT_E);
  const vEarthSun = Math.sqrt(SUN.mu * (2 / rEarthSun - 1 / EARTH_ORBIT_A));
  const embPos = new Vector3(rEarthSun, 0, 0);
  const embVel = new Vector3(0, 0, -vEarthSun); // prograde about +Y

  // Moon at perigee, orbit plane inclined about X.
  const aM = MOON.orbitA;
  const eM = MOON.orbitE;
  const rM = aM * (1 - eM);
  const vM = Math.sqrt(MU_EARTH * (2 / rM - 1 / aM));
  const inc = MOON.inclination;
  const moonRelPos = new Vector3(rM, 0, 0);
  const moonRelVel = new Vector3(0, vM * Math.sin(inc), -vM * Math.cos(inc));

  const fEarth = moonMass / (earthMass + moonMass);
  const fMoon = earthMass / (earthMass + moonMass);
  const earthPos = embPos.clone().addScaledVector(moonRelPos, -fEarth);
  const moonPos = embPos.clone().addScaledVector(moonRelPos, fMoon);
  const earthVel = embVel.clone().addScaledVector(moonRelVel, -fEarth);
  const moonVel = embVel.clone().addScaledVector(moonRelVel, fMoon);

  const sunPos = new Vector3();
  const sunVel = new Vector3();

  // Remove centre-of-mass offset and net momentum (the Sun is not pinned).
  const com = sunPos.clone().multiplyScalar(sunMass)
    .addScaledVector(earthPos, earthMass)
    .addScaledVector(moonPos, moonMass)
    .multiplyScalar(1 / total);
  const momentum = sunVel.clone().multiplyScalar(sunMass)
    .addScaledVector(earthVel, earthMass)
    .addScaledVector(moonVel, moonMass)
    .multiplyScalar(1 / total);

  for (const v of [sunPos, earthPos, moonPos]) v.sub(com);
  for (const v of [sunVel, earthVel, moonVel]) v.sub(momentum);

  return [
    {
      id: 'sun', name: 'Sun', kind: 'star', mass: sunMass, radius: SUN.radius,
      mu: SUN.mu, pos: sunPos, vel: sunVel,
    },
    {
      id: 'earth', name: 'Earth', kind: 'planet', mass: earthMass, radius: EARTH.radius,
      mu: EARTH.mu, pos: earthPos, vel: earthVel,
    },
    {
      id: 'moon', name: 'Moon', kind: 'moon', mass: moonMass, radius: MOON.radius,
      mu: MOON.mu, pos: moonPos, vel: moonVel,
    },
  ];
}

// ---------------------------------------------------------------------------
// N-body world with RK4 and massless spacecraft
// ---------------------------------------------------------------------------

export class PhysicsWorld {
  constructor(bodies, { softening = SOFTENING2 } = {}) {
    this.bodies = bodies;
    this.craft = [];
    this.t = 0;
    this.softening2 = softening;
    this.steps = 0;
  }

  body(id) {
    return this.bodies.find((b) => b.id === id);
  }

  addCraft(craft) {
    if (!this.craft.includes(craft)) this.craft.push(craft);
    return craft;
  }

  removeCraft(craft) {
    const i = this.craft.indexOf(craft);
    if (i >= 0) this.craft.splice(i, 1);
  }

  /**
   * One classical fourth-order Runge–Kutta step.
   * `thrustAccels` maps craft id -> inertial acceleration (m/s²).
   * Massive bodies interact mutually; spacecraft are test particles.
   */
  step(dt, thrustAccels = new Map()) {
    if (dt <= 0) return;

    const massive = this.bodies;
    const craft = this.craft.filter((c) => c.active !== false);
    const all = massive.concat(craft);
    const n = all.length;

    const p0 = all.map((b) => b.pos.clone());
    const v0 = all.map((b) => b.vel.clone());

    const accelAt = (pos, vel) => {
      const acc = new Array(n);
      for (let i = 0; i < n; i++) acc[i] = new Vector3();

      // Massive–massive Newtonian gravity
      for (let i = 0; i < massive.length; i++) {
        for (let j = i + 1; j < massive.length; j++) {
          const d = pos[j].clone().sub(pos[i]);
          const r2 = d.lengthSq() + this.softening2;
          const invR3 = 1 / (Math.sqrt(r2) * r2);
          acc[i].addScaledVector(d, massive[j].mu * invR3);
          acc[j].addScaledVector(d, -massive[i].mu * invR3);
        }
      }

      // Test particles feel every massive body plus their own thrust.
      // Crucially, use the RK4 stage positions of the massive bodies (pos[mi]),
      // not their start-of-step state — the Earth moves ~1.8 km/s in the
      // heliocentric frame, which matters for the geocentric relative motion.
      for (let ci = 0; ci < craft.length; ci++) {
        const idx = massive.length + ci;
        const c = craft[ci];
        for (let mi = 0; mi < massive.length; mi++) {
          const b = massive[mi];
          const d = pos[idx].clone().sub(pos[mi]);
          const r2 = d.lengthSq() + 1e4;
          acc[idx].addScaledVector(d, -b.mu / (Math.sqrt(r2) * r2));
        }
        const t = thrustAccels.get(c.id);
        if (t) acc[idx].add(t);
      }
      return acc;
    };

    const k1v = accelAt(p0, v0);
    const k1p = v0;

    const p2 = p0.map((p, i) => p.clone().addScaledVector(k1p[i], dt / 2));
    const v2 = v0.map((v, i) => v.clone().addScaledVector(k1v[i], dt / 2));
    const k2v = accelAt(p2, v2);
    const k2p = v2;

    const p3 = p0.map((p, i) => p.clone().addScaledVector(k2p[i], dt / 2));
    const v3 = v0.map((v, i) => v.clone().addScaledVector(k2v[i], dt / 2));
    const k3v = accelAt(p3, v3);
    const k3p = v3;

    const p4 = p0.map((p, i) => p.clone().addScaledVector(k3p[i], dt));
    const v4 = v0.map((v, i) => v.clone().addScaledVector(k3v[i], dt));
    const k4v = accelAt(p4, v4);
    const k4p = v4;

    for (let i = 0; i < n; i++) {
      all[i].pos = p0[i]
        .clone()
        .addScaledVector(k1p[i], dt / 6)
        .addScaledVector(k2p[i], dt / 3)
        .addScaledVector(k3p[i], dt / 3)
        .addScaledVector(k4p[i], dt / 6);
      all[i].vel = v0[i]
        .clone()
        .addScaledVector(k1v[i], dt / 6)
        .addScaledVector(k2v[i], dt / 3)
        .addScaledVector(k3v[i], dt / 3)
        .addScaledVector(k4v[i], dt / 6);
    }

    this.t += dt;
    this.steps++;
  }

  /** Copy the massive-body state for cached ephemeris propagation. */
  cloneMassiveState() {
    return this.bodies.map((b) => ({ ...b, pos: b.pos.clone(), vel: b.vel.clone() }));
  }

  /** Cheap two/three-body specific energy helper for telemetry. */
  specificEnergy(craft) {
    let u = 0;
    for (const b of this.bodies) {
      const r = craft.pos.distanceTo(b.pos);
      if (r > b.radius) u -= b.mu / r;
    }
    return craft.vel.lengthSq() / 2 + u;
  }
}

// ---------------------------------------------------------------------------
// Cached ephemeris
// ---------------------------------------------------------------------------

/**
 * Integrate the three massive bodies once at start-up and cache their states.
 * Mission targeting uses this to know where the Moon / Earth will be at a
 * future epoch, exactly as Apollo's mission planning used predicted ephemerides.
 */
export class Ephemeris {
  constructor(bodies, duration = 11 * DAY, step = 60) {
    this.step = step;
    this.duration = duration;
    this.count = Math.ceil(duration / step) + 1;
    this.data = new Map();

    const sim = new PhysicsWorld(
      bodies.map((b) => ({ ...b, pos: b.pos.clone(), vel: b.vel.clone() })),
    );

    for (const b of sim.bodies) {
      const arr = new Float64Array(this.count * 6);
      b._eph = arr;
      this.data.set(b.id, { arr, radius: b.radius, pos: new Vector3(), vel: new Vector3() });
    }

    for (let i = 0; i < this.count; i++) {
      for (const b of sim.bodies) {
        const a = b._eph;
        a[i * 6] = b.pos.x; a[i * 6 + 1] = b.pos.y; a[i * 6 + 2] = b.pos.z;
        a[i * 6 + 3] = b.vel.x; a[i * 6 + 4] = b.vel.y; a[i * 6 + 5] = b.vel.z;
      }
      sim.step(step);
    }
    for (const b of sim.bodies) delete b._eph;
  }

  /** Hermite interpolation of position + linear velocity at an arbitrary epoch. */
  sample(bodyId, t) {
    const d = this.data.get(bodyId);
    if (!d) throw new Error(`No ephemeris for ${bodyId}`);
    const tt = clamp(t, 0, this.duration);
    const s = tt / this.step;
    const i0 = Math.min(Math.floor(s), this.count - 1);
    const i1 = Math.min(i0 + 1, this.count - 1);
    const t0 = i0 * this.step;
    const h = Math.max(this.step, 1e-6);
    const u = (tt - t0) / h;
    const a = d.arr;
    const p0 = new Vector3(a[i0 * 6], a[i0 * 6 + 1], a[i0 * 6 + 2]);
    const v0 = new Vector3(a[i0 * 6 + 3], a[i0 * 6 + 4], a[i0 * 6 + 5]);
    const p1 = new Vector3(a[i1 * 6], a[i1 * 6 + 1], a[i1 * 6 + 2]);
    const v1 = new Vector3(a[i1 * 6 + 3], a[i1 * 6 + 4], a[i1 * 6 + 5]);

    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = u3 - u2;
    const pos = p0.clone().multiplyScalar(h00)
      .addScaledVector(v0, h10 * h)
      .addScaledVector(p1, h01)
      .addScaledVector(v1, h11 * h);

    const g00 = 6 * u2 - 6 * u;
    const g10 = 3 * u2 - 4 * u + 1;
    const g01 = -6 * u2 + 6 * u;
    const g11 = 3 * u2 - 2 * u;
    const vel = p0.clone().multiplyScalar(g00 / h)
      .addScaledVector(v0, g10)
      .addScaledVector(p1, g01 / h)
      .addScaledVector(v1, g11);
    return { pos, vel };
  }
}

// ---------------------------------------------------------------------------
// Two-body utilities
// ---------------------------------------------------------------------------

export function stateToElements(r, v, mu) {
  const rMag = r.length();
  const vMag = v.length();
  const h = r.clone().cross(v);
  const hMag = h.length();
  const energy = vMag * vMag / 2 - mu / rMag;
  const a = -mu / (2 * energy);

  const eVec = v.clone().cross(h).multiplyScalar(1 / mu).sub(r.clone().multiplyScalar(1 / rMag));
  const e = eVec.length();
  const p = (hMag * hMag) / mu;
  const i = Math.acos(clamp(h.y / Math.max(hMag, 1e-9), -1, 1));
  const n = Y_AXIS.clone().cross(h);
  const nMag = n.length();

  let Omega = 0;
  if (nMag > 1e-9) {
    Omega = Math.atan2(n.z, n.x);
    if (Omega < 0) Omega += Math.PI * 2;
  }
  let omega = 0;
  if (nMag > 1e-9 && e > 1e-9) {
    const cosw = clamp(n.dot(eVec) / (nMag * e), -1, 1);
    omega = Math.acos(cosw);
    if (eVec.y < 0) omega = Math.PI * 2 - omega;
  }
  let nu = 0;
  if (e > 1e-9) {
    const cosnu = clamp(eVec.dot(r) / (e * rMag), -1, 1);
    nu = Math.acos(cosnu);
    if (r.dot(v) < 0) nu = Math.PI * 2 - nu;
  } else {
    // Circular: argument of latitude
    if (nMag > 1e-9) {
      nu = Math.acos(clamp(n.dot(r) / (nMag * rMag), -1, 1));
      if (r.y < 0) nu = Math.PI * 2 - nu;
    }
  }

  const rp = p / (1 + e);
  const ra = e < 1 ? p / (1 - e) : Infinity;
  const period = e < 1 ? 2 * Math.PI * Math.sqrt(Math.max(a, 1) ** 3 / mu) : Infinity;
  // Time since periapsis (elliptic) — useful for phase planning.
  let meanAnomaly = null;
  let timeSincePeriapsis = null;
  if (e < 1) {
    let E = 2 * Math.atan2(Math.sqrt(1 - e) * Math.sin(nu / 2), Math.sqrt(1 + e) * Math.cos(nu / 2));
    if (E < 0) E += 2 * Math.PI;
    meanAnomaly = E - e * Math.sin(E);
    timeSincePeriapsis = meanAnomaly / Math.sqrt(mu / a ** 3);
  }

  return {
    a, e, i, Omega, omega, nu, p, h, hMag, energy, rp, ra, period,
    meanAnomaly, timeSincePeriapsis, eVec, n,
  };
}

export function stateFromElements(a, e, inc, Omega, omega, nu, mu) {
  const p = a * (1 - e * e);
  const r = p / (1 + e * Math.cos(nu));
  const rPerifocal = new Vector3(r * Math.cos(nu), r * Math.sin(nu), 0);
  const vPerifocal = new Vector3(
    -Math.sqrt(mu / p) * Math.sin(nu),
    Math.sqrt(mu / p) * (e + Math.cos(nu)),
    0,
  );
  // Our reference plane is XZ (Y up), unlike the classical XY derivation.
  // Build the basis directly from the angular momentum vector instead.
  const hHat = new Vector3(
    Math.sin(inc) * Math.sin(Omega),
    Math.cos(inc),
    -Math.sin(inc) * Math.cos(Omega),
  ).normalize();
  const node = Y_AXIS.clone().cross(hHat);
  if (node.lengthSq() < 1e-12) node.set(1, 0, 0);
  node.normalize();
  const qHat = hHat.clone().cross(node);
  // perifocal x = node rotated by omega about h
  const pHat = node.clone().multiplyScalar(Math.cos(omega)).addScaledVector(qHat, Math.sin(omega));
  const qPeri = hHat.clone().cross(pHat);
  const pos = pHat.clone().multiplyScalar(rPerifocal.x).addScaledVector(qPeri, rPerifocal.y);
  const vel = pHat.clone().multiplyScalar(vPerifocal.x).addScaledVector(qPeri, vPerifocal.y);
  return { pos, vel };
}

/**
 * Universal-variable two-body propagation (works for elliptic, parabolic,
 * hyperbolic motion). Used for rendezvous predictions and jump states.
 */
export function propagateTwoBody(r0, v0, dt, mu) {
  if (Math.abs(dt) < 1e-9) return { pos: r0.clone(), vel: v0.clone() };
  const r0m = r0.length();
  const v0m = v0.length();
  const alpha = 2 / r0m - (v0m * v0m) / mu;
  const sqrtMu = Math.sqrt(mu);
  let chi;
  if (alpha > 1e-8) {
    chi = sqrtMu * Math.abs(dt) * alpha;
  } else if (alpha < -1e-8) {
    const a = 1 / alpha;
    chi = Math.sign(dt) * Math.sqrt(-a) * Math.log(
      (-2 * mu * alpha * dt) / (r0.dot(v0) + Math.sign(dt) * Math.sqrt(-mu * a) * (1 - r0m * alpha)),
    );
    if (!Number.isFinite(chi)) chi = sqrtMu * Math.abs(dt) * alpha;
  } else {
    chi = sqrtMu * dt / r0m;
  }

  const stumpff = (z) => {
    let C; let S;
    if (z > 1e-8) {
      const sz = Math.sqrt(z);
      C = (1 - Math.cos(sz)) / z;
      S = (sz - Math.sin(sz)) / (sz * sz * sz);
    } else if (z < -1e-8) {
      const sz = Math.sqrt(-z);
      C = (Math.cosh(sz) - 1) / -z;
      S = (Math.sinh(sz) - sz) / (sz * sz * sz);
    } else {
      C = 1 / 2 - z / 24 + z * z / 720;
      S = 1 / 6 - z / 120 + z * z / 5040;
    }
    return { C, S };
  };

  const fChi = (x) => {
    const z = alpha * x * x;
    const { C, S } = stumpff(z);
    return (x ** 3) * S + (r0.dot(v0) / sqrtMu) * x * x * C + r0m * x * (1 - z * S) - sqrtMu * dt;
  };

  // Newton iterations with a bisection fallback.
  let converged = false;
  for (let i = 0; i < 50; i++) {
    const z = alpha * chi * chi;
    const { C, S } = stumpff(z);
    const f = fChi(chi);
    const fp = chi * chi * C + (r0.dot(v0) / sqrtMu) * chi * (1 - z * S) + r0m * (1 - z * C);
    if (Math.abs(fp) < 1e-20) break;
    const next = chi - f / fp;
    if (!Number.isFinite(next)) break;
    if (Math.abs(next - chi) < 1e-8) { chi = next; converged = true; break; }
    chi = next;
  }
  if (!converged) {
    // Robust fallback: sample and bisect
    let lo = -1e9; let hi = 1e9;
    for (let i = 0; i < 80; i++) {
      const mid = (lo + hi) / 2;
      if (fChi(mid) > 0) hi = mid; else lo = mid;
    }
    chi = (lo + hi) / 2;
  }
  const z = alpha * chi * chi;
  const { C, S } = stumpff(z);
  const f = 1 - (chi * chi / r0m) * C;
  const g = dt - (chi ** 3 / sqrtMu) * S;
  const pos = r0.clone().multiplyScalar(f).addScaledVector(v0, g);
  const r = pos.length();
  const fdot = (sqrtMu / (r0m * r)) * (alpha * chi ** 3 * S - chi);
  const gdot = 1 - (chi * chi / r) * C;
  const vel = r0.clone().multiplyScalar(fdot).addScaledVector(v0, gdot);
  return { pos, vel };
}

// ---------------------------------------------------------------------------
// Lambert targeting (universal variables, bisection on z — robust)
// ---------------------------------------------------------------------------

function stumpffC(z) {
  if (z > 1e-8) {
    const s = Math.sqrt(z);
    return (1 - Math.cos(s)) / z;
  }
  if (z < -1e-8) {
    const s = Math.sqrt(-z);
    return (Math.cosh(s) - 1) / -z;
  }
  return 0.5 - z / 24 + (z * z) / 720;
}

function stumpffS(z) {
  if (z > 1e-8) {
    const s = Math.sqrt(z);
    return (s - Math.sin(s)) / (s * s * s);
  }
  if (z < -1e-8) {
    const s = Math.sqrt(-z);
    return (Math.sinh(s) - s) / (s * s * s);
  }
  return 1 / 6 - z / 120 + (z * z) / 5040;
}

/**
 * Solve Lambert's problem for a transfer between r1 and r2 in a given time.
 * `normalHint` selects the orbital direction (prograde/retrograde solution).
 * Returns { v1, v2, transferAngle } or null.
 */
export function solveLambert(r1, r2, tof, mu, normalHint = Y_AXIS) {
  if (tof <= 0) return null;
  const r1m = r1.length();
  const r2m = r2.length();
  if (r1m < 1 || r2m < 1) return null;
  const cos = clamp(r1.dot(r2) / (r1m * r2m), -1, 1);
  let dtheta = Math.acos(cos);
  const cross = new Vector3().crossVectors(r1, r2);
  if (cross.dot(normalHint) < 0) dtheta = 2 * Math.PI - dtheta;
  if (dtheta < 1e-4) dtheta = 1e-4;
  if (dtheta > 2 * Math.PI - 1e-4) dtheta = 2 * Math.PI - 1e-4;

  const sinTheta = Math.sin(dtheta);
  const A = sinTheta * Math.sqrt((r1m * r2m) / (1 - Math.cos(dtheta)));
  if (Math.abs(A) < 1e-8) return null;

  const evalTime = (z) => {
    const C = stumpffC(z);
    const S = stumpffS(z);
    if (!(C > 0)) return NaN;
    const y = r1m + r2m + A * (z * S - 1) / Math.sqrt(C);
    if (y < 0) return NaN;
    const x = Math.sqrt(y / C);
    return (x ** 3 * S + A * Math.sqrt(y)) / Math.sqrt(mu);
  };

  let lo = -4 * Math.PI * Math.PI + 1e-5;
  let hi = 4 * Math.PI * Math.PI - 1e-5;
  let z = 0;
  let sol = null;
  // t(z) is monotone; bisection is slower but bulletproof.
  let flo = evalTime(lo);
  if (!Number.isFinite(flo)) {
    // nudge off the elliptic branch boundary
    lo = -4 * Math.PI * Math.PI - 1e-3;
    flo = evalTime(lo);
  }
  const fhi = evalTime(hi);
  if (!Number.isFinite(flo) || !Number.isFinite(fhi) || fhi < tof) {
    // Very short / impossible transfer: expand to the far hyperbolic branch
    lo = -400; hi = 4 * Math.PI * Math.PI - 1e-3;
  }
  for (let i = 0; i < 200; i++) {
    z = (lo + hi) / 2;
    const t = evalTime(z);
    if (!Number.isFinite(t)) { lo = z; continue; }
    if (t > tof) hi = z; else lo = z;
    sol = z;
  }
  z = (lo + hi) / 2;
  const C = stumpffC(z);
  const S = stumpffS(z);
  const y = r1m + r2m + A * (z * S - 1) / Math.sqrt(C);
  if (!(y > 0) || !Number.isFinite(y)) return null;
  const f = 1 - y / r1m;
  const g = A * Math.sqrt(y / mu);
  const gdot = 1 - y / r2m;
  if (Math.abs(g) < 1e-12) return null;
  const v1 = r2.clone().sub(r1.clone().multiplyScalar(f)).divideScalar(g);
  const v2 = r2.clone().multiplyScalar(gdot).sub(r1).divideScalar(g);
  return { v1, v2, transferAngle: dtheta };
}

/** Try both transfer directions and select the lower total departure Δv. */
export function bestLambert(r1, r2, tof, mu, refVel, normalHint = Y_AXIS) {
  const a = solveLambert(r1, r2, tof, mu, normalHint.clone().negate());
  const b = solveLambert(r1, r2, tof, mu, normalHint);
  if (!a) return b;
  if (!b) return a;
  const da = refVel ? a.v1.distanceTo(refVel) : a.v1.length();
  const db = refVel ? b.v1.distanceTo(refVel) : b.v1.length();
  return da <= db ? a : b;
}

// ---------------------------------------------------------------------------
// Conic sampling for trajectory lines
// ---------------------------------------------------------------------------

/**
 * Sample a two-body trajectory around `primary` from current r/v.
 * Handles ellipses (full loop) and hyperbolas (bounded true anomaly).
 */
export function sampleConic(primaryPos, rRel, vRel, mu, segments = 256) {
  const el = stateToElements(rRel, vRel, mu);
  const { e, p, h } = el;
  const points = [];
  if (!Number.isFinite(p) || p <= 0 || h.lengthSq() < 1e-12) return points;
  const hHat = h.clone().normalize();
  const node = Y_AXIS.clone().cross(hHat);
  const eDir = el.eVec.lengthSq() > 1e-12 ? el.eVec.clone().normalize() : (node.lengthSq() > 1e-12 ? node.clone().normalize() : new Vector3(1, 0, 0));
  const qDir = hHat.clone().cross(eDir);

  const rAt = (nu) => p / (1 + e * Math.cos(nu));
  const maxR = Math.max(primaryPos.length() * 60, 5e8);
  const toVec = (nu) => eDir.clone().multiplyScalar(rAt(nu) * Math.cos(nu))
    .addScaledVector(qDir, rAt(nu) * Math.sin(nu));

  if (e < 1) {
    for (let i = 0; i <= segments; i++) {
      const nu = (i / segments) * Math.PI * 2;
      points.push(toVec(nu).add(primaryPos));
    }
  } else {
    const nuMax = Math.acos(clamp(-1 / e + 0.0001, -1, 1)) - 0.02;
    for (let i = 0; i <= segments; i++) {
      const nu = -nuMax + (2 * nuMax * i) / segments;
      const r = rAt(nu);
      if (r > maxR) continue;
      points.push(toVec(nu).add(primaryPos));
    }
  }
  return points;
}

/** Predicted distance/time to periapsis for relative two-body motion. */
export function periapsisInfo(rRel, vRel, mu) {
  const el = stateToElements(rRel, vRel, mu);
  const rMag = rRel.length();
  const vMag = vRel.length();
  const h = rRel.clone().cross(vRel);
  const rp = el.rp;
  const vp = Math.sqrt(mu * (2 / Math.max(rp, 1) - 1 / el.a));
  // Time to next periapsis from current true anomaly (elliptic/hyperbolic)
  let timeToPeri = 0;
  if (el.e < 1) {
    let nu = el.nu;
    const n = Math.sqrt(mu / (el.a ** 3));
    // Eccentric anomaly
    let E = 2 * Math.atan2(Math.sqrt(1 - el.e) * Math.sin(nu / 2), Math.sqrt(1 + el.e) * Math.cos(nu / 2));
    if (E < 0) E += Math.PI * 2;
    const M = E - el.e * Math.sin(E);
    timeToPeri = ((Math.PI * 2 - M) / n);
  } else {
    const H = Math.acosh(clamp((1 + el.e * Math.cos(el.nu)) / (1 + el.e), 1, 1e12));
    // fall back to numeric sign estimate
    timeToPeri = rRel.dot(vRel) < 0 ? (rMag - rp) / Math.max(-rRel.dot(vRel) / rMag, 1) : 0;
  }
  return { rp, vp, timeToPeri, elements: el, isImpact: rp < 1.75e6 };
}

// ---------------------------------------------------------------------------
// Spherical / rotational helpers
// ---------------------------------------------------------------------------

/** lat/lon -> unit vector in a body-fixed frame (lon east, +X prime meridian). */
export function latLonToDir(latDeg, lonDeg) {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  return new Vector3(
    Math.cos(lat) * Math.cos(lon),
    Math.sin(lat),
    -Math.cos(lat) * Math.sin(lon),
  );
}

/** Direction -> { lat, lon } in the same convention. */
export function dirToLatLon(dir) {
  const n = dir.clone().normalize();
  const lat = Math.asin(clamp(n.y, -1, 1)) / DEG;
  const lon = -Math.atan2(n.z, n.x) / DEG;
  return { lat, lon };
}

export function rotateAxisAngle(v, axis, angle) {
  return v.clone().applyAxisAngle(axis, angle);
}

// ---------------------------------------------------------------------------
// Atmosphere (US Standard exponential fit, good enough for entry visuals)
// ---------------------------------------------------------------------------

export function atmosphereDensity(altitudeM) {
  const h = altitudeM;
  if (h < 0) return 1.2;
  if (h < 11000) return 1.225 * Math.exp(-h / 8400);
  if (h < 25000) return 0.3639 * Math.exp(-(h - 11000) / 6330);
  if (h < 50000) return 0.08803 * Math.exp(-(h - 25000) / 6600);
  if (h < 90000) return 0.0011 * Math.exp(-(h - 50000) / 7000);
  if (h < 150000) return 1.0e-5 * Math.exp(-(h - 90000) / 12000);
  return 0;
}

/** Drag acceleration for a ballistic capsule, BC in kg/m². */
export function dragAcceleration(r, v, bodyPos, bodyRadius, bodyVel, bc = 320) {
  const relPos = r.clone().sub(bodyPos);
  const alt = relPos.length() - bodyRadius;
  if (alt > 160000 || alt < -100) return new Vector3();
  // Neglect atmosphere co-rotation for hypersonic entry.
  const relVel = v.clone().sub(bodyVel);
  const speed = relVel.length();
  if (speed < 1) return new Vector3();
  const rho = atmosphereDensity(alt);
  const q = 0.5 * rho * speed * speed;
  return relVel.multiplyScalar(-q / bc / speed);
}

export function jdFromUnix(ms) { return ms / 86400000 + 2440587.5; }
export { Y_AXIS };
