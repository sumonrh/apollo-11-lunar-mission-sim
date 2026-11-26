// ============================================================================
// agcGuidance.js — an AGC-inspired guidance / DSKY layer
//
// This is NOT an Apollo Guidance Computer emulator. The original vehicle code
// is 1960s AGC assembly, so the guidance *concepts and program state machine*
// have been ported to modern JavaScript, using the same program numbers and
// nouns shown on the DSKY. Source references (chrislgarry/apollo-11):
//
//   Comanche055 (CSM, revision 055):
//     • P11 Earth orbit insertion .............. Comanche055/P11.agc
//     • P30 external delta-V ................... Comanche055/P30-P37.agc
//     • P20 rendezvous ......................... Comanche055/P20-P25.agc
//     • entry digital autopilot ................ Comanche055/CM_ENTRY_DIGITAL_AUTOPILOT.agc
//     • executive overflow / 1202 .............. Comanche055/EXECUTIVE.agc
//   Luminary099 (LM, revision 099):
//     • P12 ascent guidance .................... Luminary099/P12.agc
//     • P63 landing braking phase .............. Luminary099/THE_LUNAR_LANDING.agc
//     • P64/P66 approach & vertical descent .... Luminary099/LUNAR_LANDING_GUIDANCE_EQUATIONS.agc
//     • Lambert aim-point targeting ............ Luminary099/GENERAL_LAMBERT_AIMPOINT_GUIDANCE.agc
//
// The real P63 guidance is a time-to-go polynomial (ZEM/ZEV-type) control law,
// with P64 taking over near the landing radar gate and P66 controlling the
// final vertical descent rate (VDGVERT / GUILDENSTERN logic in the original).
// The functions below mirror that structure with vector math.
// ============================================================================

import { Vector3 } from 'three';
import { clamp, smoothstep } from './physics.js';

// ---------------------------------------------------------------------------
// DSKY
// ---------------------------------------------------------------------------

const PROGRAMS = new Set([0, 11, 12, 20, 30, 40, 61, 63, 64, 66]);
const VALID_VERBS = new Set([6, 16, 35, 37]);
const VALID_NOUNS = new Set([36, 40, 44, 62, 63, 68]);

const AGC_MODES = {
  prelaunch: { prog: 0, verb: 6, noun: 62 },
  launch: { prog: 11, verb: 6, noun: 62 },
  leo: { prog: 0, verb: 16, noun: 68 },
  tli: { prog: 30, verb: 16, noun: 40 },
  translunar: { prog: 0, verb: 16, noun: 68 },
  loi: { prog: 30, verb: 16, noun: 40 },
  'lunar-orbit': { prog: 0, verb: 16, noun: 68 },
  undock: { prog: 0, verb: 16, noun: 68 },
  descent: { prog: 63, verb: 6, noun: 63 },
  surface: { prog: 0, verb: 16, noun: 68 },
  ascent: { prog: 12, verb: 6, noun: 63 },
  rendezvous: { prog: 20, verb: 16, noun: 68 },
  tei: { prog: 30, verb: 16, noun: 40 },
  return: { prog: 0, verb: 16, noun: 68 },
  reentry: { prog: 61, verb: 6, noun: 63 },
  complete: { prog: 0, verb: 16, noun: 68 },
};

const PROGRAM_NOTES = {
  0: 'FREE FLIGHT / MONITOR',
  11: 'EARTH ORBIT INSERTION',
  12: 'LUNAR ASCENT',
  20: 'RENDEZVOUS',
  30: 'EXTERNAL ΔV',
  40: 'S-IVB / DPS BURN',
  61: 'ENTRY GUIDANCE',
  63: 'POWERED DESCENT · BRAKING',
  64: 'POWERED DESCENT · APPROACH',
  66: 'LANDING · VERTICAL DESCENT',
};

