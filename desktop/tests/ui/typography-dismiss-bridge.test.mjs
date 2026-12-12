/** 合成 iframe 与宿主文档，验证排版浮层的延迟关闭。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { FoliateAdapter, bindReaderBodyEvents } from '../../../js/core/foliate-adapter.js';
import { createReaderLayoutController } from '../../../js/ui/reader-layout-controller.js';

test('正文与 PDF 关闭排版面板，不拦截选区，内部点击与关闭态无副作用', () => {
    const host = new EventTarget();
    const chapter = new EventTarget();
    const pdf = new EventTarget();
    const adapter = new FoliateAdapter({ nodeType: 1, ownerDocument: host });
    adapter._onSectionLoad({ doc: chapter, index: 0 });
    const unbind = bindReaderBodyEvents(pdf, host);
    const pending = [];
    const layout = createReaderLayoutController({ document: host, setTimeout: callback => pending.push(callback) });
    for (const surface of [chapter, pdf]) {
        layout.toggleTypographyPopover();
        host.closest = () => true;
        host.dispatchEvent(new Event('pointerdown'));
        delete host.closest;
        assert.equal(pending.length, 0);
        assert.equal(surface.dispatchEvent(new Event('pointerdown', { cancelable: true })), true);
        assert.equal(layout.showTypographyPopover.value, true);
        pending.shift()();
        assert.equal(layout.showTypographyPopover.value, false);
        surface.dispatchEvent(new Event('pointerdown'));
        assert.equal(pending.length, 0);
    }
    adapter._docCleanups.get(chapter)();
    unbind();
    layout.toggleTypographyPopover();
    chapter.dispatchEvent(new Event('pointerdown'));
    pdf.dispatchEvent(new Event('pointerdown'));
    assert.equal(pending.length, 0);
    layout.destroyReaderLayoutController();
});
