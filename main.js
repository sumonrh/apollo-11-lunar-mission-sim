// ============================================================================
// main.js — renderer, floating-origin camera, scene composition, time loop
// ============================================================================

import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';
import {
  MissionSim,
} from './missionController.js';
import {
  PHASES, RENDER, VISUAL_SCALE, EARTH, MOON, SUN, HOUR, DAY,
} from './config.js';
import {
  createStarfield, loadTextures, SunView, EarthView, MoonView, SaturnV, CSM, LM,
  Capsule, createFlag, createSplashRings, createLaunchPad, createDust, createBeacon,
  createGlowTexture, createLaunchComplex,
} from './models.js';
import { latLonToDir, sampleConic } from './physics.js';
import { createUI } from './ui.js';

const V3 = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const Y_AXIS = V3(0, 1, 0);
const CAPE_LOCAL = latLonToDir(0, 20);

// ---------------------------------------------------------------------------
// Globals
// ---------------------------------------------------------------------------

let renderer;
let scene;
let camera;
let controls;
let clock;
let mission;
let ui;

let sunView;
let earthView;
let moonView;
let saturnView;
let csmView;
let lmView;
let cmView;
let siteLmView;
let flag;
let dust;
let splashRings;
let earthPad;
let launchComplex;
let siteScene;
let sunLight;
let fillLight;
let reentryFx;
let reentryFx2;

let origin = V3();
let focus = 'craft';
let focusCenter = 0;
let stageCamDistTarget = null;
let focusUp = Y_AXIS.clone();
let visualTarget = 0;
let visualBlend = 0;
let started = false;
let paused = true;
let warpTarget = 1000;
let autoDirector = true;
let introHold = null;
let currentPhase = 'prelaunch';
let lastPlayState = null;
let trail = [];
let lastTrailMet = -1e9;
let lastUiUpdate = 0;
let lastOrbitUpdate = 0;
let lastLabelUpdate = 0;
let closing = false;
let transpositionAnim = 0;
let wasExtracted = false;
let lastPrimaryModel = 'saturn';
let lastReentry = false;
let lastVisible = {};
let liveTilesEnabled = true;
let googleMapsKey = (() => {
  try { return localStorage.getItem('apollo11_google_tiles_key') || ''; } catch { return ''; }
})();

let earthOrbitLine;
let moonOrbitLine;
let shipOrbitLine;
let lmOrbitLine;
let trailLine;

const tmpQ = new THREE.Quaternion();
const tmpV = new THREE.Vector3();
const tmpV2 = new THREE.Vector3();
const tmpM = new THREE.Matrix4();

const modelQuats = { primary: new THREE.Quaternion(), lm: new THREE.Quaternion(), cm: new THREE.Quaternion() };
let primaryAttitude = V3(0, 1, 0);
let lmAttitude = V3(0, 1, 0);

// ---------------------------------------------------------------------------
// Math helpers
// ---------------------------------------------------------------------------

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}
function attitudeMatrixQuat(dir, forwardHint, out = new THREE.Quaternion()) {
  const y = dir.clone().normalize();
  let z = forwardHint.clone().projectOnPlane(y);
  if (z.lengthSq() < 1e-6) {
    z = new THREE.Vector3(0, 0, 1).projectOnPlane(y);
  }
  if (z.lengthSq() < 1e-6) z = new THREE.Vector3(1, 0, 0).projectOnPlane(y);
  z.normalize();
  const x = new THREE.Vector3().crossVectors(y, z).normalize();
  z.crossVectors(x, y).normalize();
  tmpM.makeBasis(x, y, z);
  return out.setFromRotationMatrix(tmpM);
}
function visualRadius(radius, factor) {
  return radius * lerp(1, factor, visualBlend);
}
function earthVisualRadius() { return visualRadius(EARTH.radius, VISUAL_SCALE.earth); }
function moonVisualRadius() { return visualRadius(MOON.radius, VISUAL_SCALE.moon); }
function sunVisualRadius() { return visualRadius(SUN.radius, VISUAL_SCALE.sun); }

function craftLift(point, out = new THREE.Vector3()) {
  out.copy(point);
  if (visualBlend <= 0.001) return out;
  const dE = point.distanceTo(mission.earth.pos);
  const dM = point.distanceTo(mission.moon.pos);
  const wE = 1 - smoothstep(4.0e7, 2.0e8, dE);
  const wM = 1 - smoothstep(1.0e7, 1.0e8, dM);
  if (wE > 0) {
    const dir = point.clone().sub(mission.earth.pos).normalize();
    out.addScaledVector(dir, (earthVisualRadius() - EARTH.radius) * wE);
  }
  if (wM > 0) {
    const dir = point.clone().sub(mission.moon.pos).normalize();
    out.addScaledVector(dir, (moonVisualRadius() - MOON.radius) * wM);
  }
  return out;
}

function formatDistanceShort(km) {
  if (!Number.isFinite(km)) return '';
  if (Math.abs(km) > 100000) return `${(km / 1000).toFixed(0)}k km`;
  if (Math.abs(km) > 1000) return `${(km / 1000).toFixed(0)}k km`;
  return `${km.toFixed(0)} km`;
}

// ---------------------------------------------------------------------------
// Camera focus
// ---------------------------------------------------------------------------

function primaryVisual() {
  return craftLift(mission.primary.pos);
}
function lmVisual() {
  if (mission.lmMode === 'docked') {
    const base = primaryVisual();
    const q = getPrimaryQuat();
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
    return base.clone().addScaledVector(up, 14.2);
  }
  if (mission.lmMode === 'stowed' || mission.lmMode === 'jettisoned') {
    return craftLift(mission.lm.pos);
  }
  return craftLift(mission.lm.pos);
}
function bodyVisual(body) { return body.pos.clone(); }
function siteVisual() {
  const r = moonVisualRadius();
  return mission.moon.pos.clone().addScaledVector(mission.frame.lunarSiteDir, r + 0.7);
}

function nearestBodyFor(pos) {
  const dE = pos.distanceTo(mission.earth.pos);
  const dM = pos.distanceTo(mission.moon.pos);
  return dM < dE ? mission.moon : mission.earth;
}
function localUpAt(pos) {
  const b = nearestBodyFor(pos);
  return pos.clone().sub(b.pos).normalize();
}

function getFocusVisualPos(id = focus) {
  switch (id) {
    case 'sun': return bodyVisual(mission.sun);
    case 'earth': return bodyVisual(mission.earth);
    case 'moon': return bodyVisual(mission.moon);
    case 'lm': return lmVisual();
    case 'site': return siteVisual();
    case 'craft':
    default: return primaryVisual();
  }
}