export class AGC {
  constructor() {
    this.source = 'Comanche055';
    this.program = 0;
    this.verb = 16;
    this.noun = 68;
    this.registers = [0, 0, 0];
    this.registerLabels = ['R1', 'R2', 'R3'];
    this.alarm = null;           // { code, met, text }
    this.alarmAge = 0;
    this.lastAlarmMet = -1e9;
    this.lights = {
      compActy: true, uplinkActy: false, temp: false, keyRel: false,
      oprErr: false, noAtt: true, stby: false, prog: false,
      restart: false, tracker: false, alt: false, vel: false, gimbalLock: false,
    };
    this.entry = '';
    this.entryMode = null;       // 'verb' | 'noun' | 'program'
    this.pendingVerb = null;
    this.pendingNoun = null;
    this.pendingProgram = null;
    this.manualProg = null;
    this.manualVerb = null;
    this.manualNoun = null;
    this.lampTestTimer = 0;
    this.lastPhase = null;
    this.oprErrTimer = 0;
    this.uplinkTimer = 0;
    this.compact = false;
    this.footer = { dv: 0, fuel: 100 };
    this.lastNow = 0;
    this.programHint = null;
    this.tick = 0;
  }

  resetForPhase(phase) {
    const mode = AGC_MODES[phase] || AGC_MODES.leo;
    this.program = mode.prog;
    this.verb = mode.verb;
    this.noun = mode.noun;
    this.entry = '';
    this.entryMode = null;
    this.pendingVerb = null;
    this.pendingNoun = null;
    this.pendingProgram = null;
    this.manualProg = null;
    this.manualVerb = null;
    this.manualNoun = null;
    this.lampTestTimer = 0;
    this.lastPhase = phase;
    this.lights.noAtt = false;
    this.lights.compActy = true;
    this.lights.alt = phase === 'descent' || phase === 'reentry';
    this.lights.vel = phase === 'descent' || phase === 'reentry';
    this.lights.tracker = phase !== 'prelaunch';
    this.lights.prog = false;
    this.lights.restart = false;
    this.alarm = null;
  }

  update(dt, telemetry) {
    this.tick += dt;
    this.lastNow = telemetry.met;
    this.source = telemetry.source || this.source;
    this.footer.dv = telemetry.dvUsed;
    this.footer.fuel = telemetry.fuel;
    this.registerLabels = telemetry.regLabels || ['R1', 'R2', 'R3'];

    if (this.lastPhase !== telemetry.phase) {
      this.manualProg = null;
      this.manualVerb = null;
      this.manualNoun = null;
      this.lastPhase = telemetry.phase;
    }

    const cfg = AGC_MODES[telemetry.phase] || AGC_MODES.leo;
    const phaseProg = cfg.prog;
    // Autonomous program changes only when no manual program is being held.
    if (this.manualProg === null) {
      if (telemetry.phase !== 'descent') {
        this.program = phaseProg;
      } else if ([63, 64, 66].includes(telemetry.descentProgram || 63)) {
        this.program = telemetry.descentProgram || 63;
      }
    }
    if (this.manualVerb === null) this.verb = cfg.verb;
    if (this.manualNoun === null) this.noun = cfg.noun;
    this.registers = [
      telemetry.r1 ?? 0,
      telemetry.r2 ?? 0,
      telemetry.r3 ?? 0,
    ];

    if (this.lampTestTimer > 0) {
      this.lampTestTimer -= dt;
      for (const k of Object.keys(this.lights)) this.lights[k] = true;
    } else {
      this.lights.compActy = Math.floor(this.tick * 1.7) % 2 === 0;
      this.lights.noAtt = telemetry.phase === 'prelaunch';
      this.lights.stby = false;
      this.lights.prog = this.program === 63 || this.program === 64 || this.program === 66;
      this.lights.alt = telemetry.phase === 'descent' || telemetry.phase === 'reentry';
      this.lights.vel = this.lights.alt;
      this.lights.tracker = telemetry.phase !== 'prelaunch' && telemetry.phase !== 'complete';
      this.lights.gimbalLock = false;
    }

    if (this.oprErrTimer > 0) {
      this.oprErrTimer -= dt;
      this.lights.oprErr = this.oprErrTimer > 0;
    }
    if (this.uplinkTimer > 0) {
      this.uplinkTimer -= dt;
      this.lights.uplinkActy = this.uplinkTimer > 0;
    }

    if (this.alarm) {
      this.alarmAge += dt;
      // The crew's PROCEED/KEY REL clears it. If unattended, the AGC masks it
      // after 9 seconds, just as the flight controllers cleared the real 1202s.
      if (this.alarmAge > 9) this.acknowledgeAlarm();
    }
  }

  triggerAlarm(code, text) {
    this.alarm = { code: String(code), text };
    this.alarmAge = 0;
    this.lastAlarmMet = this.lastNow;
    this.lights.prog = true;
    this.lights.restart = true;
  }

  acknowledgeAlarm() {
    this.alarm = null;
    this.lights.restart = false;
  }

