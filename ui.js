// ============================================================================
// ui.js — mission-control overlay, DSKY, timeline, labels and telemetry
// ============================================================================

import { PHASES, HISTORIC_EVENTS, MISSION_START_UTC } from './config.js';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const PHASE_ACT_INDEX = {
  prelaunch: 0, launch: 1, tli: 2, loi: 3, descent: 4, ascent: 5, return: 6,
};

function pad(n, w = 2) { return String(n).padStart(w, '0'); }

export function formatMET(sec) {
  sec = Math.max(0, Math.floor(sec));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${pad(d, 3)}:${pad(h)}:${pad(m)}:${pad(s)}`;
}

export function formatDate(d) {
  const day = pad(d.getUTCDate());
  const mon = MONTHS[d.getUTCMonth()];
  const year = d.getUTCFullYear();
  const hh = pad(d.getUTCHours());
  const mm = pad(d.getUTCMinutes());
  return `${day} ${mon} ${year} · ${hh}:${mm} UTC`;
}

function formatInt(n) { return Math.round(n).toLocaleString('en-US'); }

function distance(km, compact = false) {
  if (!Number.isFinite(km)) return '—';
  if (Math.abs(km) < 1000) return `${km.toFixed(compact ? 0 : 1)} km`;
  if (Math.abs(km) < 1000000) return `${formatInt(km)} km`;
  return `${(km / 1000000).toFixed(2)} million km`;
}

function speed(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (Math.abs(ms) < 1000) return `${ms.toFixed(0)} m/s`;
  return `${(ms / 1000).toFixed(2)} km/s`;
}

function duration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}h ${pad(m)}m`;
  if (m > 0) return `${m}m ${pad(s)}s`;
  return `${s}s`;
}

function phasePlannedLabel(met) {
  const h = met / 3600;
  if (h < 1) return `T+${pad(Math.floor(met / 60))}:${pad(Math.floor(met % 60))}`;
  return `+${h.toFixed(1)}h`;
}

const LIGHTS = [
  ['compActy', 'COMP ACTY'], ['uplinkActy', 'UPLINK ACTY'], ['temp', 'TEMP'],
  ['keyRel', 'KEY REL'], ['oprErr', 'OPR ERR'], ['noAtt', 'NO ATT'],
  ['stby', 'STBY'], ['prog', 'PROG'], ['restart', 'RESTART'],
  ['tracker', 'TRACKER'], ['alt', 'ALT'], ['vel', 'VEL'], ['gimbalLock', 'GIMBAL LOCK'],
];

const FOCUS_DEFS = [
  { id: 'sun', label: 'SUN', dot: '#ffd27a' },
  { id: 'earth', label: 'EARTH', dot: '#61b9ff' },
  { id: 'moon', label: 'MOON', dot: '#d9d4c8' },
  { id: 'craft', label: 'COLUMBIA', dot: '#6fe3ff' },
  { id: 'lm', label: 'EAGLE', dot: '#ffc766' },
];

