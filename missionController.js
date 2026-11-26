// ============================================================================
// missionController.js — Apollo 11 mission state machine + flight dynamics
//
// The spacecraft trajectory is integrated through the same N-body world as the
// Sun/Earth/Moon during every free-flight phase. Earth ascent and lunar ascent
// use an explicit guidance trajectory (P11/P12 reference solution) which is
// then handed to the N-body integrator in a circular parking orbit.
//
// Major orbital impulses (TLI, LOI, TEI, rendezvous) are patched-conic guidance
// solutions computed against a cached N-body ephemeris. Real Apollo maneuvers
// were finite burns; the sim shows the burn plume and applies the targeted
// impulse at ignition. Powered descent and ascent are force-integrated.
// ============================================================================

import { Vector3, Quaternion, Matrix4 } from 'three';
import {
  createSolarSystem, PhysicsWorld, Ephemeris, stateToElements, solveLambert,
  bestLambert, propagateTwoBody, periapsisInfo, sampleConic, atmosphereDensity,
  latLonToDir, dirToLatLon, clamp, smoothstep, Y_AXIS,
} from './physics.js';
import {
  AGC, AscentPath, descentGuidance, attitudeQuat,
} from './agcGuidance.js';
import {
  EARTH, MOON, SUN, MU_EARTH, DAY, HOUR, DEG, PHASES,
  MISSION_START_UTC, HISTORIC_EVENTS,
} from './config.js';

const TWO_PI = Math.PI * 2;
// We model the Earth's spin axis as ecliptic north (no obliquity). To keep the
// launch into the Moon's orbital plane without an unrealistically large TLI
// plane change, the sim's launch site sits at the sub-solar equatorial node.
const EARTH_SITE_LAT = 0;
const EARTH_SITE_LON = 20; // local texture longitude (Congo basin)
const LAUNCH_ASCENT_TIME = 700;
const EARTH_PARK_ALT = 185e3;
// A 500 km lunar orbit is used as the safe operational orbit. The capturable
// 110 km Apollo orbit is tighter than the coarse MCC solution can guarantee
// without risking a surface impact; 500 km still gives the LM a dramatic
// powered descent and keeps the CSM safely out of the terrain.
const LUNAR_ORBIT_ALT = 500e3;
const DESCENT_ANGLE = 22 * DEG;
const LUNAR_ASCENT_TIME = 800;

const CAPE_LOCAL = latLonToDir(EARTH_SITE_LAT, EARTH_SITE_LON);
const MOON_SITE_LOCAL = latLonToDir(0.674, 23.473); // Mare Tranquillitatis
const SPLASHDOWN_LAT = 13.3;
const SPLASHDOWN_LON = -169.2;

function makeCraft(id, name) {
  return {
    id, name,
    pos: new Vector3(), vel: new Vector3(),
    mass: 0, active: true,
    throttle: 0, thrustAccel: new Vector3(),
    dvBudget: 0, dvUsed: 0,
  };
}

function signedAngle(fromDir, toDir, normal) {
  const cross = new Vector3().crossVectors(fromDir, toDir);
  let a = Math.atan2(cross.dot(normal), fromDir.dot(toDir));
  if (a < 0) a += TWO_PI;
  return a;
}

function rotateAround(dir, axis, angle) {
  return dir.clone().applyAxisAngle(axis, angle);
}

function orbitBasisFromDir(dir, normal) {
  const x = dir.clone().projectOnPlane(normal).normalize();
  if (x.lengthSq() < 1e-8) {
    x.set(1, 0, 0).projectOnPlane(normal).normalize();
  }
  const y = new Vector3().crossVectors(normal, x).normalize();
  return { x, y };
}

function quatFromBasis(x, y, z) {
  const m = new Matrix4().makeBasis(x, y, z);
  return new Quaternion().setFromRotationMatrix(m);
}

export class MissionSim {
  constructor({ onEvent } = {}) {
    this.onEvent = onEvent || (() => {});
    this.world = new PhysicsWorld(createSolarSystem());
    this.sun = this.world.body('sun');
    this.earth = this.world.body('earth');
    this.moon = this.world.body('moon');
    this.agc = new AGC();

    this.ephemeris = new Ephemeris(this.world.bodies, 11.5 * DAY, 60);

    this.primary = makeCraft('primary', 'Columbia');
    this.lm = makeCraft('lm', 'Eagle');
    this.lm.active = false;
    this.world.addCraft(this.primary);
    this.world.addCraft(this.lm);

    this.met = 0;
    this.world.t = 0;
    this.phase = 'prelaunch';
    this.subphase = '';
    this.act = 'prelaunch';
    this.dvUsed = 0;
    this.paused = false;
    this.complete = false;
    this.phaseChangeSeq = 0;

    this.primaryModel = 'saturn';
    this.lmMode = 'stowed';
    this.primaryParts = {
      sIC: true, sII: true, sIVB: true, les: true, csm: true, sm: true,
    };
    this.primaryThrottle = 0;
    this.primaryThrustDir = new Vector3(0, 1, 0);
    this.lmThrottle = 0;
    this.lmThrustDir = new Vector3(0, 1, 0);
    this.burn = null;
    this.docked = false;
    this.landed = false;
    this.flagDeployed = false;
    this.splashdown = null;
    this.heating = 0;
    this.parachute = false;
    this.descentInfo = null;
    this.ascentInfo = null;
    this.rendezvous = null;
    this.translunar = null;
    this.returnInfo = null;
    this.surfaceTimer = 0;
    this.nextMccMet = null;
    this.timedTeiMet = null;
    this.eventFlags = {};
    this.logEntries = [];
    this.lastTelemetry = null;
    this.frame = {};

    // ------------------------------------------------------------------
    // Launch geometry. We do not model Earth obliquity: +Y is ecliptic
    // north and Earth's spin axis. The Cape is placed on the daylit side.
    // ------------------------------------------------------------------
    this.siteDir0 = latLonToDir(EARTH_SITE_LAT, 180).normalize(); // inertial node, in the Moon's plane
    const earthLocalAngle = Math.atan2(CAPE_LOCAL.z, CAPE_LOCAL.x);
    const inertialAngle = Math.atan2(this.siteDir0.z, this.siteDir0.x);
    this.earthSpin0 = earthLocalAngle - inertialAngle;
    this.earthSpinRate = TWO_PI / EARTH.rotationPeriod;

    const moonRel0 = new Vector3().subVectors(this.moon.pos, this.earth.pos);
    const moonVel0 = new Vector3().subVectors(this.moon.vel, this.earth.vel);
    this.leoNormal = new Vector3().crossVectors(moonRel0, moonVel0).normalize();

    this.launchAscent = new AscentPath({
      primaryRadius: EARTH.radius,
      primaryMu: EARTH.mu,
      siteDir: this.siteDir0,
      planeNormal: this.leoNormal,
      targetAltitude: EARTH_PARK_ALT,
      duration: LAUNCH_ASCENT_TIME,
      downrangeAngle: Math.sqrt(EARTH.mu / (EARTH.radius + EARTH_PARK_ALT))
        * LAUNCH_ASCENT_TIME / ((EARTH.radius + EARTH_PARK_ALT) * 2.5),
    });

    this._refreshFrame();
    this.resetToPrelaunch();
    this.log('Simulation initialized · JUL 16 1969', 'info');
  }

  // =========================================================================
  // Frames, body orientation, site geometry
  // =========================================================================

  _refreshFrame() {
    const earthPos = this.earth.pos;
    const moonPos = this.moon.pos;
    const sunPos = this.sun.pos;

    const spin = this.earthSpin0 + this.earthSpinRate * this.met;
    const earthQuat = new Quaternion().setFromAxisAngle(Y_AXIS, spin);
    const earthSiteDir = CAPE_LOCAL.clone().applyQuaternion(earthQuat).normalize();

    const moonRel = moonPos.clone().sub(earthPos);
    const moonVelRel = this.moon.vel.clone().sub(this.earth.vel);
    const nearDir = earthPos.clone().sub(moonPos).normalize(); // local +X
    const spinAxis = new Vector3().crossVectors(moonRel, moonVelRel).normalize();
    const moonX = nearDir.clone();
    let moonY = spinAxis.clone();
    let moonZ = new Vector3().crossVectors(moonX, moonY).normalize();
    moonY = new Vector3().crossVectors(moonZ, moonX).normalize();
    const moonQuat = quatFromBasis(moonX, moonY, moonZ);
    const lunarSiteDir = MOON_SITE_LOCAL.clone().applyQuaternion(moonQuat).normalize();
    const lunarSitePos = moonPos.clone().addScaledVector(lunarSiteDir, MOON.radius);

    const earthSunDir = sunPos.clone().sub(earthPos).normalize();
    const moonSunDir = sunPos.clone().sub(moonPos).normalize();
    const moonEarthDir = earthPos.clone().sub(moonPos).normalize();

    // A landed LM is fixed to the lunar surface; its inertial position follows
    // the Moon's slow tidally-locked rotation.
    if (this.landed && this.lmMode === 'surface') {
      const surfRel = lunarSiteDir.clone().multiplyScalar(MOON.radius + 0.7);
      this.lm.pos.copy(moonPos).add(surfRel);
      const moonSpin = TWO_PI / MOON.rotationPeriod;
      this.lm.vel.copy(this.moon.vel)
        .add(new Vector3().crossVectors(moonY, surfRel).multiplyScalar(moonSpin));
    }

    this.frame = {
      earthQuat, moonQuat, earthSpin: spin,
      earthSiteDir, earthSitePos: earthPos.clone().addScaledVector(earthSiteDir, EARTH.radius),
      lunarSiteLocal: MOON_SITE_LOCAL.clone(), lunarSiteDir, lunarSitePos,
      earthSunDir, moonSunDir, moonEarthDir,
      sunEarthDir: earthPos.clone().sub(sunPos).normalize(),
      leoNormal: this.leoNormal.clone(),
    };
  }

  _earthPointDir(lat, lon, met) {
    const spin = this.earthSpin0 + this.earthSpinRate * met;
    const q = new Quaternion().setFromAxisAngle(Y_AXIS, spin);
    return latLonToDir(lat, lon).applyQuaternion(q).normalize();
  }