  press(key) {
    if (key === 'RSET' || key === 'KEY REL') {
      this.acknowledgeAlarm();
      this.entry = '';
      this.entryMode = null;
      this.pendingVerb = null;
      this.pendingNoun = null;
      this.pendingProgram = null;
      this.manualProg = null;
      this.manualVerb = null;
      this.manualNoun = null;
      this.lampTestTimer = 0;
      this.lights.keyRel = false;
      return { ok: true };
    }
    if (key === '+' || key === '-') {
      return { ok: true };
    }
    if (key === 'CLR') {
      this.entry = '';
      this.lights.keyRel = false;
      return { ok: true };
    }
    if (key === 'VERB' || key === 'NOUN' || key === 'PRO') {
      this.entryMode = key === 'VERB' ? 'verb' : key === 'NOUN' ? 'noun' : 'program';
      this.entry = '';
      this.lights.keyRel = true;
      return { ok: true };
    }
    if (/^[0-9]$/.test(key)) {
      if (!this.entryMode) {
        this.oprErr();
        return { ok: false, error: 'OPR ERR — select VERB, NOUN or PRO' };
      }
      if (this.entry.length < 2) this.entry += key;
      return { ok: true };
    }
    if (key === 'ENTR') {
      this.lights.keyRel = false;
      const value = this.entry ? parseInt(this.entry, 10) : null;
      if (this.entryMode === 'program') {
        if (value === null || !PROGRAMS.has(value)) return this.oprErr('OPR ERR — invalid program');
        this.manualProg = value === 0 ? null : value;
        this.program = value;
        this.programHint = PROGRAM_NOTES[value] || '';
        this.entry = '';
        this.entryMode = null;
        this.uplinkTimer = 1.2;
        this.lights.uplinkActy = true;
        return { ok: true, program: value };
      }
      if (this.entryMode === 'verb') {
        if (value === null || !VALID_VERBS.has(value)) {
          return this.oprErr('OPR ERR — valid verbs: 06, 16, 35, 37');
        }
        if (value === 35) {
          this.lampTestTimer = 2.5;
          this.uplinkTimer = 1.0;
          this.entry = '';
          this.entryMode = null;
          return { ok: true };
        }
        if (value === 37) {
          this.entryMode = 'program';
          this.entry = '';
          this.lights.keyRel = true;
          return { ok: true };
        }
        this.manualVerb = value;
        this.verb = value;
        this.entry = '';
        this.entryMode = null;
        return { ok: true };
      }
      if (this.entryMode === 'noun') {
        if (value === null || !VALID_NOUNS.has(value)) {
          return this.oprErr('OPR ERR — valid nouns: 36, 40, 44, 62, 63, 68');
        }
        this.manualNoun = value;
        this.noun = value;
        this.entry = '';
        this.entryMode = null;
        return { ok: true };
      }
      return { ok: true };
    }
    return { ok: false };
  }

  oprErr(message = 'OPR ERR') {
    this.oprErrTimer = 1.4;
    this.lights.oprErr = true;
    return { ok: false, error: message };
  }

  display() {
    return {
      source: this.source,
      prog: String(this.program).padStart(2, '0'),
      verb: String(this.verb).padStart(2, '0'),
      noun: String(this.noun).padStart(2, '0'),
      registers: this.registers.map((v) => formatDSKY(v)),
      regLabels: this.registerLabels,
      lights: { ...this.lights },
      alarm: this.alarm ? { ...this.alarm, age: this.alarmAge } : null,
      entry: this.entry,
      entryMode: this.entryMode,
      footer: { ...this.footer },
      programNote: PROGRAM_NOTES[this.program] || '',
    };
  }
}

/** DSKY style sign + five digits. */
export function formatDSKY(value) {
  if (!Number.isFinite(value)) return '  --   ';
  const sign = value < 0 ? '-' : '';
  const n = Math.min(99999, Math.round(Math.abs(value))).toString().padStart(5, '0');
  return sign + n;
}

export function formatDMSKYLabel(value) {
  return formatDSKY(value).replace(/^\+?0+(\d)/, ' $1');
}

// ---------------------------------------------------------------------------
// Guidance laws
// ---------------------------------------------------------------------------

