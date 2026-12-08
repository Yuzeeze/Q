import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  OPML_MAX_CATEGORY_LENGTH,
  OPML_MAX_DEPTH,
  OPML_MAX_FEEDS,
  OPML_MAX_TITLE_LENGTH,
  decodeXmlEntities,
  exportOpml,
  parseOpml,
  parseOpmlDocument,
} from '../shared/opml.ts';
import type { OpmlFeedItem } from '../shared/opml.ts';
import {
  ambientAudio,
  createAmbientAudioController,
  suggestedSoundForWeather,
} from '../src/services/ambientAudio.ts';
import {
  DEFAULT_DOCUMENT_TITLE,
  notifyFocusComplete,
  requestNotificationPermission,
  syncDocumentTitle,
} from '../src/services/notifications.ts';

test('parses standard flat OPML with BOM, self-closing, and paired outline tags', () => {
  const xml = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>My Feeds &amp; Notes</title>
  </head>
  <body>
    <outline text="Fallback Name" title="Preferred Title" type="rss" xmlUrl="https://example.com/feed.xml" htmlUrl="https://example.com/" description="Daily summary" />
    <outline text="Paired Atom" type="atom" xmlUrl="https://atom.example.org/index.atom"></outline>
    <outline xmlUrl="https://notitle.example.net/rss" />
    <outline text="Category Attr" xmlUrl="https://cat.example.net/rss" category="/Science/Physics" />
  </body>
</opml>`;

  const doc = parseOpmlDocument(xml);
  assert.equal(doc.isOpml, true);
  assert.equal(doc.title, 'My Feeds & Notes');
  assert.equal(doc.truncated, false);
  assert.equal(doc.skippedInvalid, 0);
  assert.equal(doc.duplicatesRemoved, 0);
  assert.deepEqual(doc.feeds, [
    {
      title: 'Preferred Title',
      xmlUrl: 'https://example.com/feed.xml',
      htmlUrl: 'https://example.com/',
      category: '',
      description: 'Daily summary',
      type: 'rss',
    },
    {
      title: 'Paired Atom',
      xmlUrl: 'https://atom.example.org/index.atom',
      category: '',
      type: 'atom',
    },
    {
      title: 'https://notitle.example.net/rss',
      xmlUrl: 'https://notitle.example.net/rss',
      category: '',
    },
    {
      title: 'Category Attr',
      xmlUrl: 'https://cat.example.net/rss',
      category: 'Science / Physics',
    },
  ]);
});

test('parses 3-level nested Follow-style OPML and preserves parent stack across paired feeds', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>Follow Export</title></head>
  <body>
    <outline text="空文件夹" />
    <outline text="另一个空文件夹"></outline>
    <outline text="技术" title="技术">
      <outline text="AI" title="AI">
        <outline text="论文" title="论文">
          <outline text="arXiv cs.AI" xmlUrl="https://rss.arxiv.org/rss/cs.AI" htmlUrl="https://arxiv.org/list/cs.AI/recent"></outline>
          <outline text="arXiv cs.LG" xmlUrl="https://rss.arxiv.org/rss/cs.LG" />
        </outline>
        <outline text="AI Weekly" xmlUrl="https://aiweekly.example/feed" />
      </outline>
      <outline text="前端">
        <outline text="Vite Blog" xmlUrl="https://vite.dev/blog.rss" />
      </outline>
    </outline>
    <outline text="Root Feed" xmlUrl="https://root.example/rss" />
  </body>
</opml>`;

  const feeds = parseOpml(xml);
  assert.deepEqual(
    feeds.map(({ title, category }) => [title, category]),
    [
      ['arXiv cs.AI', '技术 / AI / 论文'],
      ['arXiv cs.LG', '技术 / AI / 论文'],
      ['AI Weekly', '技术 / AI'],
      ['Vite Blog', '技术 / 前端'],
      ['Root Feed', ''],
    ],
  );
});