  _daylitEarthDir(met, lat = 12, lonOffset = -25) {
    const earthState = this.ephemeris.sample('earth', met);
    const sunState = this.ephemeris.sample('sun', met);
    const sunDir = sunState.pos.clone().sub(earthState.pos).normalize();
    const spin = this.earthSpin0 + this.earthSpinRate * met;
    const q = new Quaternion().setFromAxisAngle(Y_AXIS, spin);
    const localSun = sunDir.applyQuaternion(q.clone().invert());
    const ll = dirToLatLon(localSun);
    return this._earthPointDir(lat, ll.lon + lonOffset, met);
  }

  _siteOnMoon() {
    return this.moon.pos.clone().addScaledVector(this.frame.lunarSiteDir, MOON.radius);
  }

  _stateRelative(craft, body) {
    return {
      pos: craft.pos.clone().sub(body.pos),
      vel: craft.vel.clone().sub(body.vel),
    };
  }

  _nearestBody(pos) {
    const de = pos.distanceTo(this.earth.pos);
    const dm = pos.distanceTo(this.moon.pos);
    return dm < de ? this.moon : this.earth;
  }

  // =========================================================================
  // Pause / time / stepping
  // =========================================================================

  chooseStep(remaining) {
    let preferred = 30;
    if (this.phase === 'launch' || this.phase === 'ascent' || this.phase === 'descent') preferred = 0.5;
    else if (this.phase === 'reentry') {
      const alt = this.primary.pos.distanceTo(this.earth.pos) - EARTH.radius;
      preferred = (this.parachute || alt < 25000) ? 0.05 : 0.25;
    }
    else if (this.phase === 'rendezvous') preferred = 0.5;
    else if (this.phase === 'surface') preferred = 2;
    else if (this.phase === 'prelaunch') preferred = 1;
    else {
      const dEarth = this.primary.pos.distanceTo(this.earth.pos);
      const dMoon = this.primary.pos.distanceTo(this.moon.pos);
      const altEarth = dEarth - EARTH.radius;
      if (this.phase === 'translunar' || this.phase === 'lunar-orbit') {
        if (dMoon < 5.0e7) preferred = 2;
        else if (dMoon < 2.0e8) preferred = 10;
        else preferred = 60;
      } else if (this.phase === 'return') {
        if (altEarth < 5.0e5) preferred = 0.5;
        else if (altEarth < 5.0e6) preferred = 2;
        else if (altEarth < 5.0e7) preferred = 10;
        else preferred = 60;
      } else {
        preferred = dEarth < 2.0e7 ? 5 : 30;
      }
    }
    // Clamp to upcoming timed events so we don't step over a TLI/MCC.
    if (this.nextMccMet != null) {
      const until = this.nextMccMet - this.met;
      if (until > 0) preferred = Math.min(preferred, Math.max(0.25, until));
    }
    if (this.phase === 'leo' && this.tliMet != null) {
      const until = this.tliMet - this.met;
      if (until > 0) preferred = Math.min(preferred, Math.max(0.5, until));
    }
    if ((this.phase === 'lunar-orbit' || this.phase === 'docked') && this.nextTeiMet != null) {
      const until = this.nextTeiMet - this.met;
      if (until > 0) preferred = Math.min(preferred, Math.max(0.5, until));
    }
    return Math.min(preferred, remaining);
  }

  warpCap() {
    if (this.phase === 'prelaunch') return 1;
    if (this.burn && this.met < this.burn.endMet) return 4;
    if (this.phase === 'launch') return 20;
    if (this.phase === 'leo' && this.tliMet != null && this.tliMet - this.met < 600) return 20;
    if (this.phase === 'descent') return 8;
    if (this.phase === 'ascent') return 16;
    if (this.phase === 'surface') return 6;
    if (this.phase === 'rendezvous') {
      const d = this.lm.pos.distanceTo(this.primary.pos);
      return d < 5000 ? 4 : d < 100000 ? 30 : 400;
    }
    if (this.phase === 'reentry') return 8;
    if (this.phase === 'translunar') {
      const dMoon = this.primary.pos.distanceTo(this.moon.pos);
      if (dMoon < 2.0e5) return 100;
      if (dMoon < 1.0e6) return 2000;
      return 100000;
    }
    if (this.phase === 'lunar-orbit' || this.phase === 'docked') return 500;
    if (this.phase === 'return') {
      const alt = this.primary.pos.distanceTo(this.earth.pos) - EARTH.radius;
      if (alt < 5.0e5) return 8;
      if (alt < 5.0e6) return 60;
      if (alt < 5.0e7) return 2000;
      return 100000;
    }
    return 100000;
  }

  advance(dtSim) {
    if (this.phase === 'prelaunch' || this.phase === 'complete' || dtSim <= 0) {
      this._refreshFrame();
      this._updateTelemetry();
      return;
    }
    const seq = this.phaseChangeSeq;
    let remaining = dtSim;
    let guard = 0;
    while (remaining > 1e-8 && guard++ < 3000) {
      let dt = this.chooseStep(remaining);
      // Never step past a phase transition time boundary we know exactly.
      if (this.phase === 'launch') {
        const until = LAUNCH_ASCENT_TIME - this.met;
        if (until > 0) dt = Math.min(dt, until);
      }
      if (this.phase === 'surface' && this.surfaceTimer > 0) {
        dt = Math.min(dt, Math.max(0.2, Math.min(remaining, this.surfaceTimer)));
      }
      if (dt < 1e-5) break;

      this._prepareStep(dt);
      if (this.phase === 'launch') {
        // Massive bodies advance normally; the launch stack follows its
        // guidance reference. The stack is a massless test particle and does
        // not affect the planets.
        this.world.step(dt, new Map());
        this._updateLaunchPath(dt);
      } else if (this.phase === 'ascent') {
        this.world.step(dt, this.thrustAccels);
        this._updateLunarAscent(dt);
      } else {
        this.world.step(dt, this.thrustAccels);
      }
      this.met += dt;
      this.world.t = this.met;
      this._postStep(dt);
      remaining -= dt;
      if (this.phaseChangeSeq !== seq) break;
      if (this.complete) break;
    }
    this._refreshFrame();
    this._updateTelemetry();
  }

  // =========================================================================
  // Per-step flight control
  // =========================================================================

  _prepareStep(dt) {
    this.thrustAccels = new Map();
    this.primary.throttle = 0;
    this.lm.throttle = 0;
    this.heating = 0;

    if (this.phase === 'launch') {
      const stage = this._launchStage();
      this.primaryThrottle = stage !== null ? 1 : 0;
      this._setStageMass(stage);
      return;
    }

    if (this.phase === 'descent') {
      const siteDir = this.frame.lunarSiteDir;
      const g = descentGuidance(
        { pos: this.lm.pos, vel: this.lm.vel },
        { pos: this.moon.pos, vel: this.moon.vel, mu: MOON.mu, radius: MOON.radius },
        siteDir,
        { maxAccel: 4.2 },
      );
      this.lmThrustVal = g;
      const accel = g.accel;
      this.thrustAccels.set('lm', accel);
      this.lm.throttle = g.throttle;
      this.lmThrustDir.copy(accel).normalize();
      this.lm.dvUsed += accel.length() * dt;
      if (this.descentInfo) {
        this.descentInfo.dvUsed = this.lm.dvUsed;
        this.descentInfo.program = g.program;
        this.subphase = g.phase;
      }
      this.agc.lights.compActy = true;
      if (this.descentInfo && !this.eventFlags['1202'] && g.altitude < 9500) {
        this.eventFlags['1202'] = true;
        this.agc.triggerAlarm('1202', 'EXECUTIVE OVERFLOW · NO CORE SET AVAILABLE');
        this.log('PROG ALARM 1202 — executive overflow. Guidance continues (GO).', 'alarm');
        this.emit('alarm', { code: '1202' });
      }
      return;
    }

    if (this.phase === 'reentry') {
      this._applyReentryForces(dt);
      return;
    }

    if (this.phase === 'rendezvous') {
      this._applyRendezvous(dt);
      return;
    }

    if (this.phase === 'lunar-orbit' || this.phase === 'translunar') {
      // small RCS/no thrust; capture burns are impulsive
    }

    if (this.phase === 'return') {
      // drag is applied in the reentry sub-phase
    }
  }

  _postStep(dt) {
    this._maybeTriggerMilestones(dt);

    switch (this.phase) {
      case 'launch': {
        if (this.met >= LAUNCH_ASCENT_TIME - 1e-6) this._insertEarthOrbit();
        // Staging
        if (!this.eventFlags.SIC && this.met >= 160) {
          this.eventFlags.SIC = true;
          this.primaryParts.sIC = false;
          this.primaryParts.les = false;
          this.log('S-IC cutoff · stage separation', 'stage');
          this.emit('staging', { stage: 'S-IC' });
        }
        if (!this.eventFlags.SII && this.met >= 470) {
          this.eventFlags.SII = true;
          this.primaryParts.sII = false;
          this.log('S-II cutoff · S-IVB ignition', 'stage');
          this.emit('staging', { stage: 'S-II' });
        }
        break;
      }
      case 'leo': {
        if (!this.eventFlags.tli) {
          if (this.tliMet == null) this._scheduleTLI();
          else if (this.met >= this.tliMet - 4) {
            this.eventFlags.tli = true;
            this._translunarInjection();
          }
        }
        break;
      }
      case 'translunar': {
        if (this.translunar) {
          if (this.translunar.mcc1Met != null && this.met >= this.translunar.mcc1Met) {
            this.translunar.mcc1Met = null;
            this._midcourseCorrection('MCC-2');
          }
          if (this.translunar.mcc2Met != null && this.met >= this.translunar.mcc2Met) {
            this.translunar.mcc2Met = null;
            this._midcourseCorrection('MCC-3');
          }
          this._lunarApproach(this.met);
        }
        break;
      }
      case 'lunar-orbit': {
        if (this.nextTeiMet != null) {
          if (this.met >= this.nextTeiMet - 15) this._jettisonLM();
          if (this.met >= this.nextTeiMet) {
            this.nextTeiMet = null;
            this._translunarOrbitTEI();
          }
          break;
        }
        this._lunarOrbitPhase(dt);
        break;
      }
      case 'docked': {
        if (this.nextTeiMet != null) {
          if (this.met >= this.nextTeiMet - 15) this._jettisonLM();
          if (this.met >= this.nextTeiMet) {
            this.nextTeiMet = null;
            this._translunarOrbitTEI();
          }
        }
        break;
      }
      case 'descent': {
        const g = this.lmThrustVal;
        if (g && g.touchdown) this._touchdown();
        break;
      }
      case 'surface': {
        this.surfaceTimer -= dt;
        if (!this.flagDeployed && this.surfaceTimer < 260) {
          this.flagDeployed = true;
          this.emit('flag', {});
          this.log('EVA · flag deployed. One small step…', 'info');
        }
        if (this.surfaceTimer <= 0) this._startLunarAscent();
        break;
      }
      case 'ascent': {
        if (this.met - this.ascentInfo.startMet >= LUNAR_ASCENT_TIME - 1e-6) {
          this._finishLunarAscent();
        }
        break;
      }
      case 'rendezvous': {
        this._rendezvousPhase(dt);
        break;
      }
      case 'return': {
        if (this.returnInfo && this.returnInfo.mccPending && this.met >= this.returnInfo.mccMet) {
          this.returnInfo.mccPending = false;
          this._earthReturnMCC('RETURN MCC-1');
        }
        if (this.returnInfo && this.returnInfo.mcc2Pending && this.met >= this.returnInfo.mcc2Met) {
          this.returnInfo.mcc2Pending = false;
          this._earthReturnMCC('RETURN MCC-2');
        }
        const alt = this.primary.pos.distanceTo(this.earth.pos) - EARTH.radius;
        if (!this.eventFlags.entry && alt < 140e3) {
          this.eventFlags.entry = true;
          this._beginReentry();
        }
        break;
      }
      case 'reentry': {
        const alt = this.primary.pos.distanceTo(this.earth.pos) - EARTH.radius;
        const relV = this.primary.vel.clone().sub(this.earth.vel);
        if (!this.parachute && alt < 7.2e3) {
          this.parachute = true;
          this.log('Drogue / main parachutes deployed', 'info');
          this.emit('chute', {});
        }
        if (alt <= 0.5 || this.completeSplash) {
          this._splashdown();
        }
        // expose plasma intensity for the renderer
        const speed = relV.length();
        this.heating = clamp((speed - 1800) / 9000, 0, 1)
          * smoothstep(120e3, 60e3, alt) * smoothstep(0, 4e3, alt)
          * (this.parachute ? 0 : 1);
        break;
      }
      default:
        break;
    }
  }