function getPrimaryQuat() { return modelQuats.primary; }
function getLmQuat() { return modelQuats.lm; }

function focusModelCenterY(id) {
  if (id === 'craft') {
    if (mission.primaryModel === 'saturn') {
      if (mission.primaryParts.sIC) return 58;
      if (mission.primaryParts.sII) return 86;
      return 100;
    }
    if (mission.primaryModel === 'cm') return 2.0;
    return mission.lmMode === 'docked' ? 8.6 : 5.4;
  }
  if (id === 'lm') return mission.landed ? 2.7 : 2.9;
  if (id === 'site') return 2.0;
  return 0;
}

function focusDistance(id) {
  if (id === 'craft') {
    if (mission.primaryModel === 'saturn') {
      if (mission.primaryParts.sIC) return 285;
      if (mission.primaryParts.sII) return 175;
      return 120;
    }
    if (mission.primaryModel === 'cm') return 46;
    return mission.lmMode === 'docked' ? 64 : 42;
  }
  if (id === 'lm') return mission.landed ? 100 : 38;
  if (id === 'site') return 18;
  if (id === 'sun') return sunVisualRadius() * 4.2;
  if (id === 'earth') return earthVisualRadius() * 3.2;
  if (id === 'moon') return moonVisualRadius() * 3.3;
  return 10;
}

function focusCameraDirection(id, up) {
  if (id === 'sun') {
    return V3(0.65, 0.22, 0.8).normalize();
  }
  if (id === 'earth' || id === 'moon') {
    const body = id === 'earth' ? mission.earth : mission.moon;
    const sunDir = mission.sun.pos.clone().sub(body.pos).normalize();
    let side = new THREE.Vector3().crossVectors(sunDir, up);
    if (side.lengthSq() < 1e-8) side = new THREE.Vector3(1, 0, 0);
    side.normalize();
    return sunDir.clone().multiplyScalar(0.42)
      .addScaledVector(side, 0.9)
      .addScaledVector(up, 0.12)
      .normalize();
  }
  // Spacecraft. When a planet or moon is close enough to occupy the
  // background, place the camera outward from that body and look back through
  // the vehicle so the limb sits behind it. Otherwise use a side-on orbit view.
  const obj = id === 'lm' ? mission.lm : mission.primary;
  const primary = nearestBodyFor(obj.pos);
  const relVel = obj.vel.clone().sub(primary.vel);
  const upward = up.clone();
  const bodyRadius = primary === mission.moon ? MOON.radius : EARTH.radius;
  const nearBody = obj.pos.distanceTo(primary.pos) < bodyRadius * 30;
  const launchView = mission.phase === 'prelaunch' || mission.phase === 'launch';
  const surfaceView = id === 'lm' && mission.landed;
  if (surfaceView) {
    const q = modelQuats.lm;
    const front = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
    const upv = upward.clone();
    return right.clone().multiplyScalar(0.82)
      .addScaledVector(front, 0.45)
      .addScaledVector(upv, 0.12)
      .normalize();
  }
  let side;
  if (relVel.lengthSq() > 10) {
    const velDir = relVel.clone().projectOnPlane(upward).normalize();
    side = new THREE.Vector3().crossVectors(upward, velDir).normalize();
  } else {
    side = new THREE.Vector3().crossVectors(upward, Y_AXIS).normalize();
    if (side.lengthSq() < 1e-8) side = new THREE.Vector3(1, 0, 0);
  }
  const sunDir = mission.sun.pos.clone().sub(obj.pos).normalize();
  if (side.dot(sunDir) < 0) side.negate();
  const fwd = sunDir.clone().projectOnPlane(upward);
  if (fwd.lengthSq() < 1e-8) fwd.copy(Y_AXIS).projectOnPlane(upward);
  fwd.normalize();
  if (nearBody && !launchView && !surfaceView) {
    return upward.clone().multiplyScalar(0.86)
      .addScaledVector(side, 0.46)
      .addScaledVector(fwd, 0.05)
      .normalize();
  }
  return upward.clone().multiplyScalar(0.18)
    .addScaledVector(side, 0.98)
    .addScaledVector(fwd, 0.06)
    .normalize();
}

function setFocus(id, { distance = null, force = false } = {}) {
  if (id === 'site') id = mission.landed ? 'lm' : 'moon';
  if (id === 'lm' && (mission.lmMode === 'stowed' || mission.lmMode === 'jettisoned')) {
    // fall through to craft
  }
  const changed = focus !== id || force;
  focus = id;
  ui.setFocus(id);
  const at = getFocusVisualPos(id);
  origin = at.clone();
  const up = (id === 'sun' || id === 'earth' || id === 'moon') ? Y_AXIS.clone() : localUpAt(getFocusObjectPos(id));
  focusUp = up.clone();
  camera.up.copy(up);

  const centerY = focusModelCenterY(id);
  const modelUp = getFocusModelUp(id);
  const target = modelUp.clone().multiplyScalar(centerY);
  const dist = distance || focusDistance(id);
  const dir = focusCameraDirection(id, up);
  controls.target.copy(target);
  camera.position.copy(target).addScaledVector(dir, dist);
  controls.minDistance = (id === 'earth' || id === 'moon' || id === 'sun')
    ? getFocusBodyVisualRadius(id) * 1.03 : (id === 'craft' && mission.primaryModel === 'saturn' ? 18 : 2.2);
  controls.maxDistance = (id === 'earth' || id === 'moon') ? 1.5e13 : 2.0e11;
  controls.update();
  focusCenter = centerY;
  stageCamDistTarget = null;
  if (changed) {
    const flash = document.getElementById('viewport');
    if (flash) {
      flash.classList.remove('focus-flash');
      void flash.offsetWidth;
      flash.classList.add('focus-flash');
    }
  }
}

function getFocusObjectPos(id) {
  switch (id) {
    case 'sun': return mission.sun.pos;
    case 'earth': return mission.earth.pos;
    case 'moon': return mission.moon.pos;
    case 'lm': return mission.lm.pos;
    default: return mission.primary.pos;
  }
}
function getFocusBodyVisualRadius(id) {
  if (id === 'sun') return sunVisualRadius();
  if (id === 'earth') return earthVisualRadius();
  return moonVisualRadius();
}
function getFocusModelUp(id, out = new THREE.Vector3()) {
  if (id === 'craft') return out.copy(primaryAttitude);
  if (id === 'lm') return out.copy(lmAttitude);
  return out.copy(focusUp);
}
function getFocusModelQuat(id) {
  if (id === 'craft') return modelQuats.primary;
  if (id === 'lm') return modelQuats.lm;
  return null;
}

