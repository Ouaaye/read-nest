/** 合成请求与模型选择，不访问网络。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupDictionary } from '../../../js/services/dict-service.js';
import { createDictController, formatDictSource, resolveDictProviderBadge } from '../../../js/ui/dict-controller.js';

test('免费失败分类、来源与不缓存', async context => {
    const request = context.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });
    const result = await lookupDictionary('hello');
    assert.equal(result.reason, '网络失败');
    assert.deepEqual(result.failedChannels, ['免费词典·英文：网络失败']);
    assert.equal(formatDictSource(result), '本地降级·网络失败（免费词典·英文：网络失败）');
    request.mock.mockImplementation(async () => ({ ok: false, status: 503 }));
    assert.equal((await lookupDictionary('hello')).reason, 'HTTP 503');
    request.mock.mockImplementation(() => new Promise(() => {}));
    assert.equal((await lookupDictionary('hello', { timeout: 5 })).reason, '超时');
    assert.equal((await lookupDictionary('')).reason, '输入不合法');
    assert.equal((await lookupDictionary('this is a long sentence!')).reason, '通道不支持');
});

test('来源行和徽标同源', () => {
    for (const [source, label] of [
        ['AI · vendor/model', 'AI · vendor/model'], ['DeepL 专业版 API', 'DeepL'],
        ['dictionaryapi.dev', '免费词典·英文'], ['zh.wiktionary.org', '免费词典·中文'],
        ['Google Translate public endpoint', '免费翻译·Google'],
    ]) {
        assert.equal(formatDictSource({ source }), label);
        assert.equal(resolveDictProviderBadge(source).label, label);
    }
});

test('中文查词切译为英文仍跟随伴读', async () => {
    const profile = { id: 'active', model: 'fixture', baseUrl: 'https://invalid.example' };
    profile.apiKey = profile.id;
    const calls = [];
    const controller = createDictController({
        state: { dict: {}, dictConfig: { engineType: 'follow', targetLang: 'en' }, settings: {},
            aiProfiles: [profile], aiSkills: [], translateTargetLangs: [], dictViewMode: 'definition' },
        watch: () => () => {}, showToast() {}, persistSetting: () => true, openDictPane() {},
        getActiveAIProfile: () => profile,
        dictService: { lookup: async (query, options) => {
            calls.push([options.mode, options.dictChannel, options.modelId, options.targetLang]);
            return { query, source: 'AI · fixture' };
        } },
    });
    await controller.runLookup('测试');
    await controller.toggleDictViewMode();
    assert.deepEqual(calls, [['definition', 'follow', 'active', 'en'], ['translation', 'follow', 'active', 'en']]);
});
