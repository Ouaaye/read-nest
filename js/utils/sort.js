/**
 * @module utils/sort
 * @description 存储层确定性排序：时间戳优先 + 唯一键平局仲裁。
 *
 * 设计动机：
 *   批量导入、连续高亮会在同一毫秒内产生多条实体；
 *   若排序只比较时间戳，`Array.prototype.sort` 在平局时依赖引擎内部
 *   实现，V8 与 JavaScriptCore 的最终顺序可能不同，导致多端列表顺序抖动。
 *   本模块把仲裁规则固定为「时间戳 → 唯一键 UTF-16 码元字典序」，
 *   使任何引擎、任何初始顺序都得到同一结果，且与 IndexedDB 索引的
 *   字符串排序口径一致（索引游标分页因此可与内存回退排序对齐）。
 */

/**
 * 把时间戳字段归一为可比较的有限数值；缺失或脏值统一回落 0。
 *
 * @param {*} value 原始时间戳字段值。
 * @returns {number} 有限数值时间戳。
 */
export function normalizeTimestampValue(value) {
    if (typeof value === 'symbol') return 0;
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(number) ? number : 0;
}

/**
 * 把平局键归一为可比较字符串；null/undefined 回落空串。
 *
 * @param {*} value 原始唯一键值。
 * @returns {string} 可比较字符串。
 */
function normalizeTieBreakerValue(value) {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return '';
    return String(value);
}

/**
 * 纯唯一键平局仲裁：UTF-16 码元字典序，不借道时间戳比较器。
 *
 * 用于「主字段（标题 / 进度 / 文件夹名）已判等」后的确定性收敛，
 * 语义直白，并省掉一次伪造 0 时间戳的多余函数调用。
 *
 * @param {*} left 左侧唯一键原始值。
 * @param {*} right 右侧唯一键原始值。
 * @param {boolean} [descending=true] 是否降序（与 IndexedDB prev 游标口径一致）。
 * @returns {number} 负数表示 left 在前，正数表示 right 在前，0 表示等价。
 */
export function compareTieBreakerKey(left, right, descending = true) {
    const leftKey = normalizeTieBreakerValue(left);
    const rightKey = normalizeTieBreakerValue(right);
    if (leftKey === rightKey) return 0;

    const order = leftKey < rightKey ? -1 : 1;
    return descending ? -order : order;
}

/**
 * 时间戳优先、唯一键平局仲裁的无副作用比较器。
 *
 * 第一优先级：`timestampKey` 字段（`descending` 为 true 时降序）；
 * 第二优先级：时间戳严格相等时，`tieBreakerKey` 字段按 UTF-16 码元
 * 字典序比较（不用 localeCompare，避免区域设置影响跨端结果）。
 * 排序方向同时作用于平局键，使结果与 IndexedDB `prev` / `next`
 * 索引游标顺序保持一致。
 *
 * @param {Object} a 左侧记录。
 * @param {Object} b 右侧记录。
 * @param {string} [timestampKey='updatedAt'] 时间戳字段名。
 * @param {string} [tieBreakerKey='id'] 平局仲裁字段名。
 * @param {boolean} [descending=true] 是否降序。
 * @returns {number} 负数表示 a 在前，正数表示 b 在前，0 表示完全等价。
 */
export function compareTimestampWithTieBreaker(
    a,
    b,
    timestampKey = 'updatedAt',
    tieBreakerKey = 'id',
    descending = true,
) {
    const leftTime = normalizeTimestampValue(a?.[timestampKey]);
    const rightTime = normalizeTimestampValue(b?.[timestampKey]);
    if (leftTime !== rightTime) {
        return descending ? rightTime - leftTime : leftTime - rightTime;
    }

    return compareTieBreakerKey(a?.[tieBreakerKey], b?.[tieBreakerKey], descending);
}

/**
 * 纯内存自测：同毫秒平局在任意初始乱序下必须收敛到同一顺序。
 *
 * @returns {boolean} 全部断言通过时为 true。
 */
export function __testSortUtilsSuite() {
    function assert(condition, message) {
        if (!condition) throw new Error(message);
    }

    const stamp = 1730000000000;
    const entities = [
        { id: 'c', updatedAt: stamp },
        { id: 'a', updatedAt: stamp },
        { id: 'd', updatedAt: stamp },
        { id: 'b', updatedAt: stamp },
        { id: 'e', updatedAt: stamp - 1 },
    ];
    const snapshot = JSON.stringify(entities);
    const ids = records => records.map(record => record.id).join('');

    // 确定性伪随机（xorshift32），保证测试本身可复现。
    let seed = 0x9e3779b9;
    function shuffle(list) {
        const copy = [...list];
        for (let index = copy.length - 1; index > 0; index -= 1) {
            seed ^= seed << 13; seed >>>= 0;
            seed ^= seed >>> 17;
            seed ^= seed << 5; seed >>>= 0;
            const swap = seed % (index + 1);
            [copy[index], copy[swap]] = [copy[swap], copy[index]];
        }
        return copy;
    }

    try {
        const descCompare = (left, right) =>
            compareTimestampWithTieBreaker(left, right, 'updatedAt', 'id', true);
        const ascCompare = (left, right) =>
            compareTimestampWithTieBreaker(left, right, 'updatedAt', 'id', false);

        for (let round = 0; round < 24; round += 1) {
            assert(ids(shuffle(entities).sort(descCompare)) === 'dcbae',
                `第 ${round} 次乱序降序结果应稳定为 dcbae`);
            assert(ids(shuffle(entities).sort(ascCompare)) === 'eabcd',
                `第 ${round} 次乱序升序结果应稳定为 eabcd`);
        }

        assert(descCompare(entities[0], entities[2]) === -descCompare(entities[2], entities[0]),
            '比较器必须满足反对称性');
        assert(descCompare(entities[0], entities[0]) === 0, '同记录比较应为 0');

        const mixedCase = ['b', 'A', 'a', 'B'].map(id => ({ id, updatedAt: stamp }));
        assert(ids([...mixedCase].sort(descCompare)) === 'baBA',
            '平局仲裁必须使用 UTF-16 码元序而非区域设置排序');

        const duplicated = [{ id: 'x', updatedAt: stamp }, { id: 'x', updatedAt: stamp }];
        assert(descCompare(duplicated[0], duplicated[1]) === 0, '同时间戳同主键应判等');

        // A-28 脏类型破坏性防爆：任何极端入参都必须归一为有限数字，绝不抛 TypeError。
        const dirtyValues = [Symbol('test'), NaN, Infinity, -Infinity, null, undefined, {}, [], '173abc', true];
        for (const dirty of dirtyValues) {
            const normalized = normalizeTimestampValue(dirty);
            assert(typeof normalized === 'number' && Number.isFinite(normalized),
                '脏入参（' + typeof dirty + '）必须归一为有限数字且不得抛异常');
        }
        assert(compareTimestampWithTieBreaker({ id: 'sym', updatedAt: Symbol('ts') }, entities[1], 'updatedAt', 'id', true) > 0,
            'Symbol 时间戳必须安全归零参与降序裁决且不抛 TypeError');

        assert(JSON.stringify(entities) === snapshot, '比较器不得修改传入记录');
        assert(compareTimestampWithTieBreaker({}, {}, 'updatedAt', 'id') === 0,
            '缺失时间戳与主键应安全判等');
    } catch (error) {
        console.error('[utils/sort] 自测失败：', error);
        return false;
    }
    return true;
}
