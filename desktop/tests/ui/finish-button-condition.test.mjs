/** 直接喂入引擎页位，区分单章、末章及 PDF 的最后一页。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { FoliateAdapter } from '../../../js/core/foliate-adapter.js';
import { isFinishLocation } from '../../../js/ui/reader-layout-controller.js';

test('单章与多章均要求末章末页，排除前后占位页', () => {
    const adapter = new FoliateAdapter({ nodeType: 1 }, { flow: 'paginated' });
    const renderer = { pages: 5, page: 1 };
    adapter._view = { renderer };
    for (const total of [1, 4]) {
        const relocate = current => adapter._toLocation({ section: { total, current }, location: { current: 99 } });
        renderer.page = 1;
        assert.equal(isFinishLocation(relocate(total - 1), false, 2), false);
        renderer.page = 3;
        if (total > 1) assert.equal(isFinishLocation(relocate(0), false, 2), false);
        assert.equal(isFinishLocation(relocate(total - 1), false, 2), true);
        assert.equal(isFinishLocation(relocate(total - 1), false, 1), false);
    }
});

test('滚动末章到达底部才可见，完成态保留', () => {
    const adapter = new FoliateAdapter({ nodeType: 1 }, { flow: 'scrolled' });
    const renderer = { viewSize: 2500, end: 800 };
    adapter._view = { renderer };
    const finishButton = { style: {}, dataset: {}, setAttribute() {} };
    adapter._navEntries.set({}, { index: 0, finishButton });
    const section = { current: 0, total: 1 };
    adapter._toLocation({ section });
    assert.equal(finishButton.style.visibility, 'hidden');
    renderer.end = 2500;
    adapter._toLocation({ section });
    assert.equal(finishButton.style.visibility, 'visible');
    adapter.setFinished(true);
    assert.match(finishButton.textContent, /✓/u);
});

test('PDF 进度与页号双门', () => {
    const visible = (pageNumber, percent) => isFinishLocation({ pageNumber, numPages: 300, percent }, true, 1);
    assert.equal(visible(299, 99.7), false);
    assert.equal(visible(300, 98), false);
    assert.equal(visible(300, 100), true);
});
