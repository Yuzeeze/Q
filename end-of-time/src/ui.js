import { state } from './state.js';

const ERAS = [
  [0.0, '创生 · 第一缕光'],
  [0.14, '恒星纪元'],
  [0.34, '简并纪元'],
  [0.52, '黑洞纪元'],
  [0.72, '蒸发纪元'],
  [0.9, '最后一秒'],
  [0.999, '时间，止于此'],
];

export function createUI({ onScrub, onToggleSound, onToggleAuto, onToggleHud }) {
  const $ = (id) => document.getElementById(id);
  const ui = $('ui');
  const track = $('track');
  const knob = $('knob');
  const fill = $('fill');
  const era = $('era');
  const roEntropy = $('ro-entropy');
  const roAge = $('ro-age');
  const roRate = $('ro-rate');
  const rewind = $('rewind');
  const btnSound = $('btn-sound');
  const btnAuto = $('btn-auto');
  const btnHud = $('btn-hud');

  let lastEntropy = -1;
  let lastEra = -1;
  let lastRate = '';
  let eraTimer = 0;
  let hudHidden = false;

  function scrub(e) {
    const r = track.getBoundingClientRect();
    onScrub(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
  }
  track.addEventListener('pointerdown', (e) => {
    track.setPointerCapture(e.pointerId);
    track.classList.add('active');
    scrub(e);
  });
  track.addEventListener('pointermove', (e) => {
    if (track.hasPointerCapture(e.pointerId)) scrub(e);
  });
  const end = (e) => {
    track.classList.remove('active');
    if (track.hasPointerCapture(e.pointerId)) track.releasePointerCapture(e.pointerId);
  };
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);

  btnSound.addEventListener('click', onToggleSound);
  btnAuto.addEventListener('click', onToggleAuto);
  btnHud.addEventListener('click', () => toggleHud());

  function toggleHud() {
    hudHidden = !hudHidden;
    ui.classList.toggle('hidden', hudHidden);
    btnHud.classList.toggle('on', hudHidden);
  }

  function setEra(idx) {
    clearTimeout(eraTimer);
    era.classList.add('swap');
    eraTimer = setTimeout(() => {
      era.textContent = ERAS[idx][1];
      era.classList.toggle('final', idx === ERAS.length - 1);
      era.classList.remove('swap');
    }, 420);
  }

  return {
    toggleHud,
    setSound(on) {
      btnSound.classList.toggle('on', on);
    },
    reveal() {
      $('veil').classList.add('clear');
    },
    update() {
      const e = state.entropy;
      if (Math.abs(e - lastEntropy) > 0.0004) {
        lastEntropy = e;
        const pct = `${(e * 100).toFixed(2)}%`;
        knob.style.left = pct;
        fill.style.width = pct;
        roEntropy.textContent = e.toFixed(3);
        roAge.innerHTML = `10<sup>${Math.round(6 + 94 * e)}</sup> 年`;
        let idx = 0;
        for (let i = 0; i < ERAS.length; i++) if (e >= ERAS[i][0]) idx = i;
        if (idx !== lastEra) {
          if (lastEra === -1) {
            era.textContent = ERAS[idx][1];
            era.classList.toggle('final', idx === ERAS.length - 1);
          } else {
            setEra(idx);
          }
          lastEra = idx;
        }
      }
      const rate = `${state.flow < 0 ? '−' : ''}×${Math.abs(state.flow).toFixed(2)}`;
      if (rate !== lastRate) {
        lastRate = rate;
        roRate.textContent = rate;
      }
      rewind.classList.toggle('on', state.rewinding);
      btnAuto.classList.toggle('on', state.auto);
    },
  };
}