test('decodes XML entities without double-decoding and handles astral/invalid code points safely', () => {
  assert.equal(decodeXmlEntities('&amp; &lt; &gt; &quot; &apos;'), '& < > " \'');
  assert.equal(decodeXmlEntities('&amp;lt;script&amp;gt;'), '&lt;script&gt;');
  assert.equal(decodeXmlEntities('&#65;&#x4E2D;&#128640;'), 'A中🚀');
  assert.equal(decodeXmlEntities('a&#0;b&#x07;c&#xD800;d&#99999999;'), 'abc&#xD800;d&#99999999;');

  const xml = `<opml version="2.0"><body>
    <outline text="R&amp;D &lt;Lab&gt; &#x4E2D;&#25991;">
      <outline title='&quot;Quotes&quot; &amp; &apos;Single&apos; &#128218;' xmlUrl='https://example.com/feed?a=1&amp;b=2' description='&amp;amp; literal' />
    </outline>
  </body></opml>`;
  const [feed] = parseOpml(xml);
  assert.equal(feed.category, 'R&D <Lab> 中文');
  assert.equal(feed.title, '"Quotes" & \'Single\' 📚');
  assert.equal(feed.xmlUrl, 'https://example.com/feed?a=1&b=2');
  assert.equal(feed.description, '&amp; literal');
});