export function createUI({ mission, actions, initialLogs = [] }) {
  const root = document.getElementById('ui-root');
  const labelsRoot = document.getElementById('labels');
  const loading = document.getElementById('loading');
  const beginBtn = document.getElementById('beginBtn');
  const loadingBar = document.getElementById('loadingBar');
  const loadingStatus = document.getElementById('loadingStatus');
  const loadingPct = document.getElementById('loadingPct');

  root.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark"><span>A</span><span>11</span></div>
        <div class="brand-copy">
          <div class="eyebrow">MISSION CONTROL · SIMULATION 001</div>
          <h1>APOLLO 11</h1>
          <div class="tagline">SUN · EARTH · MOON <i>/</i> MARE TRANQUILLITATIS</div>
        </div>
      </div>
      <div class="top-status">
        <div class="live-pill"><span class="live-dot"></span><span>LIVE TELEMETRY</span></div>
        <div class="get-pill"><span>GET</span><b id="topMet">000:00:00:00</b></div>
        <button class="icon-btn" id="helpBtn" aria-label="About this simulation">?</button>
      </div>
    </header>
    <button class="hud-toggle-btn" id="hudToggleBtn" aria-label="Hide or show UI controls" title="Toggle UI (U)">HIDE UI</button>

    <aside class="left-col">
      <section class="panel status-panel">
        <div class="panel-kicker"><span>VEHICLE STATUS</span><span id="flightTag">CM/SM/LM</span></div>
        <div class="phase-row">
          <div>
            <div class="phase-label" id="phaseLabel">PRELAUNCH</div>
            <div class="phase-sub" id="phaseSub">PAD 39A · STACK INTEGRATED</div>
          </div>
          <div class="source-tag" id="sourceTag">COMANCHE 055</div>
        </div>
        <div class="clock-block">
          <div class="clock-cap">GROUND ELAPSED TIME</div>
          <div class="met-display" id="metDisplay">000:00:00:00</div>
          <div class="date-display" id="dateDisplay">16 JUL 1969 · 13:32 UTC</div>
        </div>
        <div class="telemetry-grid">
          <div class="telemetry-cell">
            <span class="cell-cap">ALTITUDE <em id="altRef">EARTH</em></span>
            <b id="altValue">0 m</b>
            <small id="altSub">PAD</small>
          </div>
          <div class="telemetry-cell">
            <span class="cell-cap">VELOCITY</span>
            <b id="velValue">0 m/s</b>
            <small id="velSub">INERTIAL</small>
          </div>
          <div class="telemetry-cell">
            <span class="cell-cap">VERTICAL RATE</span>
            <b id="vsValue">0.0 m/s</b>
            <small>RADIAL</small>
          </div>
          <div class="telemetry-cell">
            <span class="cell-cap">RANGE / MOON</span>
            <b id="moonRange">—</b>
            <small id="earthRange">EARTH · —</small>
          </div>
          <div class="telemetry-cell wide-bar">
            <span class="cell-cap">PROPELLANT <em id="fuelPct">100%</em></span>
            <div class="mini-bar"><i id="fuelBar" style="width:100%"></i></div>
          </div>
          <div class="telemetry-cell wide-bar">
            <span class="cell-cap">MISSION ΔV <em id="dvValue">0 m/s</em></span>
            <div class="mini-bar cyan"><i id="dvBar" style="width:2%"></i></div>
          </div>
        </div>
        <div class="vehicle-line">
          <span><i class="dot cyan"></i><b id="activeVehicle">COLUMBIA</b> <span id="vehicleRole">CSM STACK</span></span>
          <span class="attitude-read"><i></i> ORBITAL MECHANICS · N-BODY</span>
        </div>
      </section>

      <div class="dsky-wrap" id="dskyWrap">
        <div class="dsky">
          <div class="dsky-top">
            <div>
              <div class="dsky-title">AGC · DSKY</div>
              <div class="dsky-source" id="dskySource">COMANCHE 055</div>
            </div>
            <div class="dsky-badge">BLK II</div>
          </div>
          <div class="status-lights" id="statusLights"></div>
          <div class="alarm-banner" id="alarmBanner">
            <span class="alarm-code" id="alarmCode">1202</span>
            <span class="alarm-text" id="alarmText">EXECUTIVE OVERFLOW</span>
            <span class="alarm-ack">RSET</span>
          </div>
          <div class="dsky-display">
            <div class="pvn-row">
              <div class="pvn"><span>PROG</span><b id="dskyProg">00</b></div>
              <div class="pvn"><span>VERB</span><b id="dskyVerb">16</b></div>
              <div class="pvn"><span>NOUN</span><b id="dskyNoun">68</b></div>
              <div class="dsky-entry" id="dskyEntry"></div>
            </div>
            <div class="reg-row">
              <div class="reg">
                <span class="reg-label" id="regLabel1">RANGE NMI</span>
                <b id="reg1">+00000</b>
              </div>
              <div class="reg">
                <span class="reg-label" id="regLabel2">VEL FT/S</span>
                <b id="reg2">+00000</b>
              </div>
              <div class="reg">
                <span class="reg-label" id="regLabel3">PROP %</span>
                <b id="reg3">+00100</b>
              </div>
            </div>
          </div>
          <div class="dsky-program-note" id="dskyProgramNote">FREE FLIGHT / MONITOR</div>
          <div class="keypad">
            <button data-key="VERB">VERB</button><button data-key="NOUN">NOUN</button>
            <button data-key="+">+</button><button data-key="-">−</button><button data-key="CLR">CLR</button>
            <button data-key="7">7</button><button data-key="8">8</button><button data-key="9">9</button>
            <button data-key="PRO">PRO</button><button data-key="ENTR">ENTR</button>
            <button data-key="4">4</button><button data-key="5">5</button><button data-key="6">6</button>
            <button data-key="KEY REL">KEY REL</button><button data-key="RSET">RSET</button>
            <button data-key="1">1</button><button data-key="2">2</button><button data-key="3">3</button>
            <button data-key="0" class="span2">0</button>
          </div>
          <div class="dsky-footer">
            <span>ΔV <b id="dskyDv">0</b> FT/S</span>
            <span>PROP <b id="dskyFuel">100%</b></span>
            <span class="comp-lamp" id="compLamp">COMP ACTY</span>
          </div>
        </div>
      </div>
    </aside>

    <aside class="right-col">
      <section class="panel timeline-panel">
        <div class="panel-kicker"><span>FLIGHT PLAN</span><span>GET / PHASES</span></div>
        <div class="timeline" id="timeline"></div>
      </section>

      <section class="panel optics-panel">
        <div class="panel-kicker"><span>OPTICS</span><span>ORBIT CAMERA</span></div>
        <div class="focus-grid" id="focusGrid"></div>
        <div class="toggle-stack">
          <div class="toggle-row">
            <span>SCALE MODEL</span>
            <div class="segmented" id="scaleToggle">
              <button data-scale="true">TRUE</button><button data-scale="false" class="active">VISUAL</button>
            </div>
          </div>
          <div class="toggle-row">
            <span>AUTO DIRECTOR</span>
            <button class="switch active" id="directorToggle" role="switch" aria-checked="true"><i></i></button>
          </div>
          <div class="toggle-row">
            <span>SATELLITE TILES</span>
            <button class="switch active" id="tilesToggle" role="switch" aria-checked="true"><i></i></button>
          </div>
          <div class="toggle-row">
            <span>IMAGERY SOURCE</span>
            <button class="key-btn" id="googleKeyBtn" title="Optional Google Map Tiles API key">NASA LRO + ESRI</button>
          </div>
        </div>
      </section>

      <section class="panel log-panel">
        <div class="panel-kicker"><span>MISSION LOG</span><span id="logCount">REC</span></div>
        <div class="log-list" id="logList"></div>
      </section>
    </aside>

    <div class="surface-prompt" id="surfacePrompt">
      <div>
        <span class="prompt-kicker">LUNAR SURFACE · TRANQUILITY BASE</span>
        <b>THE EAGLE HAS LANDED</b>
        <span id="surfaceCountdown">ASCENT WINDOW STANDBY</span>
      </div>
      <button id="ascentBtn">PROCEED TO ASCENT <span>›</span></button>
    </div>

    <footer class="timebar">
      <button class="play-btn" id="playBtn" aria-label="Play or pause"><span id="playIcon">Ⅱ</span></button>
      <div class="warp-block">
        <div class="warp-line">
          <span class="warp-name">TIME COMPRESSION</span>
          <b id="warpValue">1,000×</b>
          <span class="warp-effective" id="warpEffective">GUIDANCE LIMIT</span>
        </div>
        <input type="range" id="warpSlider" min="0" max="100" step="0.1" value="60" aria-label="Time warp">
        <div class="warp-ticks"><span>1×</span><span>10×</span><span>100×</span><span>1K</span><span>10K</span><span>100K</span></div>
      </div>
      <div class="timebar-right">
        <span class="auto-warp"><i></i> ADAPTIVE SUBSTEPPING</span>
        <span class="coord">N-BODY · RK4 · SI UNITS</span>
      </div>
    </footer>

    <div class="toast-layer" id="toastLayer"></div>

    <div class="modal" id="helpModal">
      <div class="modal-card help-card">
        <button class="modal-close" data-close="help">×</button>
        <div class="modal-kicker">FLIGHT OPERATIONS MANUAL</div>
        <h2>How to fly</h2>
        <div class="help-grid">
          <div><b>CAMERA</b><p>Drag to orbit, scroll to zoom. Use the OPTICS buttons or click a body label to change focus. Press <code>U</code> or click HIDE UI for an unobstructed view.</p></div>
          <div><b>TIME</b><p>The slider is logarithmic from 1× to 100,000×. During powered flight, docking, and entry the guidance cap reduces warp automatically so the integrator keeps 0.5–2 s substeps. That is the “GUIDANCE LIMIT” badge.</p></div>
          <div><b>DSKY</b><p>Press VERB or NOUN and enter two digits to change the AGC display; PRO + program + ENTR selects a monitor program. RSET clears an alarm. The computer is guidance-inspired, not a yaAGC emulator.</p></div>
          <div><b>JUMP</b><p>The flight-plan buttons reposition the simulation to a validated state vector for that phase: launch, TLI, LOI, landing, ascent, TEI, or entry. You can jump at any time.</p></div>
        </div>
        <div class="source-note">
          <b>GUIDANCE REFERENCES</b> — The program state machine is a modern port inspired by the original Apollo Guidance Computer source in <code>chrislgarry/apollo-11</code>: Comanche055 (CSM) and Luminary099 (LM). P63 braking, P64 approach, P66 vertical descent, P11/P12 insertion, P20 rendezvous, P30 external Δv, and the 1202 executive overflow are represented. Orbital maneuvers use patched-conic targeting against a cached N-body ephemeris; ascent and powered descent are force/guidance-integrated.
        </div>
        <div class="modal-actions"><button class="primary-btn" data-close="help">CLOSE BRIEFING</button></div>
      </div>
    </div>

    <div class="modal" id="completeModal">
      <div class="modal-card complete-card">
        <div class="modal-kicker">RECOVERY OPERATIONS · OCEAN</div>
        <div class="complete-eyebrow">APOLLO 11</div>
        <h2>MISSION ACCOMPLISHED</h2>
        <p>Columbia is stable in the water. The crew is safe. The Eagle rests at Tranquility Base.</p>
        <div class="complete-stats">
          <div><span>GET</span><b id="completeMet">—</b></div>
          <div><span>SPLASHDOWN</span><b id="completeSite">—</b></div>
          <div><span>TOTAL ΔV</span><b id="completeDv">—</b></div>
        </div>
        <div class="modal-actions">
          <button class="primary-btn" id="replayBtn">REPLAY THE MISSION</button>
          <button class="ghost-btn" data-close="complete">STAY IN ORBIT</button>
        </div>
      </div>
    </div>
  `;

  const $ = (s) => root.querySelector(s);

  // -------------------------------------------------------------------------
  // Timeline, focus buttons, DSKY lights
  // -------------------------------------------------------------------------
  const timelineEl = $('#timeline');
  for (const p of PHASES) {
    const btn = document.createElement('button');
    btn.className = 'timeline-item';
    btn.dataset.phase = p.id;
    btn.title = p.description;
    btn.innerHTML = `
      <span class="timeline-dot"></span>
      <span class="timeline-copy">
        <span class="timeline-name">${p.label}</span>
        <span class="timeline-title">${p.title}</span>
      </span>
      <span class="timeline-time">${phasePlannedLabel(p.met)}</span>
    `;
    btn.addEventListener('click', () => actions.jumpTo(p.id));
    timelineEl.appendChild(btn);
  }

  const focusGrid = $('#focusGrid');
  for (const f of FOCUS_DEFS) {
    const b = document.createElement('button');
    b.className = 'focus-btn';
    b.dataset.focus = f.id;
    b.innerHTML = `<i style="--dot:${f.dot}"></i><span>${f.label}</span>`;
    b.addEventListener('click', () => actions.focus(f.id));
    focusGrid.appendChild(b);
  }

  const lightsEl = $('#statusLights');
  for (const [key, label] of LIGHTS) {
    const el = document.createElement('span');
    el.className = 'light';
    el.dataset.light = key;
    el.innerHTML = `<i></i>${label}`;
    lightsEl.appendChild(el);
    el.addEventListener('click', () => {
      if (key === 'oprErr') mission.agc.oprErrTimer = 0;
    });
  }

  // DSKY keypad
  root.querySelectorAll('.keypad button').forEach((b) => {
    b.addEventListener('click', () => {
      b.classList.add('pressed');
      setTimeout(() => b.classList.remove('pressed'), 90);
      const res = actions.pressDSKY(b.dataset.key);
      if (res && !res.ok && res.error) toast(res.error, 'warn');
      update();
    });
  });
  $('#alarmBanner').addEventListener('click', () => {
    actions.pressDSKY('RSET');
    update();
  });

  // Toggles
  $('#scaleToggle').querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', () => {
      const visual = b.dataset.scale === 'false';
      setScaleMode(visual);
      actions.setVisualScale(visual);
    });
  });
  $('#directorToggle').addEventListener('click', () => {
    const next = !$('#directorToggle').classList.contains('active');
    setDirector(next);
    actions.setDirector(next);
  });
  $('#tilesToggle').addEventListener('click', () => {
    const next = !$('#tilesToggle').classList.contains('active');
    setLiveTiles(next);
    if (actions.setLiveTiles) actions.setLiveTiles(next);
  });
  $('#googleKeyBtn').addEventListener('click', () => {
    const current = (() => { try { return localStorage.getItem('apollo11_google_tiles_key') || ''; } catch { return ''; } })();
    const key = window.prompt(
      'Optional: Enter a Google Maps Map Tiles API key to stream Google Satellite 2D tiles for Earth (leave blank to use free Esri World Imagery + NASA LRO Moon Trek):',
      current,
    );
    if (key === null) return;
    if (actions.setGoogleKey) actions.setGoogleKey(key);
  });
  $('#playBtn').addEventListener('click', () => actions.togglePause());
  $('#helpBtn').addEventListener('click', () => openModal('help'));
  let hudHidden = false;
  function setHudHidden(hidden) {
    hudHidden = !!hidden;
    root.classList.toggle('hud-hidden', hudHidden);
    labelsRoot.classList.toggle('hud-hidden', hudHidden);
    const btn = $('#hudToggleBtn');
    if (btn) {
      btn.textContent = hudHidden ? 'SHOW UI' : 'HIDE UI';
      btn.classList.toggle('active', hudHidden);
    }
  }
  $('#hudToggleBtn').addEventListener('click', () => setHudHidden(!hudHidden));
  $('#ascentBtn').addEventListener('click', () => actions.proceedAscent());
  $('#replayBtn').addEventListener('click', () => {
    closeModal('complete');
    actions.replay();
  });
  root.querySelectorAll('[data-close]').forEach((b) => {
    b.addEventListener('click', () => closeModal(b.dataset.close));
  });

  // Warp slider
  const slider = $('#warpSlider');
  let warpTarget = 1000;
  function sliderToWarp(v) { return Math.pow(10, (v / 100) * 5); }
  function warpToSlider(w) { return Math.log10(Math.max(1, w)) / 5 * 100; }
  slider.addEventListener('input', () => {
    warpTarget = sliderToWarp(parseFloat(slider.value));
    actions.setWarp(warpTarget);
    updateWarp(warpTarget, warpTarget);
  });
  document.querySelectorAll('.warp-ticks span').forEach((el) => {
    el.addEventListener('click', () => {
      const txt = el.textContent.replace('×', '');
      const mult = txt.includes('K') ? 1000 : 1;
      const base = parseFloat(txt);
      const w = base * mult;
      setWarp(w);
      actions.setWarp(w);
    });
  });

  // -------------------------------------------------------------------------
  // Labels
  // -------------------------------------------------------------------------
  const LABEL_DEFS = {
    sun: { label: 'SUN', cls: 'sun' },
    earth: { label: 'EARTH', cls: 'earth' },
    moon: { label: 'MOON', cls: 'moon' },
    craft: { label: 'COLUMBIA', cls: 'craft' },
    lm: { label: 'EAGLE', cls: 'lm' },
    site: { label: 'TRANQUILITY BASE', cls: 'site' },
  };
  const labels = {};
  for (const [key, def] of Object.entries(LABEL_DEFS)) {
    const el = document.createElement('button');
    el.className = `space-label ${def.cls}`;
    el.innerHTML = `<i class="label-dot"></i><span class="label-name">${def.label}</span><span class="label-sub"></span>`;
    el.addEventListener('click', () => actions.focus(key));
    labelsRoot.appendChild(el);
    labels[key] = { el, name: def.label, sub: el.querySelector('.label-sub') };
  }

  // -------------------------------------------------------------------------
  // Log / toasts / modals
  // -------------------------------------------------------------------------
  const logList = $('#logList');
  const logCount = $('#logCount');
  let logN = 0;
  function addLog(entry) {
    if (!entry) return;
    const div = document.createElement('div');
    div.className = `log-entry ${entry.tone || 'info'}`;
    div.innerHTML = `<span class="log-time">${formatMET(entry.met)}</span><span class="log-text"></span>`;
    div.querySelector('.log-text').textContent = entry.text;
    logList.prepend(div);
    logN++;
    logCount.textContent = `${String(logN).padStart(2, '0')} REC`;
    while (logList.children.length > 14) logList.lastElementChild.remove();
  }
  initialLogs.slice(-8).forEach(addLog);
  const toastLayer = $('#toastLayer');
  function toast(text, tone = 'info', ms = 3800) {
    const div = document.createElement('div');
    div.className = `toast ${tone}`;
    div.textContent = text;
    toastLayer.appendChild(div);
    requestAnimationFrame(() => div.classList.add('show'));
    setTimeout(() => {
      div.classList.remove('show');
      setTimeout(() => div.remove(), 320);
    }, ms);
  }
  function openModal(name) {
    const modal = name === 'help' ? $('#helpModal') : $('#completeModal');
    modal.classList.add('open');
  }
  function closeModal(name) {
    const modal = name === 'help' ? $('#helpModal') : $('#completeModal');
    modal.classList.remove('open');
  }

  // -------------------------------------------------------------------------
  // State setters
  // -------------------------------------------------------------------------
  let focusId = 'craft';
  let visualScale = true;
  let director = true;
  let paused = false;
  let completeShown = false;
  let lastPromptVisible = false;

  function setFocus(id) {
    focusId = id;
    focusGrid.querySelectorAll('.focus-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.focus === id);
    });
  }
  function setScaleMode(visual) {
    visualScale = visual;
    $('#scaleToggle').querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.scale === (visual ? 'false' : 'true'));
    });
  }
  function setDirector(v) {
    director = v;
    $('#directorToggle').classList.toggle('active', v);
    $('#directorToggle').setAttribute('aria-checked', String(v));
  }
  function setLiveTiles(v) {
    const el = $('#tilesToggle');
    if (!el) return;
    el.classList.toggle('active', v);
    el.setAttribute('aria-checked', String(v));
  }
  function setGoogleKeyStatus(hasGoogle) {
    const el = $('#googleKeyBtn');
    if (!el) return;
    el.textContent = hasGoogle ? 'GOOGLE + LRO' : 'NASA LRO + ESRI';
    el.classList.toggle('active', !!hasGoogle);
  }
  function setPlaying(v) {
    paused = !v;
    $('#playIcon').textContent = v ? 'Ⅱ' : '▶';
    $('#playBtn').classList.toggle('is-paused', !v);
  }
  function setWarp(w) {
    warpTarget = Math.max(1, Math.min(100000, w));
    slider.value = warpToSlider(warpTarget);
    updateWarp(warpTarget, warpTarget);
  }
  function updateWarp(target, effective, capped = false) {
    const label = target >= 1000 ? `${formatInt(target)}×` : `${target.toFixed(target < 10 ? 1 : 0)}×`;
    $('#warpValue').textContent = label;
    const eff = effective >= 1000 ? `${formatInt(effective)}×` : `${effective.toFixed(effective < 10 ? 1 : 0)}×`;
    const badge = $('#warpEffective');
    if (capped && effective < target * 0.98) {
      badge.textContent = `AUTO ${eff}`;
      badge.classList.add('active');
    } else {
      badge.textContent = 'ADAPTIVE LIMIT';
      badge.classList.remove('active');
    }
  }
  function setAutoDirectorActive(v) { setDirector(v); }
  function setVisualScale(v) { setScaleMode(v); }

  function updateLabels(labelData) {
    for (const [key, data] of Object.entries(labelData)) {
      const l = labels[key];
      if (!l) continue;
      if (!data || !data.visible) { l.el.classList.remove('visible'); continue; }
      l.el.classList.add('visible');
      l.el.style.transform = `translate3d(${data.x}px, ${data.y}px, 0)`;
      l.sub.textContent = data.sub || '';
      l.el.classList.toggle('active', key === focusId);
    }
  }

  function setLoading(frac, status) {
    if (loadingBar) loadingBar.style.width = `${Math.round(frac * 100)}%`;
    if (loadingStatus && status) loadingStatus.textContent = status;
    if (loadingPct) loadingPct.textContent = `${Math.round(frac * 100)}%`;
  }

  function bindBegin() {
    if (!beginBtn) return;
    beginBtn.disabled = false;
    beginBtn.addEventListener('click', () => {
      loading.classList.add('hidden');
      setTimeout(() => { loading.style.display = 'none'; }, 900);
      actions.begin();
    });
  }

  // Keyboard shortcuts (don't steal DSKY typing)
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return;
    if (e.code === 'Space') { e.preventDefault(); actions.togglePause(); }
    else if (e.key === '?' || e.key.toLowerCase() === 'h') openModal('help');
    else if (e.key === 'Escape') { closeModal('help'); closeModal('complete'); }
    else if (e.key.toLowerCase() === 'u') setHudHidden(!hudHidden);
    else if (e.key.toLowerCase() === 't') {
      const next = !visualScale;
      setScaleMode(next);
      actions.setVisualScale(next);
    }
  });

  // -------------------------------------------------------------------------
  // Telemetry tick
  // -------------------------------------------------------------------------
  function update() {
    const tel = mission.getTelemetry();
    if (!tel) return;
    const d = mission.agc.display();
    const met = mission.met;
    const date = mission.getMissionDate();

    $('#topMet').textContent = formatMET(met);
    $('#metDisplay').textContent = formatMET(met);
    $('#dateDisplay').textContent = formatDate(date);
    $('#phaseLabel').textContent = (tel.phaseLabel || tel.phase).toUpperCase();
    $('#phaseSub').textContent = `${tel.subphase ? tel.subphase + ' · ' : ''}${tel.craft} · ${tel.body.toUpperCase()} FRAME`;
    $('#sourceTag').textContent = tel.source === 'Luminary099' ? 'LUMINARY 099' : 'COMANCHE 055';
    $('#dskySource').textContent = d.source === 'Luminary099' ? 'LUMINARY 099 · LM' : 'COMANCHE 055 · CSM';
    $('#activeVehicle').textContent = tel.craft === 'Eagle' ? 'EAGLE' : 'COLUMBIA';
    $('#vehicleRole').textContent = mission.lmMode === 'docked' ? 'CSM + LM DOCKED' : mission.landed ? 'LUNAR SURFACE' : mission.lmMode === 'free' ? 'CSM + LM SEPARATE' : 'CSM / LM STACK';
    $('#flightTag').textContent = mission.primaryModel === 'saturn' ? 'SATURN V' : mission.primaryModel === 'cm' ? 'CM' : 'CSM';

    const altKm = tel.altitude / 1000;
    $('#altValue').textContent = altKm > 1000 ? `${formatInt(altKm)} km` : `${altKm.toFixed(altKm < 10 ? 2 : 1)} km`;
    $('#altRef').textContent = tel.body.toUpperCase();
    $('#altSub').textContent = altKm > 50000 ? 'DEEP SPACE' : tel.phase === 'prelaunch' ? 'PAD 39A' : 'RADAR ALTIMETER';
    $('#velValue').textContent = speed(tel.speed);
    $('#velSub').textContent = tel.phase === 'reentry' ? 'ENTRY VELOCITY' : 'INERTIAL';
    $('#vsValue').textContent = `${tel.verticalSpeed >= 0 ? '+' : ''}${tel.verticalSpeed.toFixed(1)} m/s`;
    $('#moonRange').textContent = distance(tel.distanceMoon / 1000);
    $('#earthRange').textContent = `EARTH · ${distance(tel.distanceEarth / 1000)}`;
    const fuel = Math.max(0, Math.min(100, tel.fuel));
    $('#fuelPct').textContent = `${fuel.toFixed(fuel < 10 ? 1 : 0)}%`;
    $('#fuelBar').style.width = `${fuel}%`;
    $('#fuelBar').classList.toggle('low', fuel < 25);
    $('#dvValue').textContent = `${formatInt(tel.dvUsed)} m/s`;
    $('#dvBar').style.width = `${Math.min(100, (tel.dvUsed / 16000) * 100)}%`;

    // DSKY
    $('#dskyProg').textContent = d.prog;
    $('#dskyVerb').textContent = d.verb;
    $('#dskyNoun').textContent = d.noun;
    $('#dskyEntry').textContent = d.entryMode ? `${d.entryMode.toUpperCase()} ${d.entry}` : '';
    $('#dskyProgramNote').textContent = d.programNote || 'MONITOR';
    for (let i = 0; i < 3; i++) {
      const el = $(`#reg${i + 1}`);
      const lab = $(`#regLabel${i + 1}`);
      if (el) el.textContent = d.registers[i];
      if (lab) lab.textContent = d.regLabels[i] || ['R1', 'R2', 'R3'][i];
    }
    for (const [key] of LIGHTS) {
      const el = lightsEl.querySelector(`[data-light="${key}"]`);
      if (!el) continue;
      const on = !!d.lights[key];
      el.classList.toggle('on', on);
      el.classList.toggle('amber', ['oprErr', 'prog', 'restart', 'gimbalLock'].includes(key));
    }
    $('#alarmBanner').classList.toggle('active', !!d.alarm);
    if (d.alarm) {
      $('#alarmCode').textContent = d.alarm.code;
      $('#alarmText').textContent = d.alarm.text || 'PROGRAM ALARM';
    }
    $('#dskyDv').textContent = formatInt((tel.dvUsed || 0) * 3.28084);
    $('#dskyFuel').textContent = `${fuel.toFixed(0)}%`;
    $('#compLamp').classList.toggle('on', d.lights.compActy);

    // Timeline
    let idx = PHASE_ACT_INDEX[mission.act] ?? 0;
    if (mission.phase === 'reentry') idx = 7;
    if (mission.complete) idx = PHASES.length;
    timelineEl.querySelectorAll('.timeline-item').forEach((el, i) => {
      el.classList.toggle('active', i === idx);
      el.classList.toggle('complete', i < idx);
    });

    // Surface prompt
    const showPrompt = mission.landed && mission.phase === 'surface';
    if (showPrompt !== lastPromptVisible) {
      $('#surfacePrompt').classList.toggle('visible', showPrompt);
      lastPromptVisible = showPrompt;
    }
    if (showPrompt) {
      const remain = Math.max(0, mission.surfaceTimer || 0);
      $('#surfaceCountdown').textContent = remain > 0
        ? `ASCENT IN ${duration(remain)} · EVA COMPLETE`
        : 'ASCENT WINDOW OPEN';
    }

    // completion
    if (mission.complete && !completeShown) {
      completeShown = true;
      setTimeout(() => {
      $('#completeMet').textContent = formatMET(mission.met);
      const ll = mission.splashdown?.latLon;
      $('#completeSite').textContent = ll ? `${Math.abs(ll.lat).toFixed(1)}°${ll.lat >= 0 ? 'N' : 'S'} ${Math.abs(ll.lon).toFixed(1)}°${ll.lon >= 0 ? 'E' : 'W'}` : 'PACIFIC';
      $('#completeDv').textContent = `${formatInt(mission.dvUsed)} m/s`;
        openModal('complete');
      }, 2200);
    } else if (!mission.complete) {
      completeShown = false;
    }
  }

  return {
    update,
    labels,
    updateLabels,
    setFocus,
    setScaleMode,
    setVisualScale,
    setDirector,
    setLiveTiles,
    setGoogleKeyStatus,
    setAutoDirectorActive,
    setPlaying,
    setWarp,
    updateWarp,
    setLoading,
    bindBegin,
    addLog,
    toast,
    openModal,
    closeModal,
    isDirector: () => director,
    isVisual: () => visualScale,
  };
}
