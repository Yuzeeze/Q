import type { CSSProperties } from 'react';
import type { WeatherCondition } from '../../../shared/home.ts';
import type { SkyPhase } from './welcomeSky.ts';
import { weatherConditionMeta } from './welcomeWeather.ts';

const rainDrops = [
  { left: 5, delay: -0.4, duration: 2.1, height: 34, width: 1.15, opacity: 0.56 },
  { left: 11, delay: -1.5, duration: 1.65, height: 46, width: 1.5, opacity: 0.78 },
  { left: 17, delay: -0.9, duration: 2.25, height: 28, width: 1.1, opacity: 0.48 },
  { left: 23, delay: -1.8, duration: 1.75, height: 42, width: 1.45, opacity: 0.72 },
  { left: 29, delay: -0.2, duration: 2.05, height: 32, width: 1.15, opacity: 0.54 },
  { left: 36, delay: -1.2, duration: 1.6, height: 48, width: 1.5, opacity: 0.8 },
  { left: 42, delay: -2.0, duration: 2.2, height: 30, width: 1.1, opacity: 0.5 },
  { left: 49, delay: -0.6, duration: 1.7, height: 44, width: 1.45, opacity: 0.74 },
  { left: 55, delay: -1.6, duration: 2.15, height: 34, width: 1.15, opacity: 0.56 },
  { left: 62, delay: -0.3, duration: 1.55, height: 50, width: 1.55, opacity: 0.82 },
  { left: 68, delay: -1.3, duration: 2.1, height: 30, width: 1.1, opacity: 0.52 },
  { left: 74, delay: -0.8, duration: 1.7, height: 44, width: 1.45, opacity: 0.76 },
  { left: 80, delay: -1.9, duration: 2.2, height: 32, width: 1.15, opacity: 0.54 },
  { left: 86, delay: -0.5, duration: 1.6, height: 46, width: 1.5, opacity: 0.78 },
  { left: 91, delay: -1.4, duration: 2.0, height: 36, width: 1.2, opacity: 0.6 },
  { left: 96, delay: -1.0, duration: 1.8, height: 40, width: 1.35, opacity: 0.68 },
  // Extra layer shown for heavyRain and storm
  { left: 8, delay: -0.7, duration: 1.25, height: 52, width: 1.6, opacity: 0.82 },
  { left: 20, delay: -1.1, duration: 1.15, height: 54, width: 1.55, opacity: 0.8 },
  { left: 33, delay: -0.35, duration: 1.3, height: 48, width: 1.5, opacity: 0.76 },
  { left: 45, delay: -0.95, duration: 1.1, height: 56, width: 1.65, opacity: 0.86 },
  { left: 58, delay: -0.15, duration: 1.25, height: 50, width: 1.55, opacity: 0.8 },
  { left: 71, delay: -0.8, duration: 1.15, height: 54, width: 1.6, opacity: 0.84 },
  { left: 83, delay: -0.5, duration: 1.2, height: 52, width: 1.55, opacity: 0.8 },
  { left: 94, delay: -1.05, duration: 1.3, height: 46, width: 1.45, opacity: 0.74 },
] as const;

const snowFlakes = [
  { left: 6, delay: -1.2, duration: 8.6, size: 5.2, drift: 16, opacity: 0.84 },
  { left: 13, delay: -4.8, duration: 9.8, size: 3.8, drift: -12, opacity: 0.68 },
  { left: 20, delay: -2.5, duration: 7.9, size: 6.0, drift: 18, opacity: 0.9 },
  { left: 27, delay: -6.1, duration: 10.4, size: 4.0, drift: -14, opacity: 0.7 },
  { left: 34, delay: -0.9, duration: 8.2, size: 5.4, drift: 14, opacity: 0.84 },
  { left: 41, delay: -3.7, duration: 9.4, size: 3.6, drift: -10, opacity: 0.64 },
  { left: 48, delay: -5.4, duration: 7.6, size: 6.4, drift: 20, opacity: 0.92 },
  { left: 55, delay: -1.8, duration: 10.2, size: 4.4, drift: -16, opacity: 0.76 },
  { left: 62, delay: -4.2, duration: 8.8, size: 5.5, drift: 14, opacity: 0.86 },
  { left: 69, delay: -2.9, duration: 9.1, size: 4.2, drift: -12, opacity: 0.72 },
  { left: 76, delay: -6.6, duration: 8.4, size: 5.8, drift: -15, opacity: 0.88 },
  { left: 82, delay: -0.5, duration: 9.6, size: 4.0, drift: 12, opacity: 0.7 },
  { left: 88, delay: -3.3, duration: 7.8, size: 6.2, drift: -18, opacity: 0.9 },
  { left: 94, delay: -7.1, duration: 10.6, size: 3.8, drift: 10, opacity: 0.68 },
  { left: 38, delay: -7.8, duration: 8.9, size: 4.8, drift: 14, opacity: 0.78 },
  { left: 66, delay: -1.4, duration: 9.3, size: 4.6, drift: -14, opacity: 0.76 },
] as const;