test('handles single-quoted attributes, angle brackets inside quotes, comments, and case-insensitive tags', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8'?>
  <OPML version='2.0'>
    <HEAD><TITLE><![CDATA[Research > General]]></TITLE></HEAD>
    <BODY>
      <!-- <outline text="Commented" xmlUrl="https://ignored.example/rss" /> -->
      <OUTLINE TEXT='A > B "quoted"' XMLURL='https://single.example.com/rss' HTMLURL='https://single.example.com/' />
      <outline title="X > Y 'single'" xmlUrl="http://plain.example.com/feed" />
    </BODY>
  </OPML>`;

  const doc = parseOpmlDocument(xml);
  assert.equal(doc.title, 'Research > General');
  assert.deepEqual(doc.feeds, [
    {
      title: 'A > B "quoted"',
      xmlUrl: 'https://single.example.com/rss',
      htmlUrl: 'https://single.example.com/',
      category: '',
    },
    {
      title: "X > Y 'single'",
      xmlUrl: 'http://plain.example.com/feed',
      category: '',
    },
  ]);
});

test('deduplicates feeds by normalized xmlUrl while preserving first occurrence', () => {
  const xml = `<opml version="2.0"><body>
    <outline text="First" xmlUrl="https://example.com/feed/" />
    <outline text="Dup Case" xmlUrl="https://EXAMPLE.COM/feed" />
    <outline text="Dup Port" xmlUrl="https://example.com:443/feed/" />
    <outline text="Dup Hash" xmlUrl="https://example.com/feed#section" />
    <outline text="Distinct Query" xmlUrl="https://example.com/feed?tag=ai" />
    <outline text="Distinct Scheme" xmlUrl="http://example.com/feed" />
  </body></opml>`;

  const doc = parseOpmlDocument(xml);
  assert.equal(doc.duplicatesRemoved, 3);
  assert.deepEqual(
    doc.feeds.map(({ title, xmlUrl }) => [title, xmlUrl]),
    [
      ['First', 'https://example.com/feed/'],
      ['Distinct Query', 'https://example.com/feed?tag=ai'],
      ['Distinct Scheme', 'http://example.com/feed'],
    ],
  );
});

test('rejects unsafe URL schemes, credentials, and DTD entity declarations', () => {
  const xml = `<!DOCTYPE opml>
  <opml version="2.0"><body>
    <outline text="JS" xmlUrl="javascript:alert(1)" />
    <outline text="File" xmlUrl="file:///etc/passwd" />
    <outline text="Data" xmlUrl="data:text/xml,%3Crss/%3E" />
    <outline text="FTP" xmlUrl="ftp://example.com/rss.xml" />
    <outline text="Creds" xmlUrl="https://user:secret@example.com/rss.xml" />
    <outline text="Relative" xmlUrl="//example.com/rss.xml" />
    <outline text="Bad HtmlUrl" xmlUrl="https://safe.example.com/rss.xml" htmlUrl="javascript:void(0)" />
    <outline text="Too Long" xmlUrl="https://safe.example.com/${'a'.repeat(1700)}" />
  </body></opml>`;

  const doc = parseOpmlDocument(xml);
  assert.equal(doc.skippedInvalid, 7);
  assert.deepEqual(doc.feeds, [
    {
      title: 'Bad HtmlUrl',
      xmlUrl: 'https://safe.example.com/rss.xml',
      category: '',
    },
  ]);

  const xxe = `<!DOCTYPE opml [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><opml><body></body></opml>`;
  assert.throws(() => parseOpml(xxe), /DTD/u);

  const exportedUnsafe = exportOpml([
    { title: 'Evil', xmlUrl: 'javascript:alert(1)', category: 'Bad' },
    { title: 'Good', xmlUrl: 'https://good.example/rss', htmlUrl: 'file:///C:/Windows/win.ini', category: 'OK' },
  ]);
  assert.equal(exportedUnsafe.includes('javascript:'), false);
  assert.equal(exportedUnsafe.includes('file:///'), false);
  assert.equal(parseOpml(exportedUnsafe).length, 1);
});

test('enforces deep nesting guard (>8) and survives extreme nesting without stack overflow', () => {
  const open8 = Array.from({ length: OPML_MAX_DEPTH }, (_, i) => `<outline text="L${i + 1}">`).join('');
  const close8 = '</outline>'.repeat(OPML_MAX_DEPTH);

  const xml = `<opml version="2.0"><body>
    ${open8}
      <outline text="At Depth 8" xmlUrl="https://depth8.example/rss"></outline>
      <outline text="L9">
        <outline text="Too Deep" xmlUrl="https://depth9.example/rss" />
        <outline text="L10">
          <outline text="Way Too Deep" xmlUrl="https://depth10.example/rss" />
        </outline>
      </outline>
      <outline text="Still Depth 8" xmlUrl="https://depth8b.example/rss" />
    ${close8}
    <outline text="Sibling Root" xmlUrl="https://root.example/rss" />
  </body></opml>`;

  const doc = parseOpmlDocument(xml);
  assert.ok(doc.depthCapped >= 1);
  assert.deepEqual(
    doc.feeds.map(({ title, category }) => [title, category]),
    [
      ['At Depth 8', 'L1 / L2 / L3 / L4 / L5 / L6 / L7 / L8'],
      ['Still Depth 8', 'L1 / L2 / L3 / L4 / L5 / L6 / L7 / L8'],
      ['Sibling Root', ''],
    ],
  );

  // Iterative parser must handle massive nesting cleanly in O(n) time & O(maxDepth) stack.
  const bombDepth = 15_000;
  const bombXml = `<opml version="2.0"><body>${'<outline text="x">'.repeat(bombDepth)}<outline xmlUrl="https://deep.example/rss" />${'</outline>'.repeat(bombDepth)}<outline text="After" xmlUrl="https://after.example/rss" /></body></opml>`;
  const bombFeeds = parseOpml(bombXml);
  assert.deepEqual(bombFeeds.map((f) => f.title), ['After']);
});

test('caps parsed and exported feeds at 300 and bounds field lengths', () => {
  const outlines = Array.from(
    { length: OPML_MAX_FEEDS + 50 },
    (_, i) => `<outline text="Feed ${i}" xmlUrl="https://feeds.example.com/${i}.xml" />`,
  ).join('\n');
  const doc = parseOpmlDocument(`<opml version="2.0"><body>${outlines}</body></opml>`);
  assert.equal(doc.feeds.length, OPML_MAX_FEEDS);
  assert.equal(doc.truncated, true);
  assert.equal(doc.feeds[0].xmlUrl, 'https://feeds.example.com/0.xml');
  assert.equal(doc.feeds[OPML_MAX_FEEDS - 1].xmlUrl, `https://feeds.example.com/${OPML_MAX_FEEDS - 1}.xml`);

  const longTitle = '标'.repeat(400);
  const longFolder = '类'.repeat(100);
  const longXml = `<opml version="2.0"><body>
    <outline text="${longFolder}"><outline text="${longFolder}"><outline text="${longFolder}"><outline text="${longFolder}">
      <outline title="${longTitle}" xmlUrl="https://long.example.com/rss" />
    </outline></outline></outline></outline>
  </body></opml>`;
  const [bounded] = parseOpml(longXml);
  assert.ok(bounded.title.length <= OPML_MAX_TITLE_LENGTH);
  assert.ok(bounded.category.length <= OPML_MAX_CATEGORY_LENGTH);

  assert.throws(() => parseOpml(`<opml>${' '.repeat(200)}</opml>`, { maxInputChars: 128 }), /过大/u);
});

