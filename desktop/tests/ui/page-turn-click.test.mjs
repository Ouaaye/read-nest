/** 用鼠标序列验证两个引擎共享的边缘翻页与避让。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { FoliateAdapter, bindReaderBodyEvents } from '../../../js/core/foliate-adapter.js';

function send(surface, type, clientX, detail = 1) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
        clientX, clientY: 80, pointerType: 'mouse', button: 0, detail,
    });
    assert.equal(surface.dispatchEvent(event), true);
}

test('单栏双栏按宿主坐标翻页，PDF 按页面坐标翻页，其他交互不翻页', async () => {
    const turns = [];
    const host = new EventTarget();
    const container = { nodeType: 1, ownerDocument: host, getBoundingClientRect: () => ({ left: 100, width: 800 }) };
    for (const flow of ['scrolled', 'paginated']) {
        const adapter = new FoliateAdapter(container, { flow });
        const doc = new EventTarget();
        doc.getSelection = () => ({ isCollapsed: true });
        doc.defaultView = { frameElement: { getBoundingClientRect: () => ({ left: -700 }) } };
        adapter._view = { renderer: {} };
        adapter.prev = () => turns.push('prev');
        adapter.next = () => turns.push('next');
        adapter._onSectionLoad({ doc, index: 0 });
        const position = flow === 'scrolled' ? 850 : 1550;
        send(doc, 'pointerdown', position);
        send(doc, 'click', position);
    }
    host.getSelection = () => ({ isCollapsed: true });
    for (const scenario of ['pdf', 'middle', 'selection', 'drag', 'double', 'link', 'annotation', 'dismiss', 'destroy']) {
        const surface = new EventTarget();
        surface.ownerDocument = host;
        surface.closest = selector => scenario === 'link' && selector.includes('a,');
        const cleanup = bindReaderBodyEvents(surface, host, {
            turn: direction => turns.push(`${scenario}:${direction}`), bounds: () => container,
            hitAnnotation: () => scenario === 'annotation',
        });
        if (scenario === 'dismiss') host.addEventListener('readnest-body-press', event => event.preventDefault(), { once: true });
        const position = scenario === 'middle' ? 500 : 850;
        send(surface, 'pointerdown', position);
        if (scenario === 'drag') send(surface, 'mousemove', 720);
        if (scenario === 'selection') host.getSelection = () => ({ isCollapsed: false });
        send(surface, 'click', position);
        host.getSelection = () => ({ isCollapsed: true });
        if (scenario === 'double') {
            send(surface, 'pointerdown', position);
            send(surface, 'click', position, 2);
            send(surface, 'dblclick', position, 2);
        }
        if (scenario === 'destroy') cleanup();
    }
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.deepEqual(turns, ['prev', 'next', 'pdf:next']);
});