function updateFocusTarget(dt = 0) {
  if (!camera || !controls) return;
  const targetCenterY = focusModelCenterY(focus);
  if (dt > 0) {
    focusCenter += (targetCenterY - focusCenter) * Math.min(1, dt * 4.5);
  } else {
    focusCenter = targetCenterY;
  }
  const up = getFocusModelUp(focus);
  const newTarget = up.clone().multiplyScalar(focusCenter);
  const delta = newTarget.clone().sub(controls.target);
  if (delta.lengthSq() > 1e-10) {
    camera.position.add(delta);
    controls.target.copy(newTarget);
  }
  if (stageCamDistTarget != null && dt > 0 && autoDirector && focus === 'craft') {
    const offset = camera.position.clone().sub(controls.target);
    const curDist = offset.length();
    if (curDist > 1e-3) {
      const nextDist = curDist + (stageCamDistTarget - curDist) * Math.min(1, dt * 2.5);
      offset.multiplyScalar(nextDist / curDist);
      camera.position.copy(controls.target).add(offset);
      if (Math.abs(nextDist - stageCamDistTarget) < 0.5) stageCamDistTarget = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Model transforms
// ---------------------------------------------------------------------------

function nearestBodyForCraft(obj) {
  const dE = obj.pos.distanceTo(mission.earth.pos);
  const dM = obj.pos.distanceTo(mission.moon.pos);
  if (dM < dE) return mission.moon;
  return mission.earth;
}

function craftAttitude(target, which, dt) {
  const body = nearestBodyForCraft(target);
  const up = target.pos.clone().sub(body.pos).normalize();
  const relVel = target.vel.clone().sub(body.vel);
  const phase = mission.phase;

  if (which === 'cm') {
    if (mission.parachute) return up;
    return relVel.lengthSq() > 1 ? relVel.clone().normalize().negate() : up;
  }

  if (which === 'lm') {
    if (mission.landed && mission.lmMode === 'surface') return up;
    if ((phase === 'descent' || phase === 'ascent') && mission.lm.throttle > 0.04) {
      return mission.lmThrustDir.clone().normalize();
    }
    if (phase === 'docked') return getPrimaryQuatDir();
    return relVel.lengthSq() > 1 ? relVel.clone().normalize() : up;
  }

  // primary
  if (phase === 'prelaunch') return up;
  if (mission.primaryModel === 'cm' && phase === 'reentry') {
    if (mission.parachute) return up;
    return relVel.lengthSq() > 1 ? relVel.clone().normalize().negate() : up;
  }
  if (mission.burn && mission.met < mission.burn.endMet &&
      mission.primaryThrustDir.lengthSq() > 0.1) {
    return mission.primaryThrustDir.clone().normalize();
  }
  if (phase === 'launch' && mission.primaryThrustDir.lengthSq() > 0.1) {
    return mission.primaryThrustDir.clone().normalize();
  }
  if (mission.primaryModel === 'saturn') {
    return mission.primaryThrustDir.lengthSq() > 0.1 ? mission.primaryThrustDir.clone().normalize() : up;
  }
  return relVel.lengthSq() > 1 ? relVel.clone().normalize() : up;
}
function getPrimaryQuatDir() {
  return new THREE.Vector3(0, 1, 0).applyQuaternion(getPrimaryQuat());
}

function updateShipModels(dt) {
  const pVis = primaryVisual().sub(origin);
  const lVis = lmVisual().sub(origin);

  // primary attitude — use a stable roll reference (never collinear pSun at launch)
  const pDir = craftAttitude(mission.primary, 'primary', dt);
  primaryAttitude = pDir.clone().normalize();
  const rollRefP = (mission.phase === 'prelaunch' || mission.phase === 'launch') && mission.leoNormal
    ? mission.leoNormal
    : Y_AXIS;
  attitudeMatrixQuat(primaryAttitude, rollRefP, tmpQ);
  if (dt > 0 && modelQuats.primary.dot(modelQuats.primary) > 0.5) {
    modelQuats.primary.slerp(tmpQ, Math.min(1, dt * 12));
  } else {
    modelQuats.primary.copy(tmpQ);
  }

  const lDir = craftAttitude(mission.lm, 'lm', dt);
  lmAttitude = lDir.clone().normalize();
  attitudeMatrixQuat(lmAttitude, Y_AXIS, tmpQ);
  if (dt > 0 && modelQuats.lm.dot(modelQuats.lm) > 0.5) {
    modelQuats.lm.slerp(tmpQ, Math.min(1, dt * 12));
  } else {
    modelQuats.lm.copy(tmpQ);
  }

  if (reentryFx && mission.phase !== 'reentry') { reentryFx.visible = false; reentryFx2.visible = false; }
  const showSaturn = mission.primaryModel === 'saturn';
  saturnView.group.visible = showSaturn;
  csmView.group.visible = mission.primaryModel === 'csm';
  cmView.group.visible = mission.primaryModel === 'cm';
  saturnView.group.position.copy(pVis);
  csmView.group.position.copy(pVis);
  cmView.group.position.copy(pVis);
  saturnView.group.quaternion.copy(modelQuats.primary);
  csmView.group.quaternion.copy(modelQuats.primary);
  cmView.group.quaternion.copy(modelQuats.primary);
  saturnView.setVisible(mission.primaryParts);

  // primary engine visuals
  const burning = !!(mission.burn && mission.met < mission.burn.endMet && !mission.burn.done);
  if (showSaturn) {
    const stage = mission.primaryParts.sIC ? 0 : mission.primaryParts.sII ? 1 : 2;
    const launchThrottle = mission.phase === 'launch' ? 1 : 0;
    saturnView.setThrottle(stage, Math.max(launchThrottle, burning ? 0.85 : 0), dt);
  }
  const sps = burning && !showSaturn ? 1 : 0;
  csmView.updateSmoke(sps, dt);
  if (mission.primaryModel === 'cm') {
    cmView.setParachute(mission.parachute);
    const rel = mission.primary.pos.clone().sub(mission.earth.pos);
    const alt = rel.length() - EARTH.radius;
    const relVel = mission.primary.vel.clone().sub(mission.earth.vel);
    const speed = relVel.length();
    const visualHeat = clamp((speed - 1500) / 9000, 0, 1)
      * smoothstep(130e3, 55e3, alt) * smoothstep(0, 3e3, alt)
      * (mission.parachute ? 0 : 1);
    cmView.setPlasma(Math.max(mission.heating || 0, visualHeat), dt);
    const heatV = Math.max(mission.heating || 0, visualHeat);
    if (reentryFx) {
      reentryFx.visible = heatV > 0.01 && mission.phase === 'reentry';
      reentryFx2.visible = reentryFx.visible;
      if (reentryFx.visible) {
        const p = primaryVisual().sub(origin);
        reentryFx.position.copy(p);
        reentryFx2.position.copy(p);
        reentryFx.scale.setScalar(4 + heatV * 5 + Math.random() * 1.5);
        reentryFx2.scale.setScalar(8 + heatV * 9 + Math.random() * 2);
        reentryFx.material.opacity = heatV * 0.5;
        reentryFx2.material.opacity = heatV * 0.14;
      }
    }
  }

  // LM visibility & state
  lmView.group.visible = false;
  siteLmView.group.visible = false;
  const lmMode = mission.lmMode;
  const lmFree = lmMode === 'free' || mission.phase === 'descent' || mission.phase === 'rendezvous';
  if (lmMode === 'docked' && !mission.complete) {
    lmView.group.visible = true;
    lmView.setMode(mission.landed ? 'ascentOnly' : 'full');
    const qFlip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI);
    lmView.group.quaternion.copy(modelQuats.primary).multiply(qFlip);
    const up = V3(0, 1, 0).applyQuaternion(modelQuats.primary);
    lmView.group.position.copy(pVis).addScaledVector(up, 17.6);
    if (transpositionAnim > 0 && transpositionAnim < 1) {
      const a = transpositionAnim;
      const drop = (1 - a) * 38;
      lmView.group.position.addScaledVector(up, -drop);
      lmView.group.rotateY((1 - a) * Math.PI * 0.8);
    }
    lmView.setThrottle(0, 0, dt);
  } else if (lmMode === 'surface' || (mission.landed && mission.phase === 'surface')) {
    lmView.group.visible = true;
    lmView.setMode('full');
    lmView.group.position.copy(lVis);
    lmView.group.quaternion.copy(modelQuats.lm);
    lmView.setThrottle(0, 0, dt);
  } else if (lmMode === 'ascent' || (mission.landed && mission.phase === 'ascent')) {
    lmView.group.visible = true;
    lmView.setMode('ascentOnly');
    lmView.group.position.copy(lVis);
    lmView.group.quaternion.copy(modelQuats.lm);
    lmView.setThrottle(0, mission.phase === 'ascent' ? 1 : 0, dt);
    siteLmView.group.visible = true;
    siteLmView.setMode('descentOnly');
    siteLmView.group.position.copy(siteVisual().sub(origin));
    siteLmView.group.quaternion.copy(surfaceQuat());
    siteLmView.setThrottle(0, 0, dt);
  } else if (lmFree) {
    lmView.group.visible = true;
    lmView.setMode(mission.landed ? 'ascentOnly' : 'full');
    lmView.group.position.copy(lVis);
    lmView.group.quaternion.copy(modelQuats.lm);
    const dThr = mission.phase === 'descent' ? (mission.lm.throttle || 0) : 0;
    const aThr = mission.phase === 'rendezvous' ? (mission.lm.throttle || 0) : 0;
    lmView.setThrottle(dThr, aThr, dt);
  }

  // The descent stage remains on the Moon after the ascent.
  if (mission.landed && ['ascent', 'rendezvous', 'docked', 'tei', 'return', 'reentry', 'complete'].includes(mission.phase)) {
    siteLmView.group.visible = true;
    siteLmView.setMode('descentOnly');
    siteLmView.group.position.copy(siteVisual().sub(origin));
    siteLmView.group.quaternion.copy(surfaceQuat());
  }

  // Site effects
  flag.visible = mission.flagDeployed;
  if (flag.visible) {
    const qf = surfaceQuat();
    const off = new THREE.Vector3(1, 0, 0).applyQuaternion(qf).multiplyScalar(9)
      .add(new THREE.Vector3(0, 0, 1).applyQuaternion(qf).multiplyScalar(4));
    flag.position.copy(siteVisual().sub(origin)).add(off);
    flag.quaternion.copy(qf);
  }
  dust.object.position.copy(siteVisual().sub(origin));
  dust.object.quaternion.copy(surfaceQuat());
  dust.update(dt);

  // transposition animation decay
  if (transpositionAnim > 0) transpositionAnim = Math.max(0, transpositionAnim - dt * 0.22);

  // model change camera preset
  if (lastPrimaryModel !== mission.primaryModel) {
    lastPrimaryModel = mission.primaryModel;
    if (autoDirector && focus === 'craft') setFocus('craft', { force: false });
  }
}

function surfaceQuatAt(upDir) {
  const local = upDir.clone().normalize();
  const q = new THREE.Quaternion();
  attitudeMatrixQuat(local, Y_AXIS, q);
  return q;
}

function surfaceQuat() {
  const local = mission.frame.lunarSiteDir;
  const sun = mission.sun.pos.clone().sub(mission.moon.pos).normalize();
  const forward = sun.projectOnPlane(local);
  if (forward.lengthSq() < 1e-6) forward.copy(new THREE.Vector3(0, 0, 1).projectOnPlane(local));
  const q = new THREE.Quaternion();
  attitudeMatrixQuat(local, forward, q);
  return q;
}

// ---------------------------------------------------------------------------
// Celestial update
// ---------------------------------------------------------------------------

function updateBodies(dt) {
  const sunR = sunVisualRadius();
  const earthR = earthVisualRadius();
  const moonR = moonVisualRadius();
  sunView.group.position.copy(mission.sun.pos).sub(origin);
  earthView.group.position.copy(mission.earth.pos).sub(origin);
  moonView.group.position.copy(mission.moon.pos).sub(origin);
  sunView.update(sunR);
  earthView.update(mission.frame, earthR, mission.met, {
    camera, origin, dt, liveTiles: liveTilesEnabled, googleKey: googleMapsKey,
  });
  const moonCamDist = camera.position.distanceTo(moonView.group.position);
  moonView.update(mission.frame, moonR, moonCamDist, {
    camera, origin, dt, liveTiles: liveTilesEnabled,
  });

  sunLight.position.copy(mission.sun.pos).sub(origin);
  sunLight.target.position.set(0, 0, 0);
  sunLight.target.updateMatrixWorld();
  fillLight.position.copy(camera.position);
  fillLight.target.position.copy(controls.target);
  fillLight.target.updateMatrixWorld();

  // Earth launch pad marker (only visible from high orbital / globe view, never during launch)
  if (earthPad) {
    const local = CAPE_LOCAL.clone();
    earthPad.position.copy(local).multiplyScalar(1.0015);
    earthPad.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), local);
    const earthCamDist = camera.position.distanceTo(earthView.group.position);
    earthPad.visible = mission.phase !== 'prelaunch'
      && mission.phase !== 'launch'
      && earthCamDist > earthR * 1.8;
  }

  // launch complex on the ground at the launch site
  if (launchComplex) {
    const siteDir = mission.frame.earthSiteDir || mission.siteDir0;
    const siteGround = mission.earth.pos.clone().addScaledVector(siteDir, earthR);
    launchComplex.position.copy(siteGround).sub(origin);
    launchComplex.quaternion.copy(surfaceQuatAt(siteDir));
    const craftAlt = mission.primary.pos.distanceTo(mission.earth.pos) - EARTH.radius;
    const nearPad = (mission.phase === 'prelaunch' || mission.phase === 'launch') && craftAlt < 60000;
    launchComplex.visible = nearPad;
    if (launchComplex.userData.terrainDisk) {
      const disk = launchComplex.userData.terrainDisk;
      const diskFade = mission.phase === 'prelaunch'
        ? 1
        : 1 - smoothstep(10000, 36000, craftAlt);
      disk.visible = nearPad && diskFade > 0.01;
      disk.material.opacity = diskFade;
      disk.material.depthWrite = diskFade > 0.95;
    }
  }

  // splash rings
  if (mission.complete && mission.splashdown) {
    splashRings.visible = true;
    const dir = mission.splashdown.pos.clone().sub(mission.earth.pos).normalize();
    const pos = mission.earth.pos.clone().addScaledVector(dir, earthVisualRadius()).sub(origin);
    splashRings.position.copy(pos);
    splashRings.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    splashRings.scale.setScalar(1.8);
    splashRings.children.forEach((r, i) => {
      const s = 1 + Math.sin(mission.met * 0.6 + i) * 0.04;
      r.scale.setScalar(s);
    });
  } else {
    splashRings.visible = false;
  }
}

