export type CuratedQuote = {
  readonly text: string;
  readonly author: string;
};

export type PickedQuote<T> = {
  readonly quote: T;
  readonly index: number;
};

export const curatedQuotes: readonly CuratedQuote[] = [
  { text: '博学之，审问之，慎思之，明辨之，笃行之。', author: '《礼记·中庸》' },
  { text: '学然后知不足，教然后知困。', author: '《礼记·学记》' },
  { text: '独学而无友，则孤陋而寡闻。', author: '《礼记·学记》' },
  { text: '不闻不若闻之，闻之不若见之，见之不若知之，知之不若行之。', author: '荀子' },
  { text: '学而不思则罔，思而不学则殆。', author: '《论语·为政》' },
  { text: '知之为知之，不知为不知，是知也。', author: '《论语·为政》' },
  { text: '温故而知新，可以为师矣。', author: '《论语·为政》' },
  { text: '读书无疑者，须教有疑；有疑者，却要无疑，到这里方是长进。', author: '朱熹' },
  { text: '旧书不厌百回读，熟读深思子自知。', author: '苏轼' },
  { text: '博观而约取，厚积而薄发。', author: '苏轼' },
  { text: '纸上得来终觉浅，绝知此事要躬行。', author: '陆游' },
  { text: '业精于勤，荒于嬉；行成于思，毁于随。', author: '韩愈' },
  { text: '好读书，不求甚解；每有会意，便欣然忘食。', author: '陶渊明' },
  { text: '读万卷书，行万里路。', author: '董其昌' },
  { text: '为学患无疑，疑则有进。', author: '陆九渊' },
  { text: '敏而好学，不耻下问。', author: '《论语·公冶长》' },
  { text: '循序而渐进，熟读而精思。', author: '朱熹' },
  { text: '在可疑而不疑者，不曾学；学则须疑。', author: '张载' },
  { text: '立身以立学为先，立学以读书为本。', author: '欧阳修' },
  { text: '知者不惑，仁者不忧，勇者不惧。', author: '《论语·子罕》' },
  { text: '学习数学的唯一方法，就是动手去做数学。', author: 'Paul Halmos' },
  { text: '如果一道题解不出来，那就一定有一道更简单的题你也解不出来——先找到它。', author: 'George Pólya' },
  { text: '数学的目标不是计算数字，而是推进人类的理解。', author: 'William Thurston' },
  { text: '数学之美，只向最有耐心的追随者展现。', author: 'Maryam Mirzakhani' },
  { text: '第一原则是绝不欺骗自己——而你自己正是最容易被骗的人。', author: 'Richard Feynman' },
  { text: '我无法创造的东西，我就还没有真正理解。', author: 'Richard Feynman' },
  { text: '生活中没有什么可怕的东西，只有需要被理解的东西。', author: 'Marie Curie' },
  { text: '科学是由事实建成的，正如房屋由石头砌成；但事实的堆积不是科学，正如石堆不是房屋。', author: 'Henri Poincaré' },
  { text: '不是知识本身，而是求知的过程，带来最大的喜悦。', author: 'Carl Friedrich Gauss' },
  { text: '在数学中，你并不是去理解事物，而是去习惯它们。', author: 'John von Neumann' },
  { text: '科学是我们能够讲清楚到足以教给计算机的知识；其余的都是艺术。', author: 'Donald Knuth' },
  { text: '简单是可靠性的前提。', author: 'Edsger W. Dijkstra' },
  { text: '读书不是为了反驳和轻信，而是为了权衡与思考。', author: 'Francis Bacon' },
  { text: '只要活着，就要一直学习如何生活。', author: 'Seneca' },
  { text: '我们无法同时向别人讲授而自己一无所获；人在教导中学习。', author: 'Seneca' },
  { text: '宁要一个善于思考的头脑，不要一个塞满知识的头脑。', author: 'Michel de Montaigne' },
  { text: '我这封信写得长了些，因为我没有时间把它写短。', author: 'Blaise Pascal' },
  { text: '自然这本大书是用数学的语言写成的。', author: 'Galileo Galilei' },
  { text: '凡是能够说清的，都能够说得清楚。', author: 'Ludwig Wittgenstein' },
  { text: '不可能开始学习一个人自以为已经懂得的东西。', author: 'Epictetus' },
] as const;

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;

function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function dayIndexFromKey(dayKey: string): number {
  const trimmed = dayKey.trim();
  const match = trimmed.match(ISO_DAY_RE);
  if (match) {
    const year = Number.parseInt(match[1], 10);
    const month = Number.parseInt(match[2], 10);
    const day = Number.parseInt(match[3], 10);
    const utcMs = Date.UTC(year, month - 1, day);
    const verify = new Date(utcMs);
    if (
      verify.getUTCFullYear() === year
      && verify.getUTCMonth() === month - 1
      && verify.getUTCDate() === day
    ) {
      return Math.floor(utcMs / 86_400_000);
    }
  }
  return hashString(trimmed);
}

function positiveMod(value: number, modulus: number): number {
  return ((value % modulus) + modulus) % modulus;
}

function normalizeUnitRandom(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  if (raw >= 1) return 1 - Number.EPSILON;
  return raw;
}

export function pickDailyQuote<T>(quotes: readonly T[], dayKey: string): PickedQuote<T> | null {
  if (quotes.length === 0) return null;
  const index = positiveMod(dayIndexFromKey(dayKey), quotes.length);
  return { quote: quotes[index], index };
}

export function pickNextRandomQuote<T>(
  quotes: readonly T[],
  currentIndex: number,
  rand: () => number = Math.random,
): PickedQuote<T> | null {
  const len = quotes.length;
  if (len === 0) return null;
  if (len === 1) return { quote: quotes[0], index: 0 };

  const unit = normalizeUnitRandom(rand());
  const hasValidCurrent = Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < len;
  if (!hasValidCurrent) {
    const index = Math.min(len - 1, Math.floor(unit * len));
    return { quote: quotes[index], index };
  }

  const slot = Math.min(len - 2, Math.floor(unit * (len - 1)));
  const index = slot >= currentIndex ? slot + 1 : slot;
  return { quote: quotes[index], index };
}