test('round-trips parseOpml(exportOpml(feeds)) preserving titles, URLs, metadata, and shared nested folders', () => {
  const original: OpmlFeedItem[] = [
    {
      title: 'Root & Direct <Feed>',
      xmlUrl: 'https://root.example.com/rss.xml?a=1&b=2',
      htmlUrl: 'https://root.example.com/',
      category: '',
      description: 'Top-level "notes" & \'updates\'',
      type: 'rss',
    },
    {
      title: 'arXiv cs.AI',
      xmlUrl: 'https://rss.arxiv.org/rss/cs.AI',
      htmlUrl: 'https://arxiv.org/list/cs.AI/recent',
      category: '技术 / AI / 论文',
      type: 'rss',
    },
    {
      title: 'arXiv cs.CL',
      xmlUrl: 'https://rss.arxiv.org/rss/cs.CL',
      category: '技术 / AI / 论文',
      type: 'atom',
    },
    {
      title: 'React Releases',
      xmlUrl: 'https://github.com/facebook/react/releases.atom',
      htmlUrl: 'https://github.com/facebook/react/releases',
      category: '技术 / 前端',
      description: 'Official changelog',
      type: 'atom',
    },
    {
      title: 'Terence Tao',
      xmlUrl: 'https://terrytao.wordpress.com/feed/',
      category: '学术 / 数学',
      type: 'rss',
    },
  ];

  const xml = exportOpml(original, 'Q 学习订阅 <2026>');
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">'));
  // Shared parent folder "技术" must appear only once as an opening outline.
  assert.equal(xml.match(/<outline text="技术" title="技术">/gu)?.length, 1);

  const doc = parseOpmlDocument(xml);
  assert.equal(doc.title, 'Q 学习订阅 <2026>');
  assert.deepEqual(doc.feeds, original);
});

test('ambientAudio degrades gracefully headless, keeps stable snapshots, and maps weather', () => {
  const s1 = ambientAudio.getState();
  const s2 = ambientAudio.getState();
  assert.equal(s1, s2);
  assert.equal(s1.supported, false);
  assert.equal(s1.active, null);

  let notifications = 0;
  const unsub = ambientAudio.subscribe(() => {
    notifications += 1;
  });
  ambientAudio.setVolume(0.7);
  assert.equal(ambientAudio.getState().volume, 0.7);
  assert.equal(notifications, 1);
  ambientAudio.setVolume(0.7);
  assert.equal(notifications, 1);
  ambientAudio.setVolume(5);
  assert.equal(ambientAudio.getState().volume, 1);
  ambientAudio.setVolume(-2);
  assert.equal(ambientAudio.getState().volume, 0);
  ambientAudio.setVolume(Number.NaN);
  assert.equal(ambientAudio.getState().volume, 0);
  ambientAudio.setVolume(0.45);
  assert.equal(ambientAudio.play('rain'), false);
  ambientAudio.stop();
  ambientAudio.playFocusChime('bowl');
  unsub();

  assert.equal(suggestedSoundForWeather('rain'), 'rain');
  assert.equal(suggestedSoundForWeather('heavyRain'), 'rain');
  assert.equal(suggestedSoundForWeather('storm'), 'rain');
  assert.equal(suggestedSoundForWeather('wind'), 'wind');
  assert.equal(suggestedSoundForWeather('snow'), 'fireplace');
  assert.equal(suggestedSoundForWeather('clear'), null);
  assert.equal(suggestedSoundForWeather('cloudy'), null);
  assert.equal(suggestedSoundForWeather('fog'), null);
  assert.equal(suggestedSoundForWeather(undefined), null);
});