  _maybeTriggerMilestones() {
    if (!this.eventFlags.tliDock && this.phase === 'translunar' && this.translunar) {
      if (this.met >= this.translunar.dockMet) {
        this.eventFlags.tliDock = true;
        this.primaryModel = 'csm';
        this.lmMode = 'docked';
        this.primaryParts.sIVB = false;
        this.primary.dvUsed = 0;
        this.primary.dvBudget = 2800;
        this.log('Transposition, docking & LM extraction complete', 'info');
        this.emit('docking', { met: this.met });
      }
    }
    if (this.burn && this.met >= this.burn.endMet && !this.burn.done) {
      this.burn.done = true;
      this.primaryThrottle = 0;
    }
  }

  // =========================================================================
  // Launch & ascent
  // =========================================================================

  _launchStage() {
    if (this.met < 160) return 0;
    if (this.met < 470) return 1;
    if (this.met < LAUNCH_ASCENT_TIME) return 2;
    return null;
  }

  _launchSample() {
    return this.launchAscent.sample(
      Math.min(this.met, LAUNCH_ASCENT_TIME),
      this.earth.pos,
      this.earth.vel,
    );
  }

  _updateLaunchPath(dt = 0) {
    const s = this._launchSample();
    this.primary.pos.copy(s.pos);
    this.primary.vel.copy(s.vel);
    const g = this.earth.pos.clone().sub(this.primary.pos).normalize()
      .multiplyScalar(EARTH.mu / this.primary.pos.distanceToSquared(this.earth.pos));
    const thrustVec = s.relAcc.clone().sub(g);
    this.primaryThrustDir.copy(thrustVec).normalize();
    if (dt > 0) {
      const dvStep = thrustVec.length() * dt;
      this.primary.dvUsed += dvStep;
      this.dvUsed += dvStep;
    }
  }

  _insertEarthOrbit() {
    const final = this.launchAscent.finalState(this.earth.pos, this.earth.vel);
    this.primary.pos.copy(final.pos);
    this.primary.vel.copy(final.vel);
    this.primary.active = true;
    this.primary.dvUsed = 0;
    this.primary.dvBudget = 3400;
    this.primaryParts.sIC = false;
    this.primaryParts.sII = false;
    this.primaryParts.sIVB = true;
    this.primaryParts.les = false;
    this.primaryModel = 'saturn';
    this.primaryThrottle = 0;
    this.phase = 'leo';
    this.act = 'tli';
    this.agc.resetForPhase('leo');
    this.eventFlags.tli = false;
    this._scheduleTLI();
    this.log('P11 · Earth orbit insertion. Parking orbit 185 km.', 'success');
    this.emit('phase', { phase: this.phase, act: this.act });
    this.emit('orbitInsertion', { met: this.met });
    this._refreshFrame();
  }

  // =========================================================================
  // TLI & translunar coast
  // =========================================================================

  /**
   * Pick a TLI departure point inside the next parking orbit and the best
   * 55–85 hour lunar transfer. Targeting uses the cached N-body ephemeris,
   * then the actual burn is re-solved from the live state when it happens.
   */
  _scheduleTLI() {
    const earthNow = this.earth;
    const r0 = this.primary.pos.clone().sub(earthNow.pos);
    const v0 = this.primary.vel.clone().sub(earthNow.vel);
    const hHint = new Vector3().crossVectors(r0, v0).normalize();
    const period = this.lunarOrbit ? 5400 : 5400;
    let best = null;
    for (let dep = 0; dep <= period; dep += 120) {
      const st = propagateTwoBody(r0, v0, dep, EARTH.mu);
      for (let hours = 55; hours <= 88; hours += 1) {
        const tof = hours * HOUR;
        const arrival = this.met + dep + tof;
        if (arrival > 10.8 * DAY) continue;
        const moonFuture = this.ephemeris.sample('moon', arrival);
        const earthFuture = this.ephemeris.sample('earth', arrival);
        const target = moonFuture.pos.clone().sub(earthFuture.pos);
        for (const direction of [1, -1]) {
          const lam = solveLambert(st.pos, target, tof, EARTH.mu, hHint.clone().multiplyScalar(direction));
          if (!lam) continue;
          const radial = lam.v1.dot(st.pos.clone().normalize());
          if (radial < -120) continue;
          const dv = lam.v1.distanceTo(st.vel);
          // Prefer a little margin: penalise very long coasts infinitesimally.
          const score = dv + hours * 0.15;
          if (!best || score < best.score) {
            best = { dep, tof, hours, dv, score, direction };
          }
        }
      }
    }
    if (!best) {
      this.tliMet = this.met + 600;
      this.tliTof = 72 * HOUR;
      this.log('TLI window search inconclusive. Re-trying in 10 minutes.', 'warn');
      return;
    }
    this.tliMet = this.met + best.dep;
    this.tliTof = best.tof;
    this.act = 'tli';
    this.log(
      `TLI window acquired · depart ${best.dep < 1 ? 'now' : `${(best.dep / 60).toFixed(0)} min`} · ${best.hours} h coast.`,
      'info',
    );
  }

  _translunarInjection() {
    const met = this.met;
    const earthNow = this.earth;
    const r1 = this.primary.pos.clone().sub(earthNow.pos);
    const v1 = this.primary.vel.clone().sub(earthNow.vel);
    const hHint = new Vector3().crossVectors(r1, v1).normalize();
    const tof = this.tliTof || 72 * HOUR;
    const arrival = met + tof;
    const moonFuture = this.ephemeris.sample('moon', arrival);
    const earthFuture = this.ephemeris.sample('earth', arrival);
    const r2Center = moonFuture.pos.clone().sub(earthFuture.pos);
    let lam = solveLambert(r1, r2Center, tof, EARTH.mu, hHint);
    if (!lam) {
      this.log('TLI targeting failure at the ignition point. Re-scheduling.', 'error');
      this.tliMet = null;
      this.eventFlags.tli = false;
      return;
    }

    // Aim off the Moon's centre with a B-plane offset sized for a 110 km
    // perilune, using the arrival hyperbolic excess velocity.
    let targetRel = r2Center.clone();
    let aimOffsetDir = new Vector3(1, 0, 0);
    let aimOffset = 0;
    for (let i = 0; i < 3; i++) {
      const moonRelVel = moonFuture.vel.clone().sub(earthFuture.vel);
      const vInf = lam.v2.clone().sub(moonRelVel);
      const hTrans = new Vector3().crossVectors(r1, targetRel).normalize();
      aimOffsetDir = new Vector3().crossVectors(vInf, hTrans);
      if (aimOffsetDir.lengthSq() < 1e-8) aimOffsetDir = new Vector3().crossVectors(vInf, hHint);
      if (aimOffsetDir.lengthSq() < 1e-8) aimOffsetDir.set(0, 1, 0);
      aimOffsetDir.normalize();
      const rp = MOON.radius + LUNAR_ORBIT_ALT;
      const b = rp * Math.sqrt(1 + 2 * MOON.mu / (rp * Math.max(vInf.lengthSq(), 1e-4)));
      aimOffset = Math.min(b, 2.5e7);
      targetRel = r2Center.clone().addScaledVector(aimOffsetDir, aimOffset);
      const next = solveLambert(r1, targetRel, tof, EARTH.mu, hHint);
      if (!next) break;
      lam = next;
    }
    const dv = lam.v1.clone().sub(v1);
    this.primaryThrustDir.copy(dv).normalize();
    this.primary.vel.copy(earthNow.vel.clone().add(lam.v1));
    this.dvUsed += dv.length();
    this.primary.dvUsed += dv.length();
    this._burnVisual('TLI · S-IVB', 25);
    this.translunar = {
      arrivalMet: arrival,
      tof,
      aimDir: aimOffsetDir.clone(),
      aimOffset,
      targetAbs: moonFuture.pos.clone().addScaledVector(aimOffsetDir, aimOffset),
      mcc1Met: met + 10 * HOUR,
      mcc2Met: met + 28 * HOUR,
      dockMet: met + 110,   // compressed transposition & docking window
      trimmed: false,
      captured: false,
      periapsisDone: false,
    };
    this.nextMccMet = this.translunar.mcc1Met;
    this.phase = 'translunar';
    this.act = 'tli';
    this.agc.resetForPhase('translunar');
    this.primary.mass = 52000;
    this.log(`TLI · S-IVB burn. Translunar injection Δv ${(dv.length() / 1000).toFixed(2)} km/s.`, 'success');
    this.emit('burn', { label: 'TLI', dv: dv.length(), met });
    this.emit('phase', { phase: this.phase, act: this.act });
    this._refreshFrame();
  }