/**
 * P63 / P64 / P66 lunar powered descent.
 * Port of the time-to-go braking law concept from Luminary099:
 *  - P63: polynomial (ZEM-type) command to a high gate above the target
 *  - P64: glideslope / approach, horizontal position & velocity damping
 *  - P66: vertical descent rate control (VDGVERT)
 *
 * `state` is inertial. `siteDir` is a unit vector in the Moon's body frame
 * transformed to inertial space. Returns an inertial *thrust* acceleration
 * (gravity is excluded; the N-body integrator supplies it).
 */
export function descentGuidance(state, moon, siteDir, opts = {}) {
  const {
    maxAccel = 4.2, gateAlt = 60, terminalAlt = 3000, verticalAlt = 120,
  } = opts;
  const r = state.pos.clone().sub(moon.pos);
  const v = state.vel.clone().sub(moon.vel);
  const rMag = r.length();
  const up = r.clone().normalize();
  const alt = rMag - moon.radius;
  const gMoon = r.clone().multiplyScalar(-moon.mu / (rMag * rMag * rMag));
  const site = siteDir.clone().normalize().multiplyScalar(moon.radius);
  const siteUp = site.clone().normalize();

  let program = 63;
  let phase = 'P63';
  let accel = new Vector3();
  let timeToGo = 0;

  if (alt > terminalAlt) {
    // ------------------------------------------------------------------
    // P63: braking phase.  Target a gate above the landing site with zero
    // relative velocity.  The cubic acceleration law is the receding-horizon
    // ZEM/ZEV form used by the LM guidance equations.
    // ------------------------------------------------------------------
    const gate = site.clone().addScaledVector(siteUp, gateAlt);
    const dist = r.distanceTo(gate);
    timeToGo = clamp(2 * dist / Math.max(v.length(), 20), 120, 900);
    const T2 = timeToGo * timeToGo;
    accel.copy(gate).sub(r).multiplyScalar(6 / T2).addScaledVector(v, -4 / timeToGo);
    // remove Moon gravity from the commanded inertial acceleration
    accel.sub(gMoon);
    program = 63;
    phase = 'P63';
  } else if (alt > verticalAlt) {
    // ------------------------------------------------------------------
    // P64: approach.  A glideslope controller: horizontal position error and
    // horizontal velocity are damped while the altitude follows a bounded
    // descent-rate profile.  This is the modern equivalent of the LM's
    // approach gate / rate-of-descent hold.
    // ------------------------------------------------------------------
    const rHoriz = r.clone().sub(up.clone().multiplyScalar(r.dot(up)));
    const vUp = v.dot(up);
    const vHoriz = v.clone().sub(up.clone().multiplyScalar(vUp));
    // Target directly above the landing site in the local tangent plane.
    const siteInTangent = site.clone().sub(up.clone().multiplyScalar(site.dot(up)));
    const horiz = rHoriz.clone().sub(siteInTangent).multiplyScalar(-0.03)
      .addScaledVector(vHoriz, -0.9);
    const vUpTarget = -clamp(alt / 70, 0.8, 18);
    const aUp = (vUpTarget - vUp) * 1.2 + moon.mu / (rMag * rMag);
    accel.copy(horiz).addScaledVector(up, aUp);
    program = 64;
    phase = 'P64';
  } else {
    // ------------------------------------------------------------------
    // P66: final vertical descent.  Hold a small negative altitude rate and
    // null the horizontal velocity.  (Luminary099 GUILDENSTERN / VDGVERT)
    // ------------------------------------------------------------------
    const vUp = v.dot(up);
    const vHoriz = v.clone().sub(up.clone().multiplyScalar(vUp));
    const rHoriz = r.clone().sub(up.clone().multiplyScalar(r.dot(up)));
    const siteInTangent = site.clone().sub(up.clone().multiplyScalar(site.dot(up)));
    const horiz = rHoriz.clone().sub(siteInTangent).multiplyScalar(-0.25)
      .addScaledVector(vHoriz, -1.4);
    const targetVUp = -1.0;
    const aUp = (targetVUp - vUp) * 1.8 + moon.mu / (rMag * rMag);
    accel.copy(horiz).addScaledVector(up, aUp);
    program = 66;
    phase = 'P66';
  }

  const mag = accel.length();
  const throttle = clamp(mag / maxAccel, 0.04, 1);
  if (mag > maxAccel) accel.multiplyScalar(maxAccel / mag);
  return {
    accel,
    program,
    phase,
    throttle,
    altitude: alt,
    verticalSpeed: v.dot(up),
    horizontalSpeed: v.clone().projectOnPlane(up).length(),
    timeToGo,
    siteDistance: r.distanceTo(site),
    touchdown: alt < 1.6 && v.dot(up) > -2.2,
  };
}

