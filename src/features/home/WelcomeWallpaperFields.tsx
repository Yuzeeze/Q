import type { Home } from '../../../shared/home.ts';
import type { RootGrant } from '../../../shared/files.ts';
import { isPagesDemo } from '../../services/api.ts';

type WallpaperSettings = Pick<NonNullable<Home['welcome']>, 'wallpaper' | 'wallpaperOpacity' | 'wallpaperTint'>;
const presets = { mist: '晨雾', coast: '海岸', forest: '林间', dusk: '晚霞', sand: '沙丘', night: '夜空' } as const;

export function WelcomeWallpaperFields({ value, change, roots }: {
  value: WallpaperSettings; change: (next: WallpaperSettings) => void; roots: RootGrant[];
}) {
  const current = value.wallpaper;
  return <fieldset className="resource-form">
    <legend>欢迎横幅壁纸</legend>
    <label>壁纸来源<select value={current?.kind === 'preset' ? current.preset : current?.kind ?? ''}
      onChange={(event) => {
        const preset = event.target.value;
        if (preset === 'local') change({ ...value, wallpaper: { kind: 'local', location: { rootId: '', path: '' } } });
        else change({ ...value, wallpaper: preset ? { kind: 'preset', preset: preset as keyof typeof presets } : undefined });
      }}>
      <option value="">默认横幅</option>
      {Object.entries(presets).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      {!isPagesDemo && <option value="local">授权目录图片</option>}
      {isPagesDemo && current?.kind === 'local' && <option value="local" disabled>本机图片</option>}
    </select></label>
    {current?.kind === 'local' && !isPagesDemo && <>
      <label>壁纸授权目录<select required value={current.location.rootId}
        onChange={(event) => change({ ...value, wallpaper: { kind: 'local', location: { ...current.location, rootId: event.target.value } } })}>
        <option value="">选择已授权目录</option>
        {roots.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label>壁纸相对路径<input required maxLength={1600} value={current.location.path} placeholder="图片/壁纸.jpg"
        onChange={(event) => change({ ...value, wallpaper: { kind: 'local', location: { ...current.location, path: event.target.value } } })} /></label>
    </>}
    {current && <>
      <label>壁纸不透明度 · {value.wallpaperOpacity ?? 40}%<input aria-label="壁纸不透明度" type="range" min={0} max={70}
        value={value.wallpaperOpacity ?? 40} onChange={(event) => change({ ...value, wallpaperOpacity: event.target.valueAsNumber })} /></label>
      <label>主题染色强度 · {value.wallpaperTint ?? 25}%<input aria-label="主题染色强度" type="range" min={0} max={70}
        value={value.wallpaperTint ?? 25} onChange={(event) => change({ ...value, wallpaperTint: event.target.valueAsNumber })} /></label>
    </>}
  </fieldset>;
}