  _midcourseCorrection(label) {
    const t = this.translunar;
    if (!t) return;
    const earthNow = this.earth;
    const earthFuture = this.ephemeris.sample('earth', t.arrivalMet);
    const r1 = this.primary.pos.clone().sub(earthNow.pos);
    const v1 = this.primary.vel.clone().sub(earthNow.vel);
    const targetRel = t.targetAbs.clone().sub(earthFuture.pos);
    const tof = t.arrivalMet - this.met;
    if (tof <= 0) return;
    const hHint = new Vector3().crossVectors(r1, v1).normalize();
    const lam = solveLambert(r1, targetRel, tof, EARTH.mu, hHint);
    if (!lam) return;
    const dv = lam.v1.clone().sub(v1);
    this.primaryThrustDir.copy(dv).normalize();
    this.primary.vel.copy(earthNow.vel.clone().add(lam.v1));
    this.dvUsed += dv.length();
    this.primary.dvUsed += dv.length();
    if (dv.length() > 0.15) {
      this._burnVisual(label, 8);
    }
    this.nextMccMet = t.mcc2Met && this.met < t.mcc2Met ? t.mcc2Met : null;
    this.log(`${label} · course correction ${dv.length().toFixed(1)} m/s.`, 'info');
  }

  _lunarApproach() {
    const t = this.translunar;
    if (!t || t.captured) return;
    const relPos = this.primary.pos.clone().sub(this.moon.pos);
    const relVel = this.primary.vel.clone().sub(this.moon.vel);
    const d = relPos.length();
    const h = new Vector3().crossVectors(relPos, relVel).normalize();
    const radial = relPos.dot(relVel);

    if (!t.trimmed && d < 5.5e7) {
      t.trimmed = true;
      this.nextMccMet = null;
      this.log('Lunar approach · acquisition. LOI targeting active.', 'info');
    }

    const alt = d - MOON.radius;
    if (!t.captured && !t.periapsisDone && d < 5.0e7) {
      // Capture at a safe 500 km altitude on the way down, or at periapsis if
      // the approach's low point is higher than that. This guard means the
      // guidance never lets the vehicle reach the surface before the orbit
      // insertion burn.
      if (radial < 0 && alt < LUNAR_ORBIT_ALT) {
        t.periapsisDone = true;
        this._lunarOrbitInsertion(relPos, relVel, h, false);
      } else if (radial >= 0 && t.prevRadial != null && t.prevRadial < 0) {
        t.periapsisDone = true;
        this._lunarOrbitInsertion(relPos, relVel, h, false);
      }
    }
    t.prevRadial = radial;
    t.prevD = d;
  }

  _lunarOrbitInsertion(relPos, relVel, h, emergency = false) {
    const t = this.translunar;
    if (!t || t.captured) return;
    const r = relPos.length();
    const rHat = relPos.clone().normalize();
    const siteDir = this.frame.lunarSiteDir;
    const siteAngle = rHat.dot(siteDir);
    let normal;
    if (siteAngle < 0.995) {
      normal = new Vector3().crossVectors(rHat, siteDir).normalize();
    } else {
      normal = h.clone().normalize();
    }
    let vDir = new Vector3().crossVectors(normal, rHat).normalize();
    if (vDir.dot(relVel) < 0) {
      normal.negate();
      vDir.negate();
    }
    const vCirc = Math.sqrt(MOON.mu / r);
    const desired = vDir.multiplyScalar(vCirc);
    const dv = desired.clone().sub(relVel);
    this.primaryThrustDir.copy(dv).normalize();
    this.primary.vel.copy(this.moon.vel.clone().add(desired));
    this.dvUsed += dv.length();
    this.primary.dvUsed += dv.length();
    t.captured = true;
    this.lunarOrbit = {
      normal,
      radius: r,
      period: TWO_PI * Math.sqrt(r ** 3 / MOON.mu),
      insertedMet: this.met,
    };
    this.phase = 'lunar-orbit';
    this.act = 'loi';
    this.agc.resetForPhase('lunar-orbit');
    this._burnVisual(emergency ? 'EMERGENCY CAPTURE' : 'LOI-2 · SPS', 18);
    this.log(`${emergency ? 'Emergency capture' : 'LOI-2'} · lunar orbit insertion. ${(r / 1e3).toFixed(0)} km radius · Δv ${(dv.length()).toFixed(0)} m/s.`, 'success');
    this.emit('phase', { phase: this.phase, act: this.act });
    this.lunarOrbitSetupMet = this.met;
    this._refreshFrame();
  }

  _lunarOrbitPhase(dt) {
    // Insertion -> undock after a short check-out, then wait for the PDI window.
    if (!this.eventFlags.undocked) {
      if (this.lunarOrbitSetupMet == null) this.lunarOrbitSetupMet = this.met;
      if (this.met - this.lunarOrbitSetupMet > 150) {
        this._undockLM();
      }
      return;
    }
    if (this.phase !== 'lunar-orbit' || this.eventFlags.pdiStarted) return;
    const relPos = this.lm.pos.clone().sub(this.moon.pos);
    const h = this.lunarOrbit ? this.lunarOrbit.normal : new Vector3().crossVectors(
      relPos, this.lm.vel.clone().sub(this.moon.vel),
    ).normalize();
    const ahead = signedAngle(relPos.clone().normalize(), this.frame.lunarSiteDir, h);
    if (ahead < DESCENT_ANGLE && ahead > 0.02) {
      this._startDescent();
    }
  }

  _undockLM() {
    if (this.eventFlags.undocked) return;
    this.eventFlags.undocked = true;
    const lm = this.lm;
    lm.active = true;
    lm.pos.copy(this.primary.pos);
    lm.vel.copy(this.primary.vel);
    // A gentle radial separation.
    const up = lm.pos.clone().sub(this.moon.pos).normalize();
    lm.pos.addScaledVector(up, 18);
    lm.vel.addScaledVector(up, 0.15);
    lm.mass = 15100;
    lm.dvUsed = 0;
    lm.dvBudget = 4300;
    this.lmMode = 'free';
    this.primaryModel = 'csm';
    this.log('LM undocked from Columbia. Eagle is flying free.', 'info');
    this.emit('undock', { met: this.met });
  }

  _startDescent() {
    if (this.eventFlags.pdiStarted) return;
    this.eventFlags.pdiStarted = true;
    this.phase = 'descent';
    this.act = 'descent';
    this.agc.resetForPhase('descent');
    this.descentInfo = {
      startMet: this.met,
      startAlt: this.lm.pos.distanceTo(this.moon.pos) - MOON.radius,
      dvUsed: 0,
      program: 63,
    };
    this.subphase = 'P63';
    this.lm.dvUsed = 0;
    this.lm.dvBudget = 4300;
    this._burnVisual('PDI · DPS', 6);
    this.log('PDI · powered descent initiation. Eagle is go for landing.', 'success');
    this.emit('phase', { phase: this.phase, act: this.act });
    this.emit('pdi', { met: this.met });
  }

  _touchdown() {
    if (this.landed) return;
    this.landed = true;
    this.phase = 'surface';
    this.act = 'descent';
    this.surfaceTimer = 300;
    this.descentInfo.touchdownMet = this.met;
    const up = this.frame.lunarSiteDir.clone();
    this.lm.pos.copy(this.moon.pos).addScaledVector(up, MOON.radius + 0.7);
    // Inertial velocity of the rotating lunar surface at the site.
    const moonSpin = TWO_PI / MOON.rotationPeriod;
    const surfaceVel = new Vector3().crossVectors(this.frame.moonQuat
      ? new Vector3(0, 1, 0).applyQuaternion(this.frame.moonQuat) : Y_AXIS, up)
      .multiplyScalar(MOON.radius * moonSpin);
    this.lm.vel.copy(this.moon.vel).add(surfaceVel);
    this.lm.active = false;
    this.lm.throttle = 0;
    this.lmMode = 'surface';
    this.agc.resetForPhase('surface');
    this.log('CONTACT LIGHT. The Eagle has landed.', 'success');
    this.emit('touchdown', { met: this.met });
    this.emit('phase', { phase: this.phase, act: this.act });
    this._refreshFrame();
  }

  _startLunarAscent() {
    if (this.phase === 'ascent') return;
    this.flagDeployed = true;
    this.phase = 'ascent';
    this.act = 'ascent';
    this.agc.resetForPhase('ascent');
    this.lm.active = false;
    this.lmMode = 'ascent';
    this.lm.mass = 4970;
    this.lm.dvUsed = 0;
    this.lm.dvBudget = 2800;
    const siteDir = this.frame.lunarSiteDir.clone();
    const csmRel = this.primary.pos.clone().sub(this.moon.pos);
    const csmVelRel = this.primary.vel.clone().sub(this.moon.vel);
    let planeNormal = new Vector3().crossVectors(csmRel, csmVelRel).normalize();
    if (Math.abs(siteDir.dot(planeNormal)) > 0.2) {
      planeNormal = new Vector3().crossVectors(siteDir, csmRel).normalize();
    }
    const csmAlt = clamp(csmRel.length() - MOON.radius, 100e3, 750e3);
    const ascentTargetAlt = csmAlt;
    const targetSpeed = Math.sqrt(MOON.mu / (MOON.radius + ascentTargetAlt));
    this.lunarAscent = new AscentPath({
      primaryRadius: MOON.radius,
      primaryMu: MOON.mu,
      siteDir,
      planeNormal,
      targetAltitude: ascentTargetAlt,
      duration: LUNAR_ASCENT_TIME,
      downrangeAngle: targetSpeed * LUNAR_ASCENT_TIME / ((MOON.radius + ascentTargetAlt) * 2.5),
    });
    this.ascentInfo = { startMet: this.met, planeNormal, siteDir, targetAlt: ascentTargetAlt };
    this.log('P12 · LM ascent engine ignition. Liftoff from Tranquility Base.', 'success');
    this.emit('phase', { phase: this.phase, act: this.act });
    this.emit('ascent', { met: this.met });
  }

