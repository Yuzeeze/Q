import {
  Archive, Atom, Bookmark, BookOpen, Calculator, Calendar, Camera, ClipboardList,
  Clock, Code, Compass, Database, FileText, Film, FlaskConical, Folder,
  Globe, GraduationCap, Headphones, Heart, Image, Laptop, Link, ListTodo,
  MapPin, Music, NotebookPen, Palette, Pin, Search, Star, Terminal,
} from 'lucide-react';

export const resourceIcons = {
  archive: [Archive, '归档'], atom: [Atom, '物理'], bookmark: [Bookmark, '书签'], book: [BookOpen, '书本'],
  calculator: [Calculator, '计算'], calendar: [Calendar, '日程'], camera: [Camera, '摄影'], clipboard: [ClipboardList, '清单'],
  clock: [Clock, '时钟'], code: [Code, '代码'], compass: [Compass, '探索'], database: [Database, '数据'],
  document: [FileText, '文档'], film: [Film, '电影'], flask: [FlaskConical, '实验'], folder: [Folder, '文件夹'],
  globe: [Globe, '网站'], 'graduation-cap': [GraduationCap, '课程'], headphones: [Headphones, '音频'], heart: [Heart, '爱心'],
  image: [Image, '图片'], laptop: [Laptop, '电脑'], link: [Link, '链接'], tasks: [ListTodo, '任务'],
  'map-pin': [MapPin, '位置'], music: [Music, '音乐'], notebook: [NotebookPen, '笔记'], palette: [Palette, '设计'],
  pin: [Pin, '置顶'], search: [Search, '搜索'], star: [Star, '收藏'], terminal: [Terminal, '终端'],
} as const;

export function resourceIcon(value: string) {
  if (!value.startsWith('lucide:')) return undefined;
  const name = value.slice(7);
  return Object.hasOwn(resourceIcons, name) ? resourceIcons[name as keyof typeof resourceIcons][0] : undefined;
}