// ---------------------------------------------------------------------------
// Kinematic ascent guidance
// ---------------------------------------------------------------------------

/**
 * AscentPath generates a smooth, physically-shaped ascent trajectory from a
 * launch site on a spherical body into a circular parking orbit. It is a
 * guidance reference: altitude follows a smoothstep and downrange follows a
 * power curve so the final velocity is orbital and the pitch-over is gradual.
 * The vehicle remains in the body's orbital plane; the plane's normal is
 * supplied by the mission (Earth-Moon plane / CSM orbital plane).
 */
export class AscentPath {
  constructor({
    primaryRadius, primaryMu, siteDir, planeNormal,
    targetAltitude, duration, downrangeAngle,
  }) {
    this.primaryMu = primaryMu;
    this.radius = primaryRadius;
    this.siteDir = siteDir.clone().normalize();
    this.n = planeNormal.clone().normalize();
    this.H = targetAltitude;
    this.T = duration;
    this.phiMax = downrangeAngle;
    this.k = 2.5;
    this._x = this.siteDir;
    this._y = new Vector3().crossVectors(this.n, this.siteDir).normalize();
  }

  /**
   * Sample the relative trajectory. The primary centre/velocity are supplied
   * by the caller so the path stays anchored to a moving planet.
   */
  sample(t, primaryPos, primaryVel) {
    const u = clamp(t / this.T, 0, 1);
    const uc = Math.max(u, 1e-5);
    const phi = this.phiMax * Math.pow(u, this.k);
    const dphi = this.phiMax * this.k * Math.pow(uc, this.k - 1) / this.T;
    const ddphi = this.phiMax * this.k * (this.k - 1) * Math.pow(uc, this.k - 2) / (this.T * this.T);
    const h = this.H * (3 * u * u - 2 * u * u * u);
    const dh = this.H * (6 * u - 6 * u * u) / this.T;
    const ddh = this.H * (6 - 12 * u) / (this.T * this.T);

    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    const x = this._x;
    const y = this._y;
    const rHat = x.clone().multiplyScalar(cos).addScaledVector(y, sin);
    const tHat = x.clone().multiplyScalar(-sin).addScaledVector(y, cos);
    const rr = this.radius + h;
    const pos = primaryPos.clone().addScaledVector(rHat, rr);
    const vel = primaryVel.clone()
      .addScaledVector(rHat, dh)
      .addScaledVector(tHat, rr * dphi);
    const relAcc = rHat.clone().multiplyScalar(ddh - rr * dphi * dphi)
      .addScaledVector(tHat, rr * ddphi + 2 * dh * dphi);
    return {
      pos, vel, relAcc, altitude: h, downrange: this.radius * phi,
      up: rHat, tangent: tHat, u,
    };
  }

  /** Thrust direction for the visual attitude, in the primary's frame. */
  thrustDir(t, primaryPos, primaryVel, gravity) {
    const s = this.sample(t, primaryPos, primaryVel);
    return s.relAcc.clone().sub(gravity).normalize();
  }

  /** Exact circular parking-orbit state at the end of the ascent. */
  finalState(primaryPos, primaryVel) {
    const s = this.sample(this.T, primaryPos, primaryVel);
    const targetSpeed = Math.sqrt(this.primaryMu / (this.radius + this.H));
    const velocity = primaryVel.clone().addScaledVector(s.tangent, targetSpeed);
    return { pos: s.pos, vel: velocity, relVel: velocity.clone().sub(primaryVel), targetSpeed, tangent: s.tangent };
  }
}

// ---------------------------------------------------------------------------
// Small utility
// ---------------------------------------------------------------------------

/** Attitude quaternion whose model +Y axis is aligned with `dir`. */
export function attitudeQuat(dir, upHint = new Vector3(0, 1, 0)) {
  const y = dir.clone().normalize();
  let x = upHint.clone().projectOnPlane(y);
  if (x.lengthSq() < 1e-8) {
    x = new Vector3(1, 0, 0).projectOnPlane(y);
  }
  x.normalize();
  const z = new Vector3().crossVectors(x, y).normalize();
  x.crossVectors(y, z).normalize();
  return { x, y, z };
}

export const AGC_PROGRAMS = PROGRAM_NOTES;