  _updateLunarAscent(dt = 0) {
    if (!this.lunarAscent) return;
    const t = this.met - this.ascentInfo.startMet;
    const s = this.lunarAscent.sample(t, this.moon.pos, this.moon.vel);
    this.lm.pos.copy(s.pos);
    this.lm.vel.copy(s.vel);
    const g = this.moon.pos.clone().sub(this.lm.pos).normalize()
      .multiplyScalar(MOON.mu / this.lm.pos.distanceToSquared(this.moon.pos));
    const thrustVec = s.relAcc.clone().sub(g);
    this.lmThrustDir.copy(thrustVec).normalize();
    this.lmThrottle = 1;
    this.lm.throttle = 1;
    if (dt > 0) {
      const dvStep = thrustVec.length() * dt;
      this.lm.dvUsed += dvStep;
      this.dvUsed += dvStep;
    }
    // keep the AGC alive with real altitude/velocity
  }

  _finishLunarAscent() {
    const final = this.lunarAscent.finalState(this.moon.pos, this.moon.vel);
    this.lm.pos.copy(final.pos);
    this.lm.vel.copy(final.vel);
    this.lm.active = true;
    this.lmMode = 'free';
    this.lmThrottle = 0;
    this.phase = 'rendezvous';
    this.act = 'ascent';
    this.agc.resetForPhase('rendezvous');
    this.rendezvous = {
      planMet: this.met + 5,
      attempts: 0,
      mode: 'wait',
      docked: false,
    };
    this.log('LM orbital insertion. P20 rendezvous with Columbia.', 'success');
    this.emit('phase', { phase: this.phase, act: this.act });
    this._refreshFrame();
  }

  // =========================================================================
  // Rendezvous & docking
  // =========================================================================

  _rendezvousPlan() {
    const lmRel = this.lm.pos.clone().sub(this.moon.pos);
    const lmVelRel = this.lm.vel.clone().sub(this.moon.vel);
    const csmRel = this.primary.pos.clone().sub(this.moon.pos);
    const csmVelRel = this.primary.vel.clone().sub(this.moon.vel);
    const hHint = new Vector3().crossVectors(lmRel, lmVelRel).normalize();
    let best = null;
    // Search up to 1.5 lunar orbits. The best phasing transfer is often close
    // to one full orbit, where a tiny along-track burn produces a catch-up.
    const tofs = [];
    for (let t = 300; t <= 15000; t += 300) tofs.push(t);
    for (const tof of tofs) {
      const fut = propagateTwoBody(csmRel, csmVelRel, tof, MOON.mu);
      const lam = bestLambert(lmRel, fut.pos, tof, MOON.mu, lmVelRel, hHint);
      if (!lam) continue;
      const el = stateToElements(lmRel, lam.v1, MOON.mu);
      if (el.rp < MOON.radius + 50e3) continue;
      const dv1 = lam.v1.clone().sub(lmVelRel).length();
      const dv2 = lam.v2.clone().sub(fut.vel).length();
      const score = dv1 + 0.6 * dv2 + tof * 0.002;
      if (!best || score < best.score) {
        best = { tof, lam, fut, dv1, dv2, score };
      }
    }
    if (!best) return false;
    const dv = best.lam.v1.clone().sub(lmVelRel);
    this.lmThrustDir.copy(dv).normalize();
    this.lm.vel.add(dv);
    this.lm.dvUsed += dv.length();
    this.dvUsed += dv.length();
    this.rendezvous.mode = 'coast';
    this.rendezvous.arrivalMet = this.met + best.tof;
    this.rendezvous.targetRel = best.fut.pos.clone();
    this.rendezvous.targetVelRel = best.fut.vel.clone();
    this.rendezvous.dv1 = best.dv1;
    this.rendezvous.dv2 = best.dv2;
    this._burnVisual('RENDEZVOUS BURN', 6);
    this.log(`P20 · rendezvous burn ${best.dv1.toFixed(0)} m/s · intercept in ${(best.tof / 60).toFixed(0)} min.`, 'info');
    return true;
  }

  _rendezvousPhase(dt) {
    const r = this.rendezvous;
    if (!r || r.docked) return;
    const d = this.lm.pos.distanceTo(this.primary.pos);
    if (r.mode === 'wait') {
      if (this.met >= r.planMet) {
        if (!this._rendezvousPlan()) r.planMet = this.met + 45;
      }
      return;
    }
    if (r.mode === 'coast' && (this.met >= r.arrivalMet - 20 || d < 4000)) {
      r.mode = 'terminal';
      // A short braking burn at the rendezvous point. Real P20 used a series
      // of TPI/TEI-style burns; we collapse them into one clean velocity match.
      const rel = this.primary.pos.clone().sub(this.lm.pos);
      const relSpeed = this.lm.vel.clone().sub(this.primary.vel).length();
      if (relSpeed > 2) {
        const closing = rel.clone().normalize().multiplyScalar(1.5);
        this.lm.vel.copy(this.primary.vel).add(closing);
        this.lm.dvUsed += relSpeed;
        this.dvUsed += relSpeed;
        this._burnVisual('FINAL BRAKING · RCS', 5);
        this.log(`Terminal braking burn ${relSpeed.toFixed(0)} m/s · range ${(d / 1000).toFixed(1)} km.`, 'info');
      }
    }
  }

  _applyRendezvous(dt) {
    const r = this.rendezvous;
    if (!r || r.docked || r.mode !== 'terminal') return;
    const cs = this.primary;
    const up = this.frame.lunarSiteDir.clone();
    const target = cs.pos.clone().addScaledVector(up, 8);
    const delta = target.clone().sub(this.lm.pos);
    const dist = delta.length();
    if (dist < 1.2) {
      this._dock();
      return;
    }
    const vRel = this.lm.vel.clone().sub(cs.vel);
    const brake = 0.35;
    // velocity profile: close quickly when far, trim to ~0.6 m/s at contact
    const desiredSpeed = Math.min(30, Math.sqrt(2 * brake * Math.max(dist - 1.0, 0.1)) + 0.25);
    const desiredDir = delta.clone().normalize();
    const desiredRel = desiredDir.multiplyScalar(desiredSpeed);
    const corr = desiredRel.sub(vRel).multiplyScalar(0.9);
    corr.clampLength(0, 0.55);
    this.thrustAccels.set('lm', corr);
    this.lm.throttle = clamp(corr.length() / 0.55, 0.1, 1);
    this.lmThrustDir.copy(corr).normalize();
    this.lm.dvUsed += corr.length() * dt;
    this.lm.dvBudget = 2800;
  }

  _dock() {
    if (this.docked) return;
    this.docked = true;
    this.phase = 'docked';
    this.act = 'ascent';
    this.lm.active = false;
    this.lmMode = 'docked';
    this.primaryModel = 'csm';
    this.rendezvous.mode = 'docked';
    this.agc.resetForPhase('rendezvous');
    this.eventFlags.docked = true;
    this.eventFlags.undocked = true;
    this.log('DOCKED. Columbia and Eagle are hard-mated.', 'success');
    this.emit('docked', { met: this.met });
    this.emit('phase', { phase: this.phase, act: this.act });
    this.nextTeiMet = this.met + 180;
  }

  // =========================================================================
  // TEI & return
  // =========================================================================

  _jettisonLM() {
    if (this.eventFlags.lmJettisoned) return;
    this.eventFlags.lmJettisoned = true;
    this.lmMode = 'jettisoned';
    this.log('LM ascent stage jettisoned. Columbia is homeward bound.', 'info');
    this.emit('jettison', { met: this.met });
  }

  _translunarOrbitTEI() {
    // Solve a Lambert Earth-return transfer from the Moon's geocentric position
    // to Earth's entry interface target, then align the lunar-escape burn with
    // the resulting outgoing hyperbolic excess velocity v_inf.
    const moonRel = this.primary.pos.clone().sub(this.moon.pos);
    const rMag = moonRel.length();
    const up = moonRel.clone().normalize();
    const moonVelEarth = this.moon.vel.clone().sub(this.earth.vel);

    let best = null;
    const moonNowEarth = this.moon.pos.clone().sub(this.earth.pos);
    const hEarthHint = new Vector3().crossVectors(moonNowEarth, moonVelEarth).normalize();
    for (let hours = 60; hours <= 82; hours += 2) {
      const tof = hours * HOUR;
      const arrMet = this.met + tof;
      const earthFuture = this.ephemeris.sample('earth', arrMet);
      const targetDir = this._daylitEarthDir(arrMet, 12, -25);
      const targetRel = targetDir.clone().multiplyScalar(EARTH.radius + 60e3);
      const lam = solveLambert(moonNowEarth, targetRel, tof, EARTH.mu, hEarthHint);
      if (!lam) continue;
      const vInf = lam.v1.clone().sub(moonVelEarth);
      const vInfMag = vInf.length();
      if (!best || vInfMag < best.vInfMag) {
        best = {
          arrivalMet: arrMet,
          targetDir,
          targetAbs: earthFuture.pos.clone().add(targetRel),
          vInf,
          vInfMag,
        };
      }
    }

    let escapeDir;
    let vDep;
    if (best) {
      vDep = Math.sqrt(best.vInfMag * best.vInfMag + 2 * MOON.mu / rMag);
      const eHyp = 1 + (rMag * best.vInfMag * best.vInfMag) / MOON.mu;
      const sinDelta = 1 / Math.max(eHyp, 1.001);
      const sHat = best.vInf.clone().normalize();
      escapeDir = sHat.clone().addScaledVector(up, sinDelta).projectOnPlane(up);
      if (escapeDir.lengthSq() < 1e-6) {
        escapeDir = new Vector3().crossVectors(up, this.moon.vel);
      }
      escapeDir.normalize();
    } else {
      const vEsc = Math.sqrt(2 * MOON.mu / rMag);
      vDep = vEsc + 1.15e3;
      const down = moonVelEarth.clone().normalize().negate();
      escapeDir = down.clone().projectOnPlane(up);
      if (escapeDir.lengthSq() < 1e-6) escapeDir = new Vector3().crossVectors(up, this.moon.vel);
      escapeDir.normalize();
    }

    const desiredLunarVel = escapeDir.clone().multiplyScalar(vDep);
    const currentLunarVel = this.primary.vel.clone().sub(this.moon.vel);
    const dv = desiredLunarVel.clone().sub(currentLunarVel);
    this.primaryThrustDir.copy(dv).normalize();
    this.primary.vel.copy(this.moon.vel.clone().add(desiredLunarVel));
    this.dvUsed += dv.length();
    this.primary.dvUsed += dv.length();
    this._burnVisual('TEI · SPS', 25);

    const arrivalMet = best ? best.arrivalMet : this.met + 3.05 * DAY;
    const targetDir = best ? best.targetDir : this._daylitEarthDir(arrivalMet, 12, -25);
    const earthFuture = this.ephemeris.sample('earth', arrivalMet);
    const targetAbs = best ? best.targetAbs : earthFuture.pos.clone().addScaledVector(targetDir, EARTH.radius + 120e3);
    this.returnInfo = {
      arrivalMet,
      targetAbs,
      targetDir,
      mccPending: true,
      mccMet: this.met + 10 * HOUR,
      mcc2Pending: true,
      mcc2Met: arrivalMet - 12 * HOUR,
      startedMet: this.met,
      phase: 'escape',
    };
    this.phase = 'return';
    this.act = 'return';
    this.agc.resetForPhase('return');
    this.log(`TEI · SPS burn Δv ${(dv.length() / 1000).toFixed(2)} km/s. Returning to Earth.`, 'success');
    this.emit('phase', { phase: this.phase, act: this.act });
    this.emit('tei', { met: this.met, dv: dv.length() });
    this._refreshFrame();
  }

