// ============================================================================
// Apollo 11 — Lunar Mission Simulator
// Shared physical constants, scale settings and mission metadata.
// All physics is done in true SI units (metres, kilograms, seconds).
// ============================================================================

export const DEG = Math.PI / 180;
export const HOUR = 3600;
export const DAY = 86400;

export const G = 6.6743e-11;

// Source: NASA planetary fact sheets / IAU 2015 nominal values
export const SUN = {
  mass: 1.98847e30,
  radius: 6.957e8,
  mu: 1.32712440018e20,
};

export const EARTH = {
  mass: 5.9722e24,
  radius: 6.371e6,
  mu: 3.986004418e14,
  rotationPeriod: 86164.0905, // sidereal day
};

export const MOON = {
  mass: 7.342e22,
  radius: 1.7374e6,
  mu: 4.9048695e12,
  orbitA: 3.844e8,
  orbitE: 0.0549,
  inclination: 5.145 * DEG,
  rotationPeriod: 27.321661 * DAY, // tidally locked
};

export const MU_EARTH = G * (EARTH.mass + MOON.mass);
export const AU = 1.495978707e11;
export const EARTH_ORBIT_A = AU;
export const EARTH_ORBIT_E = 0.0167086;

// Visual scale factors. True scale = 1.
export const VISUAL_SCALE = {
  sun: 2.2,
  earth: 3.2,
  moon: 4.0,
  craft: 6.0,
};

// Camera / renderer
export const RENDER = {
  near: 0.08,
  far: 2.2e13,
  fov: 45,
  maxPixelRatio: 2,
};

// Historical mission times (ground elapsed time, seconds)
export const HISTORIC_EVENTS = {
  launch: 0,
  sICCutoff: 162,
  sIISep: 168,
  sIICutoff: 558,
  sIVBCutoff: 702,
  tliIgnition: 9856,
  tliCutoff: 10203,
  docking: 14940,
  loi: 272990,
  undock: 360720,
  pdi: 362395,
  touchdown: 369940,
  ascent: 447720,
  docking2: 461160,
  tei: 487390,
  splashdown: 703115,
};

// The major acts exposed by the mission scrubber.
// `met` is the intended epoch used when the user jumps straight into a phase.
export const PHASES = [
  {
    id: 'prelaunch',
    label: 'Prelaunch',
    title: 'Pad 39A',
    met: 0,
    source: 'Comanche055',
    focus: 'craft',
    short: 'PRELAUNCH',
    description: 'Saturn V / AS-506 standing on Launch Complex 39A. Guidance computer configured for P11.',
  },
  {
    id: 'launch',
    label: 'Launch',
    title: 'Launch & Staging',
    met: 0,
    source: 'Comanche055',
    focus: 'craft',
    short: 'LAUNCH',
    description: 'Liftoff, gravity turn, S-IC / S-II staging and S-IVB Earth-orbit insertion.',
  },
  {
    id: 'tli',
    label: 'TLI',
    title: 'Translunar Injection',
    met: 9856,
    source: 'Comanche055',
    focus: 'craft',
    short: 'TLI',
    description: 'S-IVB J-2 burn to escape velocity, transposition, docking and LM extraction.',
  },
  {
    id: 'loi',
    label: 'LOI',
    title: 'Lunar Orbit Insertion',
    met: 268500,
    source: 'Comanche055',
    focus: 'craft',
    short: 'LOI',
    description: 'Lunar approach and the LOI braking burn into a safe lunar orbit.',
  },
  {
    id: 'descent',
    label: 'Landing',
    title: 'Powered Descent',
    met: 278800,
    source: 'Luminary099',
    focus: 'lm',
    short: 'PDI',
    description: 'LM undocking, PDI, braking phase, approach and touchdown in Mare Tranquillitatis.',
  },
  {
    id: 'ascent',
    label: 'Ascent',
    title: 'Ascent & Rendezvous',
    met: 282000,
    source: 'Luminary099',
    focus: 'lm',
    short: 'ASCENT',
    description: 'Ascent stage liftoff, orbital insertion and rendezvous/docking with Columbia.',
  },
  {
    id: 'return',
    label: 'Return',
    title: 'TEI & Reentry',
    met: 486500,
    source: 'Comanche055',
    focus: 'craft',
    short: 'TEI',
    description: 'Trans-Earth injection, LM jettison, atmospheric entry and Pacific splashdown.',
  },
  {
    id: 'reentry',
    label: 'Reentry',
    title: 'Entry & Splashdown',
    met: 699700,
    source: 'Comanche055',
    focus: 'craft',
    short: 'ENTRY',
    description: 'CM entry interface at 122 km, plasma heating, parachute deployment and splashdown.',
  },
];

export const MISSION_START_UTC = Date.UTC(1969, 6, 16, 13, 32, 0);

export const WARPS = [1, 10, 100, 1000, 10000, 100000];