// ---------------------------------------------------------------------------
// Orbit and trail lines
// ---------------------------------------------------------------------------

const sampleConicPoints = sampleConic;

function makeLine(color, opacity, order = 1) {
  const mat = new THREE.LineBasicMaterial({
    color, transparent: true, opacity,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true,
    toneMapped: false,
  });
  const geo = new THREE.BufferGeometry();
  const line = new THREE.Line(geo, mat);
  line.frustumCulled = false;
  line.renderOrder = order;
  scene.add(line);
  return line;
}
function setLine(line, points) {
  if (!line) return;
  line.geometry.dispose();
  line.geometry = new THREE.BufferGeometry().setFromPoints(points);
}

function updateOrbits() {
  const earth = mission.earth;
  const moon = mission.moon;
  const sun = mission.sun;
  const closeLaunchView = (mission.phase === 'prelaunch' || mission.phase === 'launch') && focus === 'craft';

  earthOrbitLine.visible = !closeLaunchView;
  moonOrbitLine.visible = !closeLaunchView;
  if (!closeLaunchView) {
    const earthRel = earth.pos.clone().sub(sun.pos);
    const earthVelRel = earth.vel.clone().sub(sun.vel);
    const earthOrbit = sampleConicPoints(V3(), earthRel, earthVelRel, SUN.mu, 320)
      .map((p) => p.add(sun.pos).sub(origin));
    setLine(earthOrbitLine, earthOrbit);

    const moonRel = moon.pos.clone().sub(earth.pos);
    const moonVelRel = moon.vel.clone().sub(earth.vel);
    const moonOrbit = sampleConicPoints(V3(), moonRel, moonVelRel, EARTH.mu + MOON.mu, 260)
      .map((p) => p.add(earth.pos).sub(origin));
    setLine(moonOrbitLine, moonOrbit);
  }

  if (mission.phase === 'prelaunch' || mission.phase === 'launch') {
    shipOrbitLine.visible = false;
  } else {
    shipOrbitLine.visible = true;
    const craft = mission.primary;
    let primary = mission.earth;
    let mu = EARTH.mu;
    const dMoon = craft.pos.distanceTo(moon.pos);
    const dEarth = craft.pos.distanceTo(earth.pos);
    if (dMoon < 5.5e7 && dMoon < dEarth * 0.4) { primary = moon; mu = MOON.mu; }
    const rel = craft.pos.clone().sub(primary.pos);
    const relV = craft.vel.clone().sub(primary.vel);
    const shipPts = sampleConicPoints(V3(), rel, relV, mu, 280)
      .map((p) => {
        const abs = p.add(primary.pos);
        return craftLift(abs).sub(origin);
      });
    setLine(shipOrbitLine, shipPts);
  }

  if (mission.lmMode === 'free' || mission.phase === 'descent' || mission.phase === 'rendezvous') {
    const lmRel = mission.lm.pos.clone().sub(moon.pos);
    const lmVel = mission.lm.vel.clone().sub(moon.vel);
    const lmPts = sampleConicPoints(V3(), lmRel, lmVel, MOON.mu, 220)
      .map((p) => craftLift(p.add(moon.pos)).sub(origin));
    lmOrbitLine.visible = true;
    setLine(lmOrbitLine, lmPts);
  } else {
    lmOrbitLine.visible = false;
  }

  updateTrail();
}