  _earthReturnMCC(label = 'RETURN MCC') {
    const r = this.returnInfo;
    if (!r) return;
    const tof = r.arrivalMet - this.met;
    if (tof <= 0) return;
    const earthNow = this.earth;
    const earthFuture = this.ephemeris.sample('earth', r.arrivalMet);
    const r1 = this.primary.pos.clone().sub(earthNow.pos);
    const v1 = this.primary.vel.clone().sub(earthNow.vel);
    const targetRel = r.targetAbs.clone().sub(earthFuture.pos);
    const hHint = new Vector3().crossVectors(r1, v1).normalize();
    const lam = solveLambert(r1, targetRel, tof, EARTH.mu, hHint);
    if (!lam) return;
    const dv = lam.v1.clone().sub(v1);
    if (dv.length() > 12e3) {
      this.log(`${label} rejected — solution outside SPS budget. Continuing ballistic.`, 'warn');
      return;
    }
    this.primary.vel.copy(earthNow.vel.clone().add(lam.v1));
    this.dvUsed += dv.length();
    this.primary.dvUsed += dv.length();
    this.log(`${label} · Earth entry aligned (${(dv.length()).toFixed(0)} m/s).`, 'info');
    this._burnVisual(label, 6);
    r.phase = 'coast';
  }

  _beginReentry() {
    this.phase = 'reentry';
    this.act = 'return';
    this.primaryModel = 'cm';
    this.primaryParts.sm = false;
    this.agc.resetForPhase('reentry');
    this.parachute = false;
    // Apollo flew a lifting entry. The ballistic sim uses a guided entry-
    // interface condition: preserve speed but flatten the flight-path angle to
    // about -6.5°, which gives a proper multi-minute plasma corridor instead
    // of a vertical plunge. (CM_ENTRY_DIGITAL_AUTOPILOT.agc, P61)
    const relPos = this.primary.pos.clone().sub(this.earth.pos);
    const relVel = this.primary.vel.clone().sub(this.earth.vel);
    const speed = relVel.length();
    const up = relPos.clone().normalize();
    let horizontal = relVel.clone().projectOnPlane(up);
    if (horizontal.lengthSq() < 100) {
      horizontal = new Vector3().crossVectors(Y_AXIS, up).normalize();
    } else {
      horizontal.normalize();
    }
    const gamma = -6.5 * DEG;
    const entryVel = horizontal.multiplyScalar(Math.cos(gamma) * speed)
      .addScaledVector(up, Math.sin(gamma) * speed);
    this.primary.vel.copy(this.earth.vel).add(entryVel);
    this.heating = 0.7;
    this.log('ENTRY INTERFACE · 122 km. CM separated; entry guidance set.', 'warn');
    this.emit('phase', { phase: this.phase, act: this.act });
    this.emit('entry', { met: this.met });
  }

  _applyReentryForces(dt) {
    const earth = this.earth;
    const relPos = this.primary.pos.clone().sub(earth.pos);
    const alt = relPos.length() - EARTH.radius;
    const omega = Y_AXIS.clone().multiplyScalar(TWO_PI / EARTH.rotationPeriod);
    const airVel = earth.vel.clone().add(new Vector3().crossVectors(omega, relPos));
    const vRel = this.primary.vel.clone().sub(airVel);
    const speed = vRel.length();
    const rho = atmosphereDensity(alt);
    const bc = this.parachute ? 7 : 300;
    let aDrag = new Vector3();
    if (rho > 0 && speed > 0.2) {
      aDrag = vRel.clone().multiplyScalar(-0.5 * rho * speed / bc);
      const maxDrag = this.parachute ? 12 : 80;
      if (aDrag.length() > maxDrag) aDrag.setLength(maxDrag);
    }
    this.thrustAccels.set('primary', aDrag);
    this.heating = clamp((speed - 1800) / 9000, 0, 1)
      * smoothstep(120e3, 45e3, alt) * smoothstep(0, 3e3, alt) * (this.parachute ? 0 : 1);
  }

  _splashdown() {
    if (this.complete) return;
    this.complete = true;
    this.completeSplash = true;
    this.phase = 'complete';
    this.act = 'complete';
    this.primaryModel = 'cm';
    this.primaryParts.sm = false;
    const dir = this.primary.pos.clone().sub(this.earth.pos).normalize();
    this.primary.pos.copy(this.earth.pos).addScaledVector(dir, EARTH.radius + 0.8);
    this.primary.vel.copy(this.earth.vel);
    this.primary.active = false;
    this.primaryThrottle = 0;
    this.lmMode = 'jettisoned';
    this.splashdown = {
      met: this.met,
      latLon: dirToLatLon(dir),
      pos: this.primary.pos.clone(),
    };
    this.agc.resetForPhase('complete');
    this.log('SPLASHDOWN · Apollo 11 is safely home.', 'success');
    this.emit('splashdown', { met: this.met });
    this.emit('phase', { phase: this.phase, act: this.act });
    this.emit('complete', { met: this.met });
  }

  // =========================================================================
  // Mission reset and scrubber jumps
  // =========================================================================

  _resetCommon(met) {
    this.met = met;
    this.world.t = met;
    this.phaseChangeSeq++;
    this.complete = false;
    this.completeSplash = false;
    this.docked = false;
    this.landed = false;
    this.flagDeployed = false;
    this.splashdown = null;
    this.heating = 0;
    this.parachute = false;
    this.burn = null;
    this.tliMet = null;
    this.tliTof = null;
    this.nextMccMet = null;
    this.timedTeiMet = null;
    this.nextTeiMet = null;
    this.translunar = null;
    this.returnInfo = null;
    this.rendezvous = null;
    this.ascentInfo = null;
    this.lunarAscent = null;
    this.descentInfo = null;
    this.lunarOrbit = null;
    this.lunarOrbitSetupMet = null;
    this.surfaceTimer = 0;
    this.eventFlags = {};
    this.primary.active = true;
    this.primary.pos.set(0, 0, 0);
    this.primary.vel.set(0, 0, 0);
    this.primary.dvUsed = 0;
    this.primary.dvBudget = 9400;
    this.lm.active = false;
    this.lm.pos.copy(this.primary.pos);
    this.lm.vel.copy(this.primary.vel);
    this.lm.dvUsed = 0;
    this.lm.dvBudget = 4300;
    this.primaryModel = 'saturn';
    this.lmMode = 'stowed';
    this.primaryParts = {
      sIC: true, sII: true, sIVB: true, les: true, csm: true, sm: true,
    };
    this.primaryThrottle = 0;
    this.lmThrottle = 0;
    this.dvUsed = 0;

    for (const b of this.world.bodies) {
      const s = this.ephemeris.sample(b.id, met);
      b.pos.copy(s.pos);
      b.vel.copy(s.vel);
    }
    this._refreshFrame();
  }

  resetToPrelaunch() {
    this._resetCommon(0);
    this.phase = 'prelaunch';
    this.act = 'prelaunch';
    this.agc.resetForPhase('prelaunch');
    this.primary.pos.copy(this.frame.earthSitePos);
    this.primary.vel.copy(this.earth.vel);
    this.primaryModel = 'saturn';
    this.lmMode = 'stowed';
    this._refreshFrame();
    this._updateTelemetry();
  }

  beginLaunch() {
    if (this.phase === 'prelaunch') {
      this.phase = 'launch';
      this.act = 'launch';
      this.agc.resetForPhase('launch');
      this.log('LIFTOFF · Saturn V cleared the tower.', 'success');
      this.emit('phase', { phase: this.phase, act: this.act });
      this.emit('liftoff', { met: this.met });
    }
  }

  requestAscent() {
    if (this.landed && this.phase === 'surface') this.surfaceTimer = 0;
  }

