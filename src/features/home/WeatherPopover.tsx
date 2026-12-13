import { Dialog } from '../../components/Dialog.tsx';
import type { ExtendedWeatherForecast } from '../../../server/weatherProxy.ts';
import { localMinuteOfDay } from './welcomeSky.ts';
import { weatherProviders } from './WeatherSourceFields.tsx';
import './weather.css';

const clock = (value: string) => value.match(/\d{2}:\d{2}/u)?.[0] ?? value;

export function WeatherPopover({ data, loading, error, now, close, refresh, settings, saving }: {
  data?: ExtendedWeatherForecast; loading: boolean; error: string; now: Date; close: () => void;
  refresh: () => void; settings: () => void; saving: boolean;
}) {
  const hours = data?.hourly.slice(0, 24) ?? [];
  const days = data?.daily.slice(0, 5) ?? [];
  const unit = data?.unit === 'f' ? '°F' : '°C';
  const hourLow = Math.min(...hours.map(({ temperature }) => temperature));
  const hourSpan = Math.max(1, Math.max(...hours.map(({ temperature }) => temperature)) - hourLow);
  const points = hours.map(({ temperature }, index) =>
    `${hours.length === 1 ? 150 : 12 + 276 * index / (hours.length - 1)},${72 - (temperature - hourLow) / hourSpan * 54}`);
  const dayLow = Math.min(...days.map(({ low }) => low));
  const daySpan = Math.max(1, Math.max(...days.map(({ high }) => high)) - dayLow);
  const minute = localMinuteOfDay(now, data?.utcOffsetSeconds);
  const solar = data?.sunriseMinute !== undefined && data?.sunsetMinute !== undefined && data.sunsetMinute > data.sunriseMinute
    ? Math.max(0, Math.min(1, (minute - data.sunriseMinute) / (data.sunsetMinute - data.sunriseMinute))) : undefined;
  return <Dialog title="天气预报" onClose={close} className="weather-popover" portalRoot saving={saving}>
    <div className="weather-popover-content">
      {data && <>
        <div className="weather-popover-current">
          <div><h3>{data.city}</h3><small>{weatherProviders[data.provider]} · {data.label}</small></div>
          <strong>{data.temperature}{unit}</strong>
        </div>
        <div className="weather-popover-metrics">
          {data.feelsLike !== undefined && <span>体感 {data.feelsLike}{unit}</span>}
          {data.humidity !== undefined && <span>湿度 {data.humidity}%</span>}
          {(data.windDirection || data.windSpeedKmh !== undefined || data.windScale) &&
            <span>风 {data.windDirection} {data.windSpeedKmh !== undefined ? data.windSpeedKmh + ' km/h' : data.windScale}</span>}
          {data.aqi !== undefined && <span>AQI {data.aqi}</span>}
          {data.pm25 !== undefined && <span>PM2.5 {data.pm25} μg/m³</span>}
        </div>
        {data.alarm && <p role="status">{data.alarm}</p>}
        {data.sunrise && data.sunset && <section aria-label="日出日落">
          <svg className="weather-plot weather-sun" viewBox="0 0 200 62" aria-hidden="true">
            <path d="M 15,54 Q 100,-38 185,54" fill="none" stroke="currentColor" strokeDasharray="4 4" />
            {solar !== undefined && <circle cx={15 + solar * 170} cy={54 - 184 * solar * (1 - solar)} r="5" fill="currentColor" />}
          </svg>
          <div className="weather-label-pair"><span>日出 {clock(data.sunrise)}</span><span>日落 {clock(data.sunset)}</span></div>
        </section>}
        {hours.length > 0 && <section aria-label="逐小时预报">
          <h3>逐小时预报</h3>
          <svg className="weather-plot weather-hourly" viewBox="0 0 300 88" aria-hidden="true">
            <polyline points={points.join(' ')} fill="none" stroke="currentColor" strokeWidth="2" />
            {points.map((point, index) => {
              const [x, y] = point.split(',');
              return <circle key={index} cx={x} cy={y} r="2.5" fill="currentColor" />;
            })}
          </svg>
          <ul className="plain-list weather-hours">{hours.map(({ time, temperature, precipitationProbability }, index) =>
            <li key={time + index}><time>{clock(time)}</time><strong>{temperature}°</strong>
              {precipitationProbability !== undefined && <small>降水 {precipitationProbability}%</small>}</li>)}</ul>
        </section>}
        {days.length > 0 && <section aria-label="未来天气">
          <h3>未来 {days.length} 天</h3>
          <ul className="plain-list weather-days">{days.map(({ date, low, high, label, precipitationProbability }) =>
            <li key={date}><time dateTime={date}>{date.slice(5)}</time><span>{label}</span><span className="weather-temp-num">{low}°</span>
              <span className="weather-range" aria-hidden="true"><i style={{ marginInlineStart: `${(low - dayLow) / daySpan * 100}%`,
                width: `${Math.max(3, (high - low) / daySpan * 100)}%` }} /></span>
              <span className="weather-temp-num">{high}°</span><small>{precipitationProbability === undefined ? '' : `降水 ${precipitationProbability}%`}</small></li>)}</ul>
        </section>}
        {!hours.length && !days.length && <p className="muted">当前天气服务未返回逐小时或多日预报。</p>}
      </>}
      <div className="row weather-popover-footer">
        <button type="button" disabled={loading || saving} onClick={refresh}>刷新预报</button>
        <button type="button" disabled={saving} onClick={settings}>天气设置</button>
        <span className="weather-popover-status">
          {loading ? <span className="muted" role="status">正在更新天气…</span>
            : error ? <span className="error" role="alert" title={error}>{error}</span> : null}
        </span>
      </div>
    </div>
  </Dialog>;
}
