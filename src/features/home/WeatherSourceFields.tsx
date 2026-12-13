import { useEffect, useState } from 'react';
import type { WelcomeWeather } from '../../../shared/home.ts';
import type { WeatherCandidate, WeatherProvider } from '../../../server/weatherProxy.ts';
import { message } from '../../services/api.ts';
import { clearWeatherSecret, loadWeatherSecret, saveWeatherSecret, searchWeatherCandidates } from './welcomeWeather.ts';

export const weatherProviders = { openmeteo: 'Open-Meteo', cma: '中国气象台', qweather: '和风天气' } as const;

export function WeatherSourceFields({ weather, change, disabled, active }: {
  weather: WelcomeWeather; change: (weather: WelcomeWeather) => void; disabled: boolean; active: boolean;
}) {
  const provider = weather.provider ?? 'openmeteo';
  const query = weather.city.trim();
  const [search, setSearch] = useState<{ candidates: WeatherCandidate[]; loading?: boolean; error?: string }>({ candidates: [] });
  const [host, setHost] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [configured, setConfigured] = useState(false);
  const [secretBusy, setSecretBusy] = useState(false);
  const [secretFeedback, setSecretFeedback] = useState<{ text: string; error?: boolean }>();

  useEffect(() => {
    setSearch({ candidates: [] });
    if (!active || !query || weather.resolved) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSearch({ candidates: [], loading: true });
      void searchWeatherCandidates(provider, query, controller.signal).then(({ candidates }) => {
        if (!controller.signal.aborted) setSearch({ candidates });
      }).catch((error) => {
        if (!controller.signal.aborted) setSearch({ candidates: [], error: message(error) });
      });
    }, 280);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [active, provider, query, weather.resolved, configured]);

  useEffect(() => {
    if (!active || provider !== 'qweather') return;
    const controller = new AbortController();
    void loadWeatherSecret(controller.signal).then((status) => {
      if (controller.signal.aborted) return;
      setHost(status.host);
      setConfigured(status.configured);
    }).catch((error) => {
      if (!controller.signal.aborted) setSecretFeedback({ text: message(error), error: true });
    });
    return () => controller.abort();
  }, [active, provider]);

  async function updateSecret(clear: boolean) {
    setSecretBusy(true);
    setSecretFeedback(undefined);
    try {
      const status = clear ? await clearWeatherSecret() : await saveWeatherSecret(host, apiKey);
      setConfigured(status.configured);
      setHost(status.host);
      setApiKey('');
      setSecretFeedback({ text: status.configured ? '密钥已保存。' : '密钥已清除。' });
    } catch (failure) {
      setSecretFeedback({ text: message(failure), error: true });
    } finally {
      setSecretBusy(false);
    }
  }

  return <>
    <label>实时天气服务<select value={provider} disabled={disabled || secretBusy}
      onChange={(event) => {
        setApiKey('');
        setSecretFeedback(undefined);
        change({ ...weather, provider: event.target.value as WeatherProvider, resolved: undefined });
      }}>
      {Object.entries(weatherProviders).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
    </select></label>
    <label className="check"><input type="checkbox" checked={weather.includeAqi ?? false} disabled={disabled}
      onChange={(event) => change({ ...weather, includeAqi: event.target.checked })} />显示空气质量</label>
    {provider === 'qweather' && <fieldset className="resource-form" disabled={disabled || secretBusy}>
      <legend>和风天气本机凭据</legend>
      <label>API Host<input value={host} maxLength={120} placeholder="例如 abc.qweatherapi.com" onChange={(event) => setHost(event.target.value)} /></label>
      <label>API Key<input type="password" autoComplete="new-password" value={apiKey} maxLength={256}
        onChange={(event) => setApiKey(event.target.value)} /></label>
      <div className="row">
        <button type="button" disabled={!host.trim() || !apiKey.trim()} onClick={() => void updateSecret(false)}>保存密钥</button>
        <button type="button" disabled={!configured} onClick={() => void updateSecret(true)}>清除密钥</button>
      </div>
      {secretFeedback && <p role={secretFeedback.error ? 'alert' : 'status'}>{secretFeedback.text}</p>}
    </fieldset>}
    <small className={search.error ? 'error' : 'muted'} role={search.error ? 'alert' : 'status'} style={{ minHeight: '1.35em' }}>
      {search.loading ? '正在搜索城市…' : search.error ? search.error : ''}
    </small>
    {search.candidates.length > 0 && <label>候选城市<select value="" disabled={disabled}
      onChange={(event) => {
        const candidate = search.candidates.find(({ id }) => id === event.target.value);
        if (candidate) change({ ...weather, city: candidate.name.slice(0, 40), resolved: candidate });
      }}>
      <option value="">选择城市或站点</option>
      {search.candidates.map(({ id, name, detail }) => <option key={id} value={id}>{name}{detail ? ' · ' + detail : ''}</option>)}
    </select></label>}
    {weather.resolved && <small className="muted">已选 {weather.resolved.name}{weather.resolved.detail ? ' · ' + weather.resolved.detail : ''}</small>}
  </>;
}