  jumpTo(id) {
    const phase = PHASES.find((p) => p.id === id);
    if (!phase) return;
    this.emit('jumpStart', { id });
    switch (id) {
      case 'prelaunch': {
        this.resetToPrelaunch();
        this.log('Time jump · Prelaunch / Pad 39A', 'info');
        break;
      }
      case 'launch': {
        this._resetCommon(0);
        this.phase = 'launch';
        this.act = 'launch';
        this.primary.pos.copy(this.frame.earthSitePos);
        this.primary.vel.copy(this.earth.vel);
        this.primaryModel = 'saturn';
        this.primaryParts = { sIC: true, sII: true, sIVB: true, les: true, csm: true, sm: true };
        this.lmMode = 'stowed';
        this.agc.resetForPhase('launch');
        this.log('Time jump · Launch. Saturn V is cleared for flight.', 'info');
        break;
      }
      case 'tli': {
        const met = Math.max(0, HISTORIC_EVENTS.tliIgnition - 30);
        this._resetCommon(met);
        this._configureLEO(met);
        this.phase = 'leo';
        this.act = 'tli';
        this.agc.resetForPhase('leo');
        this._scheduleTLI();
        this.log('Time jump · Earth parking orbit. TLI is imminent.', 'info');
        break;
      }
      case 'loi': {
        const met = 271000;
        this._resetCommon(met);
        this._configureLunarApproach(met);
        this.phase = 'translunar';
        this.act = 'loi';
        this.agc.resetForPhase('translunar');
        this.log('Time jump · Lunar approach. LOI targeting is active.', 'info');
        break;
      }
      case 'descent': {
        const met = 278800;
        this._resetCommon(met);
        this._configureDescentStart(met);
        this.log('Time jump · Powered descent. PDI in lunar orbit.', 'info');
        break;
      }
      case 'ascent': {
        const met = 282000;
        this._resetCommon(met);
        this._configureAscentStart(met);
        this.log('Time jump · Lunar surface. Ascent stage standing by.', 'info');
        break;
      }
      case 'return': {
        const met = 486900;
        this._resetCommon(met);
        this._configureLunarOrbit(met);
        this.eventFlags.undocked = true;
        this.eventFlags.docked = true;
        this.eventFlags.lmJettisoned = true;
        this.lmMode = 'jettisoned';
        this.primaryModel = 'csm';
        this.nextTeiMet = met + 20;
        this.phase = 'lunar-orbit';
        this.act = 'return';
        this.agc.resetForPhase('lunar-orbit');
        this.log('Time jump · Lunar orbit. TEI burn is being configured.', 'info');
        break;
      }
      case 'reentry': {
        const met = 699700;
        this._resetCommon(met);
        this._configureReentry(met);
        this.log('Time jump · Entry interface. CM is go for reentry.', 'info');
        break;
      }
      default:
        break;
    }
    this._refreshFrame();
    this._updateTelemetry();
    this.emit('phase', { phase: this.phase, act: this.act });
    this.emit('jumpEnd', { id });
    this.phaseChangeSeq++;
  }

  _configureLEO(met) {
    const n = this.leoNormal.clone();
    const earthPos = this.earth.pos;
    const earthVel = this.earth.vel;
    const moonRel = this.moon.pos.clone().sub(earthPos);
    let ref = moonRel.clone().projectOnPlane(n);
    if (ref.lengthSq() < 1e-8) ref = this.siteDir0.clone();
    ref.normalize();
    const refAngle = new Vector3().crossVectors(ref, n);
    const posDir = refAngle.clone().multiplyScalar(Math.sin(0.55)).addScaledVector(ref, Math.cos(0.55)).normalize();
    const r = EARTH.radius + EARTH_PARK_ALT;
    const rHat = posDir.clone().projectOnPlane(n).normalize();
    const tangent = new Vector3().crossVectors(n, rHat).normalize();
    const vCirc = Math.sqrt(EARTH.mu / r);
    this.primary.pos.copy(earthPos).addScaledVector(rHat, r);
    this.primary.vel.copy(earthVel).addScaledVector(tangent, vCirc);
    this.primary.mass = 120000;
    this.primary.dvUsed = 0;
    this.primary.dvBudget = 3400;
    this.primaryModel = 'saturn';
    this.primaryParts = { sIC: false, sII: false, sIVB: true, les: false, csm: true, sm: true };
    this.lmMode = 'stowed';
    this.phase = 'leo';
  }

  _configureLunarApproach(met) {
    const n = new Vector3().crossVectors(
      this.moon.pos.clone().sub(this.earth.pos),
      this.moon.vel.clone().sub(this.earth.vel),
    ).normalize();
    const siteLocal = this.frame.lunarSiteLocal;
    const moonQuat = this.frame.moonQuat;
    const siteDir = siteLocal.clone().applyQuaternion(moonQuat).normalize();
    // Build a hyperbolic approach that passes 110 km above the site.
    const rp = MOON.radius + LUNAR_ORBIT_ALT;
    const vInf = 950;
    const a = -MOON.mu / (vInf * vInf);
    const e = 1 - rp / a;
    const p = rp * (1 + e);
    const r = 5_000e3;
    const cosNu = (p / r - 1) / e;
    const nu = -Math.acos(clamp(cosNu, -1, 1));
    const hHat = new Vector3().crossVectors(siteDir, new Vector3(0, 1, 0)).normalize();
    // Use a plane containing the site and roughly the ecliptic tangent.
    let tangentGuess = new Vector3().crossVectors(n, siteDir).normalize();
    if (tangentGuess.lengthSq() < 1e-8) tangentGuess = new Vector3().crossVectors(Y_AXIS, siteDir).normalize();
    const h = new Vector3().crossVectors(siteDir, tangentGuess).normalize();
    const qDir = new Vector3().crossVectors(h, siteDir).normalize();
    const rr = p / (1 + e * Math.cos(nu));
    const posRel = siteDir.clone().multiplyScalar(rr * Math.cos(nu)).addScaledVector(qDir, rr * Math.sin(nu));
    const vScale = Math.sqrt(MOON.mu / p);
    const velRel = siteDir.clone().multiplyScalar(-vScale * Math.sin(nu)).addScaledVector(qDir, vScale * (e + Math.cos(nu)));
    this.primary.pos.copy(this.moon.pos).add(posRel);
    this.primary.vel.copy(this.moon.vel).add(velRel);
    this.primary.mass = 52000;
    this.primaryModel = 'csm';
    this.lmMode = 'docked';
    this.primaryParts.sIC = false;
    this.primaryParts.sII = false;
    this.primaryParts.sIVB = false;
    this.primaryParts.les = false;
    this.translunar = {
      arrivalMet: met + 3600,
      trimmed: false,
      captured: false,
      periapsisDone: false,
      targetAbs: this.moon.pos.clone(),
      dockMet: met - 1,
    };
    this.eventFlags.tliDock = true;
    this.nextMccMet = null;
  }

  _configureLunarOrbit(met, angleFromSite = 0) {
    const siteDir = this.frame.lunarSiteDir;
    const east = new Vector3().crossVectors(Y_AXIS, siteDir).normalize();
    if (east.lengthSq() < 1e-6) east.set(0, 0, 1);
    const n = new Vector3().crossVectors(siteDir, east).normalize();
    const r = MOON.radius + LUNAR_ORBIT_ALT;
    const posDir = rotateAround(siteDir, n, angleFromSite);
    const tangent = new Vector3().crossVectors(n, posDir).normalize();
    const vCirc = Math.sqrt(MOON.mu / r);
    this.primary.pos.copy(this.moon.pos).addScaledVector(posDir, r);
    this.primary.vel.copy(this.moon.vel).addScaledVector(tangent, vCirc);
    this.primary.mass = 52000;
    this.primary.dvUsed = 0;
    this.primary.dvBudget = 2800;
    this.primaryModel = 'csm';
    this.lmMode = 'docked';
    this.primaryParts.sIVB = false;
    this.lunarOrbit = { normal: n, radius: r, period: TWO_PI * Math.sqrt(r ** 3 / MOON.mu), insertedMet: met };
  }

  _configureDescentStart(met) {
    const siteDir = this.frame.lunarSiteDir;
    const r = MOON.radius + LUNAR_ORBIT_ALT;
    // Assemble an orbital plane that contains the site. Use a normal that is
    // close to the Moon's orbital normal but rotated to pass over the site.
    const up = siteDir.clone();
    const east = new Vector3().crossVectors(Y_AXIS, up).normalize();
    if (east.lengthSq() < 1e-6) east.set(0, 0, 1);
    const n = new Vector3().crossVectors(up, east).normalize();
    // Put the LM 22 degrees up-orbit of the site.
    const posDir = rotateAround(up, n, -DESCENT_ANGLE);
    const tangent = new Vector3().crossVectors(n, posDir).normalize();
    const vCirc = Math.sqrt(MOON.mu / r);
    this._configureLunarOrbit(met, 0);
    this.lunarOrbit.normal.copy(n);
    const csmDir = rotateAround(up, n, 2.0 * DEG);
    const csmTan = new Vector3().crossVectors(n, csmDir).normalize();
    this.primary.pos.copy(this.moon.pos).addScaledVector(csmDir, r);
    this.primary.vel.copy(this.moon.vel).addScaledVector(csmTan, vCirc);
    this.lm.active = true;
    this.lm.pos.copy(this.moon.pos).addScaledVector(posDir, r).addScaledVector(up, 20);
    this.lm.vel.copy(this.moon.vel).addScaledVector(tangent, vCirc);
    this.lm.mass = 15100;
    this.lm.dvBudget = 4300;
    this.lm.dvUsed = 0;
    this.lmMode = 'free';
    this.primaryModel = 'csm';
    this.eventFlags.undocked = true;
    this.phase = 'descent';
    this.act = 'descent';
    this.agc.resetForPhase('descent');
    this.descentInfo = { startMet: met, dvUsed: 0, program: 63 };
    this.subphase = 'P63';
    this.eventFlags.pdiStarted = true;
    this._burnVisual('PDI · DPS', 5);
    this.emit('phase', { phase: this.phase, act: this.act });
    this.emit('pdi', { met: this.met });
  }

  _configureAscentStart(met) {
    // Place the CSM in a circular orbit that passes over the landing site.
    const r = MOON.radius + LUNAR_ORBIT_ALT;
    const siteDir = this.frame.lunarSiteDir;
    const east = new Vector3().crossVectors(Y_AXIS, siteDir).normalize();
    if (east.lengthSq() < 1e-6) east.set(0, 0, 1);
    const n = new Vector3().crossVectors(siteDir, east).normalize();
    this.lunarOrbit = { normal: n, radius: r, period: TWO_PI * Math.sqrt(r ** 3 / MOON.mu), insertedMet: met };
    this.primary.pos.copy(this.moon.pos).addScaledVector(rotateAround(siteDir, n, 0.6), r);
    this.primary.vel.copy(this.moon.vel).addScaledVector(
      new Vector3().crossVectors(n, rotateAround(siteDir, n, 0.6)).normalize(),
      Math.sqrt(MOON.mu / r),
    );
    this.primary.mass = 52000;
    this.primary.dvUsed = 0;
    this.primary.dvBudget = 2800;
    this.lm.active = false;
    this.lm.pos.copy(this.moon.pos).addScaledVector(siteDir, MOON.radius + 0.7);
    this.lm.vel.copy(this.moon.vel);
    this.lm.mass = 15100;
    this.lmMode = 'surface';
    this.primaryModel = 'csm';
    this.primaryParts.sIC = false;
    this.primaryParts.sII = false;
    this.primaryParts.sIVB = false;
    this.primaryParts.les = false;
    this.eventFlags.undocked = true;
    this.eventFlags.tliDock = true;
    this.phase = 'surface';
    this.act = 'ascent';
    this.surfaceTimer = 5;
    this.landed = true;
    this.flagDeployed = true;
    this.descentInfo = { touchdownMet: met - 100 };
    this.agc.resetForPhase('surface');
    this.emit('phase', { phase: this.phase, act: this.act });
  }

