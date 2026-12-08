import {
  BookOpen, ChartNoAxesColumnIncreasing, CheckCircle2, Clock, Compass,
  Feather, Flame, Heart, Puzzle, Sparkles, Target, Zap,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { PluginIcon } from '../../../shared/plugins.ts';

const iconMap: Record<PluginIcon, LucideIcon> = {
  puzzle: Puzzle,
  sparkles: Sparkles,
  target: Target,
  flame: Flame,
  book: BookOpen,
  clock: Clock,
  check: CheckCircle2,
  chart: ChartNoAxesColumnIncreasing,
  compass: Compass,
  heart: Heart,
  zap: Zap,
  feather: Feather,
};

export const pluginIconLabels: Record<PluginIcon, string> = {
  puzzle: '拼图',
  sparkles: '星芒',
  target: '目标',
  flame: '火焰',
  book: '书本',
  clock: '时钟',
  check: '勾选',
  chart: '图表',
  compass: '罗盘',
  heart: '心形',
  zap: '闪电',
  feather: '羽毛',
};

export function resolvePluginIcon(icon?: PluginIcon): LucideIcon {
  return icon ? (iconMap[icon] ?? Puzzle) : Puzzle;
}
