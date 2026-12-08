import type { PointerEvent } from 'react';

export function onCardSpotlightMove(event: PointerEvent<HTMLElement>) {
  if (event.pointerType !== 'mouse') return;
  const target = event.currentTarget;
  const bounds = target.getBoundingClientRect();
  target.style.setProperty('--spot-x', Math.round(event.clientX - bounds.left) + 'px');
  target.style.setProperty('--spot-y', Math.round(event.clientY - bounds.top) + 'px');
}