  _configureReentry(met) {
    // Position the CM just outside the atmosphere on a shallow entry over the
    // Pacific. The capsule is aimed at the historical splashdown region.
    const dir = this._daylitEarthDir(met, 12, -25);
    const up = dir.clone();
    const localEast = new Vector3().crossVectors(Y_AXIS, up).normalize();
    const gamma = -6.5 * DEG;
    const speed = 11000;
    const r = EARTH.radius + 140e3;
    this.primary.pos.copy(this.earth.pos).addScaledVector(up, r);
    const horizontal = localEast.clone().multiplyScalar(Math.cos(gamma));
    const vertical = up.clone().multiplyScalar(Math.sin(gamma));
    this.primary.vel.copy(this.earth.vel).add(horizontal.add(vertical).multiplyScalar(speed));
    this.primary.active = true;
    this.primaryModel = 'cm';
    this.primaryParts.sm = false;
    this.lmMode = 'jettisoned';
    this.phase = 'reentry';
    this.act = 'return';
    this.returnInfo = {
      arrivalMet: met,
      targetAbs: this.earth.pos.clone().addScaledVector(dir, EARTH.radius),
      targetDir: dir,
      mccPending: false,
    };
    this.agc.resetForPhase('reentry');
    this.eventFlags.entry = true;
    this.emit('phase', { phase: this.phase, act: this.act });
    this.emit('entry', { met });
  }

  // =========================================================================
  // Utility / telemetry
  // =========================================================================

  _burnVisual(label, simSeconds = 10) {
    this.burn = {
      label, startMet: this.met, endMet: this.met + simSeconds, done: false,
    };
    this.emit('burn', { label, met: this.met, duration: simSeconds });
  }

  _setStageMass(stage) {
    if (stage === null || stage === undefined) return;
    if (stage === 0) this.primary.mass = 2.97e6 - Math.min(2.15e6, 1.35e6 * (this.met / 160));
    else if (stage === 1) this.primary.mass = 6.9e5 - Math.min(2.0e5, (this.met - 160) * 650);
    else this.primary.mass = 190e3;
  }

  log(text, tone = 'info') {
    const entry = { met: this.met, text, tone };
    this.logEntries.push(entry);
    if (this.logEntries.length > 80) this.logEntries.shift();
    this.emit('log', entry);
  }

  emit(type, payload) {
    try { this.onEvent(type, payload); } catch (e) { /* renderer not ready */ }
  }

  _phaseLabel() {
    const map = {
      prelaunch: 'Prelaunch',
      launch: 'Launch & Staging',
      leo: 'Earth Parking Orbit',
      tli: 'Translunar Injection',
      translunar: 'Translunar Coast',
      'lunar-orbit': 'Lunar Orbit',
      descent: 'Powered Descent',
      surface: 'Lunar Surface',
      ascent: 'Lunar Ascent',
      rendezvous: 'Rendezvous',
      docked: 'Docked',
      tei: 'Trans-Earth Injection',
      return: 'Return Coast',
      reentry: 'Atmospheric Entry',
      complete: 'Mission Complete',
    };
    return map[this.phase] || this.phase;
  }

  _activeCraft() {
    if (this.phase === 'descent' || this.phase === 'surface' || this.phase === 'ascent' ||
        (this.phase === 'rendezvous' && !this.docked)) return this.lm;
    return this.primary;
  }

  _telemetryBody() {
    if (['descent', 'surface', 'ascent', 'lunar-orbit', 'docked'].includes(this.phase)) return this.moon;
    if (this.phase === 'rendezvous') {
      return this.primary.pos.distanceTo(this.moon.pos) < this.primary.pos.distanceTo(this.earth.pos)
        ? this.moon : this.earth;
    }
    if (this.phase === 'translunar') return this.moon;
    return this.earth;
  }

  _updateTelemetry() {
    const craft = this._activeCraft();
    const body = this._telemetryBody();
    const rel = craft.pos.clone().sub(body.pos);
    const relVel = craft.vel.clone().sub(body.vel);
    const alt = rel.length() - body.radius;
    const speed = relVel.length();
    const up = rel.clone().normalize();
    const verticalSpeed = relVel.dot(up);

    const dvBudget = craft.id === 'lm' ? (this.lm.dvBudget || 4300) : 9000;
    const dvCraft = craft.dvUsed || 0;
    const fuel = clamp(100 * (1 - dvCraft / Math.max(dvBudget, 1)), 0, 100);

    let source = 'Comanche055';
    let prog = this.agc.program;
    if (['descent', 'surface', 'ascent', 'rendezvous'].includes(this.phase)) source = 'Luminary099';

    let program = this.phase;
    if (this.phase === 'descent' && this.lmThrustVal) program = this.lmThrustVal.phase;
    const dsky = this._dskyValues(craft, body, rel, relVel, alt, speed, verticalSpeed, fuel);

    this.lastTelemetry = {
      met: this.met,
      phase: this.phase,
      phaseLabel: this._phaseLabel(),
      subphase: this.subphase,
      act: this.act,
      source,
      craft: craft === this.lm ? 'Eagle' : 'Columbia',
      body: body.id,
      altitude: alt,
      speed,
      verticalSpeed,
      distanceEarth: craft.pos.distanceTo(this.earth.pos),
      distanceMoon: craft.pos.distanceTo(this.moon.pos),
      fuel,
      dvUsed: this.dvUsed,
      r1: dsky.r1, r2: dsky.r2, r3: dsky.r3,
      regLabels: dsky.labels,
      descentProgram: this.lmThrustVal ? this.lmThrustVal.program : null,
      gForce: 0,
      throttle: craft.throttle || 0,
      landed: this.landed,
      docked: this.docked,
      programNote: dsky.note,
    };
    this.agc.update(1 / 60, this.lastTelemetry);
  }

  _dskyValues(craft, body, rel, relVel, alt, speed, verticalSpeed, fuel) {
    const ft = 3.28084;
    const nmi = 1 / 1852;
    const manual = this.agc.manualNoun;
    if (manual === 36) {
      const s = Math.max(0, Math.floor(this.met));
      return {
        r1: Math.floor(s / 3600),
        r2: Math.floor((s % 3600) / 60),
        r3: s % 60,
        labels: ['GET HRS', 'GET MIN', 'GET SEC'],
        note: 'N36 · MISSION CLOCK',
      };
    }
    if (manual === 40) {
      return {
        r1: Math.round(this.dvUsed),
        r2: Math.round(fuel),
        r3: Math.round((craft.throttle || 0) * 100),
        labels: ['ΔV M/S', 'PROP %', 'THROT %'],
        note: 'N40 · PROPULSION',
      };
    }
    if (manual === 44) {
      const el = stateToElements(rel, relVel, body.mu);
      const apo = Number.isFinite(el.ra) ? Math.round((el.ra - body.radius) / 1000) : 99999;
      const peri = Number.isFinite(el.rp) ? Math.round((el.rp - body.radius) / 1000) : 0;
      const per = Number.isFinite(el.period) ? Math.round(el.period / 60) : 99999;
      return {
        r1: apo, r2: peri, r3: per,
        labels: ['APO KM', 'PERI KM', 'PER MIN'],
        note: 'N44 · ORBITAL ELEMENTS',
      };
    }
    if (manual === 62) {
      return {
        r1: Math.round(alt / 10), r2: Math.round(speed), r3: Math.round(verticalSpeed),
        labels: ['ALT 10M', 'VEL M/S', 'RATE M/S'],
        note: 'N62 · INERTIAL STATE',
      };
    }
    if (manual === 63) {
      return {
        r1: Math.round(alt / 10),
        r2: Math.round(speed),
        r3: Math.round(this.primary.pos.distanceTo(this.moon.pos) / 1000),
        labels: ['ALT 10M', 'VEL M/S', 'MOON KM'],
        note: 'N63 · LUNAR RANGE',
      };
    }
    if (manual === 68) {
      return {
        r1: this.moon.pos.distanceTo(this.primary.pos) * nmi,
        r2: speed * ft,
        r3: fuel,
        labels: ['RANGE NMI', 'VEL FT/S', 'PROP %'],
        note: 'N68 · COAST TELEMETRY',
      };
    }

    switch (this.phase) {
      case 'descent':
        return {
          r1: Math.round(alt / 10), r2: Math.round(speed), r3: Math.round(verticalSpeed),
          labels: ['ALT 10M', 'VEL M/S', 'RATE M/S'],
          note: 'P63/P64/P66 · LUNAR LANDING',
        };
      case 'ascent':
        return {
          r1: Math.round(alt / 10), r2: Math.round(speed), r3: fuel,
          labels: ['ALT 10M', 'VEL M/S', 'PROP %'],
          note: 'P12 · LM ASCENT',
        };
      case 'rendezvous':
        return {
          r1: this.primary.pos.distanceTo(this.lm.pos) * ft,
          r2: this.lm.vel.clone().sub(this.primary.vel).length() * ft,
          r3: fuel,
          labels: ['RANGE FT', 'RATE FT/S', 'PROP %'],
          note: 'P20 · RENDEZVOUS',
        };
      case 'reentry':
        return {
          r1: Math.round(alt / 10), r2: Math.round(speed), r3: fuel,
          labels: ['ALT 10M', 'VEL M/S', 'PROP %'],
          note: 'P61 · ENTRY',
        };
      case 'tli':
      case 'tei':
      case 'loi':
        return {
          r1: this.primary.pos.distanceTo(this.moon.pos) * nmi,
          r2: speed * ft, r3: fuel,
          labels: ['RANGE NMI', 'VEL FT/S', 'PROP %'],
          note: 'P30 · EXTERNAL ΔV',
        };
      default:
        return {
          r1: this.moon.pos.distanceTo(this.primary.pos) * nmi,
          r2: speed * ft, r3: fuel,
          labels: ['RANGE NMI', 'VEL FT/S', 'PROP %'],
          note: 'MONITOR',
        };
    }
  }

  getTelemetry() {
    return this.lastTelemetry;
  }

  getMissionDate() {
    return new Date(MISSION_START_UTC + this.met * 1000);
  }
}

export { PHASES, EARTH, MOON, SUN };