test('ambientAudio anchors fade-in/fade-out explicitly, handles partial-start errors, and cleans up nodes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  type ParamEvent = { op: 'cancel' | 'set' | 'linear' | 'exp' | 'hold'; value?: number; time: number };
  const masterEvents: ParamEvent[] = [];
  const oscTypes: string[] = [];
  let createdNodes = 0;
  let startedSources = 0;
  let stoppedNodes = 0;
  let disconnectedNodes = 0;
  let failOnStartCall = 0;
  let failOnLinearRamp = false;
  let activeCtx: FakeAudioContext | null = null;

  const makeParam = (initial = 0, log?: ParamEvent[]) => ({
    value: initial,
    cancelAndHoldAtTime(time: number) {
      log?.push({ op: 'hold', time });
      return this;
    },
    cancelScheduledValues(time: number) {
      log?.push({ op: 'cancel', time });
      return this;
    },
    setValueAtTime(value: number, time: number) {
      this.value = value;
      log?.push({ op: 'set', value, time });
      return this;
    },
    linearRampToValueAtTime(target: number, endTime: number) {
      if (failOnLinearRamp) throw new Error('ramp failure');
      log?.push({ op: 'linear', value: target, time: endTime });
      return this;
    },
    exponentialRampToValueAtTime(target: number, endTime: number) {
      log?.push({ op: 'exp', value: target, time: endTime });
      return this;
    },
  });

  const makeNode = () => {
    createdNodes += 1;
    let disconnected = false;
    return {
      connect() {},
      disconnect() {
        if (!disconnected) {
          disconnected = true;
          disconnectedNodes += 1;
        }
      },
    };
  };

  class FakeAudioContext {
    state: AudioContextState = 'running';
    sampleRate = 8000;
    currentTime = 1.0;
    gainCount = 0;
    destination = { connect() {}, disconnect() {} };
    constructor() {
      activeCtx = this;
    }
    resume() {
      this.state = 'running';
      return Promise.resolve();
    }
    suspend() {
      this.state = 'suspended';
      return Promise.resolve();
    }
    createGain() {
      this.gainCount += 1;
      const trackLog = this.gainCount === 1 ? masterEvents : undefined;
      return { ...makeNode(), gain: makeParam(1, trackLog) };
    }
    createBiquadFilter() {
      return { ...makeNode(), type: 'lowpass', frequency: makeParam(440), Q: makeParam(1), gain: makeParam(0) };
    }
    createBuffer(channels: number, length: number) {
      const arrays = Array.from({ length: channels }, () => new Float32Array(length));
      return { getChannelData: (idx: number) => arrays[idx] };
    }
    createBufferSource() {
      let stopped = false;
      return {
        ...makeNode(),
        buffer: null,
        loop: false,
        start() {
          startedSources += 1;
          if (failOnStartCall > 0 && startedSources === failOnStartCall) {
            throw new Error('source start failure');
          }
        },
        stop() {
          if (!stopped) {
            stopped = true;
            stoppedNodes += 1;
          }
        },
      };
    }
    createOscillator() {
      let stopped = false;
      const osc = {
        ...makeNode(),
        type: 'sine',
        frequency: makeParam(440),
        start() {
          startedSources += 1;
          oscTypes.push(osc.type);
        },
        stop() {
          if (!stopped) {
            stopped = true;
            stoppedNodes += 1;
          }
        },
      };
      return osc;
    }
  }

  const scope = globalThis as Record<string, unknown>;
  const prevAudioContext = scope.AudioContext;
  scope.AudioContext = FakeAudioContext;
  try {
    const controller = createAmbientAudioController();
    assert.equal(controller.getState().supported, true);
    assert.equal(controller.play('pink', 1), true);
    assert.equal(controller.getState().active, 'pink');

    // Never relies on unanchored cancelAndHoldAtTime in Chromium/Edge.
    assert.equal(masterEvents.some((e) => e.op === 'hold'), false);
    assert.deepEqual(masterEvents.slice(0, 4), [
      { op: 'set', value: 0, time: 1.0 },
      { op: 'cancel', time: 1.0 },
      { op: 'set', value: 0, time: 1.0 },
      { op: 'linear', value: 0.42, time: 1.4 },
    ]);

    // Mid-ramp interruption at t=1.2 anchors at exact interpolated 0.21 instead of jumping.
    assert.ok(activeCtx);
    (activeCtx as FakeAudioContext).currentTime = 1.2;
    controller.setVolume(0.5);
    const setAnchor = masterEvents.find((e) => e.op === 'set' && e.time === 1.2);
    assert.ok(setAnchor && Math.abs((setAnchor.value ?? 0) - 0.21) < 1e-6);

    // Post-ramp fade-out at t=2.0 explicitly anchors at settled gain before ramping to 0 at 2.3.
    (activeCtx as FakeAudioContext).currentTime = 2.0;
    controller.stop();
    assert.equal(controller.getState().active, null);
    const fadeAnchor = masterEvents.at(-2);
    const fadeEnd = masterEvents.at(-1);
    assert.equal(fadeAnchor?.op, 'set');
    assert.equal(fadeAnchor?.time, 2.0);
    assert.ok((fadeAnchor?.value ?? 0) > 0.1);
    assert.deepEqual(fadeEnd, { op: 'linear', value: 0, time: 2.3 });

    // Switch through all 6 presets + harmonic sine chimes.
    for (const preset of ['rain', 'wind', 'fireplace', 'pink', 'brown', 'cafe'] as const) {
      assert.equal(controller.play(preset), true);
      assert.equal(controller.getState().active, preset);
    }
    controller.stop();
    controller.playFocusChime('bowl');
    controller.playFocusChime('bell');
    controller.playFocusChime('soft');
    assert.ok(oscTypes.length > 0 && oscTypes.every((kind) => kind === 'sine'));

    t.mock.timers.tick(4000);
    assert.equal(disconnectedNodes, createdNodes);
    assert.equal(stoppedNodes, startedSources);

    // Partial failure inside buildVoice (2nd source.start throws) must dispose already-created nodes.
    const beforeCreated = createdNodes;
    const beforeDisconnected = disconnectedNodes;
    failOnStartCall = startedSources + 2;
    assert.equal(controller.play('rain'), false);
    assert.equal(controller.getState().active, null);
    assert.equal(disconnectedNodes - beforeDisconnected, createdNodes - beforeCreated);
    failOnStartCall = 0;

    // Failure during post-build rampTo must dispose the newly built voice immediately.
    const beforeRampCreated = createdNodes;
    const beforeRampDisconnected = disconnectedNodes;
    failOnLinearRamp = true;
    assert.equal(controller.play('brown'), false);
    assert.equal(controller.getState().active, null);
    assert.equal(disconnectedNodes - beforeRampDisconnected, createdNodes - beforeRampCreated);
    failOnLinearRamp = false;
  } finally {
    if (prevAudioContext === undefined) {
      delete scope.AudioContext;
    } else {
      scope.AudioContext = prevAudioContext;
    }
  }
});