const starPoints = [
  { left: 46, top: 20, delay: -1.1, duration: 4.1, size: 3.2, glint: false },
  { left: 54, top: 34, delay: -0.6, duration: 3.8, size: 4.0, glint: true },
  { left: 61, top: 18, delay: -2.1, duration: 4.6, size: 2.8, glint: false },
  { left: 67, top: 44, delay: -3.2, duration: 4.3, size: 3.0, glint: false },
  { left: 72, top: 24, delay: -1.4, duration: 3.4, size: 4.4, glint: true },
  { left: 78, top: 38, delay: -3.0, duration: 5.0, size: 3.0, glint: false },
  { left: 83, top: 17, delay: -0.9, duration: 4.1, size: 3.6, glint: false },
  { left: 88, top: 32, delay: -2.5, duration: 4.4, size: 4.2, glint: true },
  { left: 93, top: 22, delay: -1.7, duration: 3.9, size: 2.8, glint: false },
  { left: 95, top: 48, delay: -0.3, duration: 4.8, size: 3.2, glint: false },
] as const;

export function WeatherSkyEffects({ condition, phase }: { condition: WeatherCondition; phase: SkyPhase }) {
  const { atmosphere } = weatherConditionMeta[condition];
  if (atmosphere === 'rain' || atmosphere === 'storm') {
    const heavy = condition !== 'rain';
    const drops = heavy ? rainDrops : rainDrops.slice(0, 16);
    return <div className="welcome-weather-layer welcome-weather-rain" data-intensity={heavy ? 'heavy' : 'light'}>
      {atmosphere === 'storm' && <span className="welcome-weather-flash" />}
      {drops.map((drop, index) => <i key={index} style={{
        left: `${drop.left}%`,
        width: `${drop.width}px`,
        height: `${drop.height}px`,
        opacity: drop.opacity,
        animationDelay: `${drop.delay}s`,
        animationDuration: `${heavy ? (drop.duration * 0.78).toFixed(2) : drop.duration}s`,
      }} />)}
    </div>;
  }
  if (atmosphere === 'snow') {
    return <div className="welcome-weather-layer welcome-weather-snow">
      {snowFlakes.map((flake, index) => <i key={index} style={{
        left: `${flake.left}%`,
        width: `${flake.size}px`,
        height: `${flake.size}px`,
        opacity: flake.opacity,
        animationDelay: `${flake.delay}s`,
        animationDuration: `${flake.duration}s`,
        '--snow-drift': `${flake.drift}px`,
      } as CSSProperties} />)}
    </div>;
  }
  if (atmosphere === 'cloudy' || atmosphere === 'fog') {
    return <div className="welcome-weather-layer welcome-weather-mist" data-density={atmosphere}>
      <span className="welcome-mist-band welcome-mist-a" />
      <span className="welcome-mist-band welcome-mist-b" />
      <span className="welcome-mist-band welcome-mist-c" />
    </div>;
  }
  if (atmosphere === 'wind') {
    return <div className="welcome-weather-layer welcome-weather-wind">
      <i className="welcome-wind-a" />
      <i className="welcome-wind-b" />
      <i className="welcome-wind-c" />
      <i className="welcome-wind-d" />
    </div>;
  }
  if (condition === 'clear' && (phase === 'evening' || phase === 'night')) {
    return <div className="welcome-weather-layer welcome-weather-stars">
      {starPoints.map((star, index) => <i key={index} data-glint={star.glint ? 'true' : undefined} style={{
        left: `${star.left}%`,
        top: `${star.top}%`,
        width: `${star.size}px`,
        height: `${star.size}px`,
        animationDelay: `${star.delay}s`,
        animationDuration: `${star.duration}s`,
      }} />)}
    </div>;
  }
  return null;
}
