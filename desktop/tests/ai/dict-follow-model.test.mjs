/**
 * @module desktop/tests/ai/dict-follow-model
 * @description R018 F3 回归：查词「跟随伴读模型」必须解析出可用 Profile 的
 * engineType/model/apiKey；历史会话绑定到无 Key 旧模型时回退到默认/其余可用模型。
 *
 * 运行：`node --test desktop/tests/ai/dict-follow-model.test.mjs`
 * 边界：纯内存合成配置；不读真实 localStorage、不发网络请求。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createDictController } from '../../../js/ui/dict-controller.js';

const TEST_API_KEY = 'unit-test-key';

function makeState(overrides = {}) {
    return {
        dict: { query: '', direction: '', result: null, loading: false },
        dictConfig: { engineType: 'follow', boundModelId: 'default' },
        dictViewMode: 'definition',
        translateTargetLangs: [],
        aiProfiles: [],
        defaultModelId: 'default',
        currentBook: null,
        settings: { open: false },
        aiSkills: [],
        ...overrides,
    };
}

function createController(state, profiles) {
    return createDictController({
        state,
        watch: () => () => {},
        showToast: () => {},
        persistSetting: () => true,
        getActiveAIProfile: () => profiles.active,
        getDefaultAIProfile: () => profiles.default,
    });
}

const STALE = {
    id: 'stale-session',
    name: '旧会话模型',
    apiKey: '',
    baseUrl: 'https://stale.invalid/v1',
    model: 'stale-model',
};
const WORKING = {
    id: 'p-working',
    name: '可用模型',
    apiKey: TEST_API_KEY,
    baseUrl: 'https://api.example.invalid/v1',
    model: 'good-model',
};
const OTHER = {
    id: 'p-other',
    name: '另一可用模型',
    apiKey: TEST_API_KEY,
    baseUrl: 'https://other.example.invalid/v1',
    model: 'other-model',
};

test('当前会话模型无 Key 时回退到默认伴读模型并带上 API Key', () => {
    const state = makeState({ aiProfiles: [STALE, WORKING], defaultModelId: WORKING.id });
    const effective = createController(state, { active: STALE, default: WORKING }).getEffectiveDictModel();
    assert.equal(effective.engineType, 'ai');
    assert.equal(effective.channel, 'follow');
    assert.equal(effective.modelId, WORKING.id);
    assert.equal(effective.modelConfig?.model, 'good-model');
    assert.equal(effective.modelConfig?.baseUrl, 'https://api.example.invalid/v1');
    assert.equal(effective.modelConfig?.apiKey, TEST_API_KEY);
    assert.equal(effective.fallbackKey, '');
});

test('当前会话模型可用时优先使用会话模型，不被默认模型覆盖', () => {
    const state = makeState({ aiProfiles: [WORKING, OTHER], defaultModelId: OTHER.id });
    const effective = createController(state, { active: WORKING, default: OTHER }).getEffectiveDictModel();
    assert.equal(effective.channel, 'follow');
    assert.equal(effective.modelId, WORKING.id);
    assert.equal(effective.modelConfig?.model, 'good-model');
    assert.equal(effective.modelConfig?.apiKey, TEST_API_KEY);
});

test('默认模型也不可用时回退到其余可用模型', () => {
    const state = makeState({ aiProfiles: [STALE, OTHER], defaultModelId: STALE.id });
    const effective = createController(state, { active: STALE, default: STALE }).getEffectiveDictModel();
    assert.equal(effective.channel, 'follow');
    assert.equal(effective.modelId, OTHER.id);
    assert.equal(effective.modelConfig?.model, 'other-model');
});

test('全部模型都缺 Key 时仍降级免费通道并返回稳定原因键', () => {
    const state = makeState({ aiProfiles: [STALE], defaultModelId: STALE.id });
    const effective = createController(state, { active: STALE, default: STALE }).getEffectiveDictModel();
    assert.equal(effective.engineType, 'free');
    assert.equal(effective.channel, 'free');
    assert.equal(effective.fallbackKey, 'stale-session:api-key-missing');
    assert.match(effective.fallbackReason, /API Key/u);
});