test('notifications helpers degrade safely headless, handle permissions/errors, and sync document title cleanly', async () => {
  assert.equal(await requestNotificationPermission(), 'unsupported');
  assert.equal(await notifyFocusComplete('完成', '休息 5 分钟'), false);
  syncDocumentTitle({ display: '24:12', label: '', mode: 'focus' });

  const scope = globalThis as Record<string, unknown>;
  const prevDoc = scope.document;
  const prevWin = scope.window;
  const fakeDoc = { title: DEFAULT_DOCUMENT_TITLE };
  const sent: Array<{ title: string; body?: string }> = [];
  let shouldThrow = false;

  class FakeNotification {
    static permission: NotificationPermission = 'default';
    static requestPermission = async (): Promise<NotificationPermission> => {
      if (shouldThrow) throw new Error('blocked');
      FakeNotification.permission = 'granted';
      return 'granted';
    };
    onclick: (() => void) | null = null;
    constructor(title: string, options?: NotificationOptions) {
      if (shouldThrow) throw new TypeError('Illegal constructor');
      sent.push({ title, body: options?.body });
    }
    close() {}
  }

  scope.document = fakeDoc;
  scope.window = { Notification: FakeNotification, focus() {} };
  try {
    assert.equal(await notifyFocusComplete('未授权', '忽略'), false);
    assert.equal(await requestNotificationPermission(), 'granted');
    assert.equal(await notifyFocusComplete('专注完成', '休息 5 分钟'), true);
    assert.deepEqual(sent, [{ title: '专注完成', body: '休息 5 分钟' }]);

    shouldThrow = true;
    assert.equal(await notifyFocusComplete('异常', '不抛出'), false);
    FakeNotification.permission = 'default';
    assert.equal(await requestNotificationPermission(), 'denied');

    syncDocumentTitle({ display: '24:12', label: '', mode: 'focus' });
    assert.equal(fakeDoc.title, '24:12 · 专注 — My Learning Workspace');

    syncDocumentTitle({ display: '24:12', label: '专注', mode: 'focus' });
    assert.equal(fakeDoc.title, '24:12 · 专注 — My Learning Workspace');

    syncDocumentTitle({ display: '18:05', label: '线性代数', mode: 'focus' });
    assert.equal(fakeDoc.title, '18:05 · 专注 · 线性代数 — My Learning Workspace');

    syncDocumentTitle({ display: '04:30', label: '', mode: 'short' }, 'Custom Base');
    assert.equal(fakeDoc.title, '04:30 · 短休 — Custom Base');

    syncDocumentTitle({ display: '14:59', label: '', mode: 'long' });
    assert.equal(fakeDoc.title, '14:59 · 长休 — My Learning Workspace');

    syncDocumentTitle(null);
    assert.equal(fakeDoc.title, DEFAULT_DOCUMENT_TITLE);
  } finally {
    if (prevDoc === undefined) delete scope.document;
    else scope.document = prevDoc;
    if (prevWin === undefined) delete scope.window;
    else scope.window = prevWin;
  }
});
