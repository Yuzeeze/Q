import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_DOCUMENT_TITLE,
  notifyFocusComplete,
  requestNotificationPermission,
  syncDocumentTitle,
} from '../src/services/notifications.ts';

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