function updateTrail() {
  if (mission.phase === 'prelaunch' || (mission.phase === 'launch' && focus === 'craft')) {
    trailLine.visible = false;
    return;
  }
  trailLine.visible = true;
  const pts = trail.map((p) => craftLift(p).sub(origin));
  if (pts.length === 0) { trailLine.visible = false; return; }
  setLine(trailLine, pts);
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

function updateLabels() {
  if (!ui || !mission) return;
  const data = {};
  const add = (key, worldPos, sub, minDist = 0) => {
    if (focus === key) { data[key] = { visible: false }; return; }
    const p = worldPos.clone().sub(origin);
    const dist = camera.position.distanceTo(p);
    if (minDist && dist < minDist) { data[key] = { visible: false }; return; }
    const ndc = p.clone().project(camera);
    if (ndc.z < -1 || ndc.z > 1 || Math.abs(ndc.x) > 1.05 || Math.abs(ndc.y) > 1.05) {
      data[key] = { visible: false };
      return;
    }
    const x = (ndc.x * 0.5 + 0.5) * window.innerWidth + 11;
    const y = (-ndc.y * 0.5 + 0.5) * window.innerHeight - 12;
    data[key] = { visible: true, x, y, sub };
  };

  add('sun', mission.sun.pos, `${(mission.sun.pos.distanceTo(mission.primary.pos) / 1.496e11).toFixed(2)} AU`, 30);
  add('earth', mission.earth.pos, formatDistanceShort(mission.primary.pos.distanceTo(mission.earth.pos) / 1000));
  add('moon', mission.moon.pos, formatDistanceShort(mission.primary.pos.distanceTo(mission.moon.pos) / 1000));

  if (mission.primaryModel !== 'cm' || mission.phase === 'reentry') {
    add('craft', primaryVisual(), `${Math.round(mission.lastTelemetry?.altitude / 1000 || 0)} km ALT`, 6);
  }
  if (mission.lmMode === 'free' || mission.lmMode === 'surface' || mission.lmMode === 'ascent' || mission.phase === 'descent' || mission.phase === 'rendezvous') {
    add('lm', lmVisual(), mission.landed ? 'TRANQUILITY BASE' : `${Math.round((mission.lm.pos.distanceTo(mission.moon.pos) - MOON.radius) / 1000)} km ALT`, 4);
  }
  if (mission.landed && !(focus === 'lm' && mission.phase === 'surface')) {
    add('site', siteVisual(), 'APOLLO 11 LANDING SITE', 12);
  }
  ui.updateLabels(data);
}

// ---------------------------------------------------------------------------
// Scene construction
// ---------------------------------------------------------------------------

function buildScene() {
  scene = new THREE.Scene();
  scene.background = createStarfield();
  scene.backgroundIntensity = 1.05;
  camera = new THREE.PerspectiveCamera(RENDER.fov, window.innerWidth / window.innerHeight, RENDER.near, RENDER.far);
  camera.up.copy(Y_AXIS);
  renderer = new THREE.WebGLRenderer({
    antialias: true,
    logarithmicDepthBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, RENDER.maxPixelRatio));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.85;
  renderer.domElement.setAttribute('aria-label', 'Apollo 11 3D simulation');
  document.getElementById('viewport').appendChild(renderer.domElement);

  sunLight = new THREE.DirectionalLight(0xffffff, 1.0);
  scene.add(sunLight);
  scene.add(sunLight.target);
  fillLight = new THREE.DirectionalLight(0x9ac5dc, 0.36);
  scene.add(fillLight);
  scene.add(fillLight.target);
  scene.add(new THREE.AmbientLight(0x92a6b4, 0.16));
  const hemi = new THREE.HemisphereLight(0x3b5366, 0x000000, 0.22);
  scene.add(hemi);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.075;
  controls.rotateSpeed = 0.55;
  controls.zoomSpeed = 1.0;
  controls.enablePan = false;
  controls.target.set(0, 0, 0);
  controls.minDistance = 2;
  controls.maxDistance = 1.5e13;
  controls.addEventListener('start', () => { stageCamDistTarget = null; });

  earthPad = createLaunchPad();
  earthPad.scale.setScalar(1.0);
}

async function init() {
  clock = new THREE.Clock();
  updateLoading(0.04, 'CALIBRATING INSTRUMENTATION…');
  buildScene();
  updateLoading(0.16, 'LOADING PHOTOMETRIC MAPS…');

  const textures = await loadTextures((progress, url) => {
    updateLoading(0.16 + progress * 0.28, 'LOADING PLANETARY TEXTURES…');
  });
  updateLoading(0.46, 'GENERATING SOLAR SYSTEM…');
  sunView = new SunView();
  launchComplex = createLaunchComplex();
  scene.add(launchComplex);
  earthView = new EarthView(textures);
  moonView = new MoonView(textures);
  scene.add(sunView.group, earthView.group, moonView.group);
  earthView.group.add(earthPad);

  updateLoading(0.58, 'BUILDING SATURN V / CSM / LM…');
  saturnView = new SaturnV();
  csmView = new CSM(true);
  lmView = new LM();
  cmView = new Capsule();
  siteLmView = new LM();
  flag = createFlag();
  dust = createDust();
  splashRings = createSplashRings();
  scene.add(splashRings);
  siteScene = new THREE.Group();
  siteScene.add(flag, dust.object, siteLmView.group);
  splashRings.visible = false;
  saturnView.group.name = 'saturn';
  csmView.group.name = 'csm';
  lmView.group.name = 'lm';
  cmView.group.name = 'cm';
  siteLmView.group.name = 'siteLM';
  siteScene.name = 'siteScene';
  launchComplex.name = 'launchComplex';
  scene.add(saturnView.group, csmView.group, lmView.group, cmView.group, siteScene);
  const beacon = createBeacon(0x66e0f4, 12);
  // small vessel beacon (screen-attached labels do most of the work)
  beacon.visible = false;

  reentryFx = new THREE.Sprite(new THREE.SpriteMaterial({
    map: createGlowTexture('rgba(255,245,205,1)', 'rgba(255,55,0,0)'),
    color: 0xff8a3c, transparent: true, blending: THREE.AdditiveBlending,
    depthWrite: false, toneMapped: false, opacity: 0,
  }));
  reentryFx2 = new THREE.Sprite(reentryFx.material.clone());
  reentryFx2.material.color = new THREE.Color(0xff4a12);
  scene.add(reentryFx, reentryFx2);

  earthOrbitLine = makeLine(0x557f99, 0.14, 0);
  moonOrbitLine = makeLine(0x718ca0, 0.2, 0);
  shipOrbitLine = makeLine(0x66e0f4, 0.42, 2);
  lmOrbitLine = makeLine(0xffc15c, 0.32, 2);
  trailLine = makeLine(0x66e0f4, 0.22, 1);

  updateLoading(0.7, 'BOOTING GUIDANCE COMPUTER…');
  mission = new MissionSim({ onEvent: handleMissionEvent });
  window.mission = mission;
  mission.resetToPrelaunch();

  updateLoading(0.86, 'LOADING COMANCHE / LUMINARY PROGRAMS…');
  ui = createUI({ mission, actions, initialLogs: mission.logEntries });
  ui.bindBegin();
  ui.setWarp(1000);
  ui.setPlaying(false);
  ui.setFocus('craft');
  ui.setScaleMode(true);
  ui.setLiveTiles(liveTilesEnabled);
  ui.setGoogleKeyStatus(!!googleMapsKey);
  if (googleMapsKey && earthView.setGoogleKey) earthView.setGoogleKey(googleMapsKey);
  visualBlend = 1;
  visualTarget = 1;

  // Initial focus / camera
  setFocus('craft', { distance: 285, force: true });
  updateModels(0);
  updateBodies(0);
  updateOrbits();
  updateUI();
  window.apollo = { mission, scene, camera, controls, actions, THREE, get focus() { return focus; }, setFocus };
  renderer.render(scene, camera);

  setTimeout(() => {
    updateLoading(1, 'READY FOR LAUNCH');
    beginBtnReady();
  }, 250);

  clock.start();
  requestAnimationFrame(frame);
}

function beginBtnReady() {
  const btn = document.getElementById('beginBtn');
  const status = document.getElementById('loadingStatus');
  if (status) status.textContent = 'ALL SYSTEMS NOMINAL · READY FOR LAUNCH';
  if (btn) btn.disabled = false;
}

function updateLoading(frac, status) {
  const bar = document.getElementById('loadingBar');
  const pct = document.getElementById('loadingPct');
  const st = document.getElementById('loadingStatus');
  if (bar) bar.style.width = `${Math.round(frac * 100)}%`;
  if (pct) pct.textContent = `${Math.round(frac * 100)}%`;
  if (st && status) st.textContent = status;
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

function handleMissionEvent(type, payload) {
  if (type === 'log') {
    if (ui) ui.addLog(payload);
  } else if (type === 'phase') {
    if (autoDirector) focusForPhase(mission.phase);
    if (ui) ui.update();
  } else if (type === 'staging') {
    if (ui) ui.toast(`${payload.stage} separation confirmed.`, 'success');
    spawnStagePuff(payload.stage);
    if (autoDirector && focus === 'craft') stageCamDistTarget = focusDistance('craft');
  } else if (type === 'touchdown') {
    dust.burst();
    if (ui) ui.toast('Contact light. The Eagle has landed.', 'success', 6500);
    if (autoDirector) setFocus('lm', { distance: 100, force: false });
  } else if (type === 'flag') {
    if (ui) ui.toast('Flag deployed at Tranquility Base.', 'info');
  } else if (type === 'docking') {
    transpositionAnim = 1;
    if (autoDirector) setFocus('craft', { distance: 48, force: true });
    if (ui) ui.toast('Transposition, docking and LM extraction complete.', 'info', 5000);
  } else if (type === 'undock') {
    if (autoDirector) setFocus('lm', { distance: 28, force: false });
    if (ui) ui.toast('Eagle has undocked from Columbia.', 'info');
  } else if (type === 'docked') {
    if (autoDirector) setFocus('craft', { distance: 50, force: true });
    if (ui) ui.toast('Columbia and Eagle are docked.', 'success');
  } else if (type === 'pdi') {
    if (autoDirector) setFocus('lm', { distance: 30, force: false });
    if (ui) ui.toast('PDI · powered descent initiation.', 'warn');
  } else if (type === 'ascent') {
    if (autoDirector) setFocus('lm', { distance: 55, force: false });
    if (ui) ui.toast('Eagle is lifting off from Tranquility Base.', 'info');
  } else if (type === 'tei') {
    if (autoDirector) setFocus('craft', { force: false });
    if (ui) ui.toast('TEI · Columbia is returning to Earth.', 'success');
  } else if (type === 'entry') {
    if (autoDirector) setFocus('craft', { distance: 46, force: false });
    if (ui) ui.toast('Entry interface. CM is go for reentry.', 'warn');
  } else if (type === 'chute') {
    if (ui) ui.toast('Main parachutes deployed.', 'info');
  } else if (type === 'splashdown') {
    splashRings.visible = true;
    if (autoDirector) setFocus('craft', { distance: 15, force: false });
    if (ui) ui.toast('Splashdown. Apollo 11 is safely home.', 'success', 7000);
  } else if (type === 'alarm') {
    if (ui) ui.toast('AGC program alarm · 1202 · guidance continuing.', 'alarm', 6200);
  } else if (type === 'burn') {
    // plume state handled by mission.burn; nothing else
  }
}

function focusForPhase(phase) {
  if (!autoDirector) return;
  if (['prelaunch', 'launch', 'leo', 'translunar', 'lunar-orbit', 'docked', 'return', 'reentry', 'complete'].includes(phase)) {
    if (focus !== 'craft') setFocus('craft', { force: false });
  } else if (['descent', 'surface', 'ascent', 'rendezvous'].includes(phase)) {
    if (focus !== 'lm') setFocus('lm', { force: false });
  }
}

function spawnStagePuff(stage) {
  if (!scene) return;
  const tex = createGlowTexture('rgba(255,255,255,.85)', 'rgba(255,140,30,0)');
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex, color: 0xffd6a0, transparent: true,
    blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  sprite.position.copy(primaryVisual().sub(origin));
  sprite.scale.setScalar(40);
  scene.add(sprite);
  const t0 = performance.now();
  const anim = () => {
    const t = (performance.now() - t0) / 1200;
    sprite.material.opacity = Math.max(0, 1 - t) * 0.7;
    sprite.scale.setScalar(40 + t * 80);
    if (t < 1) requestAnimationFrame(anim); else { scene.remove(sprite); sprite.material.dispose(); }
  };
  anim();
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const actions = {
  begin() {
    if (started) return;
    started = true;
    paused = true;
    ui.setPlaying(false);
    warpTarget = 1000;
    ui.setWarp(1000);
    setFocus('craft', { distance: 285, force: true });
    clearTrail();
    updateUI();
    if (ui) ui.toast('Launch complex 39A · all systems nominal.', 'info');
    introHold = setTimeout(() => {
      paused = false;
      mission.beginLaunch();
      ui.setPlaying(true);
      updateUI();
      introHold = null;
    }, 1200);
  },
  togglePause() {
    if (!started) { actions.begin(); return; }
    if (!mission) return;
    if (mission.phase === 'prelaunch') {
      if (paused) {
        paused = false;
        mission.beginLaunch();
        ui.setPlaying(true);
      } else {
        paused = true;
        ui.setPlaying(false);
      }
      return;
    }
    paused = !paused;
    ui.setPlaying(!paused);
  },
  setWarp(w) {
    warpTarget = clamp(w, 1, 100000);
    ui.setWarp(warpTarget);
  },
  focus(id) {
    if (id === 'site') id = mission.landed ? 'lm' : 'moon';
    if (id === 'lm' && (mission.lmMode === 'stowed' || mission.lmMode === 'jettisoned')) {
      ui.toast('Eagle is not flying free right now.', 'info');
      return;
    }
    setFocus(id);
  },
  jumpTo(id) {
    if (!started) {
      started = true;
      paused = true;
      ui.setPlaying(false);
      document.getElementById('loading')?.classList.add('hidden');
    }
    if (introHold) { clearTimeout(introHold); introHold = null; }
    clearTrail();
    mission.jumpTo(id);
    currentPhase = mission.phase;
    paused = id === 'prelaunch';
    if (id === 'prelaunch') {
      paused = true;
      ui.setPlaying(false);
    } else {
      paused = false;
      ui.setPlaying(true);
    }
    const phase = PHASES.find((p) => p.id === id);
    const targetFocus = phase?.focus === 'lm' ? 'lm' : phase?.focus === 'moon' ? 'moon' : 'craft';
    setFocus(targetFocus, { force: true });
    if (id === 'ascent') { transpositionAnim = 0; }
    updateModels(0);
    updateBodies(0);
    updateOrbits();
    updateUI();
    if (ui) ui.toast(`Time jump · ${phase?.title || id}`, 'info');
    if (mission.landed) {
      flag.visible = true;
      siteLmView.group.visible = mission.phase !== 'surface';
    }
  },
  setVisualScale(visual) {
    const oldScaleR = (focus === 'earth' || focus === 'moon' || focus === 'sun') ? getFocusBodyVisualRadius(focus) : 1;
    visualTarget = visual ? 1 : 0;
    ui.setScaleMode(visual);
    if (focus === 'earth' || focus === 'moon' || focus === 'sun') {
      const baseR = focus === 'sun' ? SUN.radius : focus === 'earth' ? EARTH.radius : MOON.radius;
      const factor = focus === 'sun' ? VISUAL_SCALE.sun : focus === 'earth' ? VISUAL_SCALE.earth : VISUAL_SCALE.moon;
      const newScaleR = baseR * (visual ? factor : 1);
      const curDist = camera.position.distanceTo(controls.target);
      const ratio = curDist / Math.max(oldScaleR, 1);
      const dir = camera.position.clone().sub(controls.target).normalize();
      camera.position.copy(controls.target).addScaledVector(dir, Math.max(newScaleR * 1.03, newScaleR * ratio));
      controls.minDistance = newScaleR * 1.03;
    }
    updateOrbits();
  },
  setLiveTiles(v) {
    liveTilesEnabled = !!v;
    ui.setLiveTiles(liveTilesEnabled);
  },
  setGoogleKey(key) {
    googleMapsKey = (key || '').trim();
    try {
      if (googleMapsKey) localStorage.setItem('apollo11_google_tiles_key', googleMapsKey);
      else localStorage.removeItem('apollo11_google_tiles_key');
    } catch { /* ignore */ }
    if (earthView && earthView.setGoogleKey) earthView.setGoogleKey(googleMapsKey);
    ui.setGoogleKeyStatus(!!googleMapsKey);
  },
  setDirector(v) {
    autoDirector = v;
    ui.setDirector(v);
    if (v) focusForPhase(mission.phase);
  },
  proceedAscent() {
    if (!mission) return;
    mission.requestAscent();
    paused = false;
    ui.setPlaying(true);
    if (autoDirector) setFocus('lm', { distance: 70, force: false });
  },
  pressDSKY(key) {
    return mission.agc.press(key);
  },
  replay() {
    mission.jumpTo('prelaunch');
    started = true;
    paused = true;
    ui.setPlaying(false);
    setFocus('craft', { force: true, distance: 285 });
    clearTrail();
    updateModels(0);
    updateBodies(0);
    updateOrbits();
    updateUI();
    ui.toast('Mission reset. Ready for launch.', 'info');
  },
};

// ---------------------------------------------------------------------------
// Frame loop
// ---------------------------------------------------------------------------

function clearTrail() {
  trail = [];
  lastTrailMet = -1e9;
  if (trailLine) setLine(trailLine, []);
}

function updateTrailHistory() {
  if (!mission) return;
  if (mission.phase === 'prelaunch') return;
  if (mission.met - lastTrailMet > 12 && mission.met > 0) {
    lastTrailMet = mission.met;
    trail.push(mission.primary.pos.clone());
    if (trail.length > 650) trail.shift();
  }
}

function updateUI() {
  if (!ui || !mission) return;
  const cap = mission.warpCap();
  const effective = Math.min(warpTarget, cap);
  ui.updateWarp(warpTarget, effective, effective < warpTarget * 0.99);
  ui.update();
}

function updateModels(dt) {
  if (!mission) return;
  updateShipModels(dt);
}

function frame() {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, clock.getDelta());

  if (started && !paused && mission && !mission.complete) {
    const cap = mission.warpCap();
    const eff = Math.min(warpTarget, cap);
    const simDt = dt * eff;
    if (simDt > 0) {
      mission.advance(simDt);
      updateTrailHistory();
    }
  }

  // visual scale easing
  visualBlend += (visualTarget - visualBlend) * Math.min(1, dt * 5.5);
  if (Math.abs(visualTarget - visualBlend) < 0.001) visualBlend = visualTarget;

  if (mission) {
    // Determine focus origin and camera target before placing the world.
    const at = getFocusVisualPos(focus);
    origin.copy(at);

    updateShipModels(dt);
    updateFocusTarget(dt);

    if (focus === 'earth' || focus === 'moon' || focus === 'sun') {
      controls.minDistance = getFocusBodyVisualRadius(focus) * 1.03;
    }

    controls.update();
    camera.updateMatrixWorld();
    updateBodies(dt);
    updateLabels();

    if (performance.now() - lastOrbitUpdate > 240) {
      lastOrbitUpdate = performance.now();
      updateOrbits();
    }
    if (performance.now() - lastUiUpdate > 90) {
      lastUiUpdate = performance.now();
      updateUI();
    }
    if (lastPlayState !== paused) {
      lastPlayState = paused;
      if (ui) ui.setPlaying(!paused);
    }
  }

  renderer.render(scene, camera);
}

// ---------------------------------------------------------------------------
// Resize
// ---------------------------------------------------------------------------

window.addEventListener('resize', () => {
  if (!renderer || !camera) return;
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, RENDER.maxPixelRatio));
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

init().catch((err) => {
  console.error(err);
  const st = document.getElementById('loadingStatus');
  if (st) st.textContent = `INITIALIZATION ERROR · ${err.message}`;
  const btn = document.getElementById('beginBtn');
  if (btn) btn.disabled = true;
});

// A tiny helper used by OrbitControls import for hover labels if needed later.
export { mission, scene, camera, renderer, actions };
