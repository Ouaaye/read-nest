/**
 * @module desktop/tests/ai/ai-skill-optional
 * @description R018 F4 回归：引文问 AI 的技能必须可取消；取消后请求 payload 不带技能，
 * 引文仍随 user 消息提交；没有技能时输入框也要能发送普通问题。
 *
 * 运行：`node --test desktop/tests/ai/ai-skill-optional.test.mjs`
 * 边界：纯内存；不访问网络、不启动浏览器或 Electron。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAiContextMessages } from '../../../js/services/ai-service.js';
import { createAiChatController } from '../../../js/ui/ai-chat-controller.js';

const TEST_API_KEY = 'unit-test-key';

function createHarness() {
    const state = {
        aiProfiles: [{
            id: 'p1',
            name: '回归模型',
            apiKey: TEST_API_KEY,
            baseUrl: 'https://example.invalid/v1',
            model: 'unit-test-model',
            reasoningEffort: 'medium',
            isDefault: true,
        }],
        defaultModelId: 'p1',
        aiSkills: [{ id: 's1', name: '翻译', prompt: 'Translate', usageCount: 1 }],
        chatSessions: [],
        activeSessionId: '',
        aiInputMentionOpen: false,
        aiInputMentionIndex: 0,
        aiInputMentionQuery: '',
        aiInputCaretPosition: 0,
        currentBook: { id: 'book_1', title: '测试书', lastChapterTitle: '第一章' },
        toc: [],
        activeTocIndex: null,
        settings: { open: false, aiEditingProfileId: '', aiProfileDraft: { reasoningEffort: 'medium' } },
        dictConfig: { boundModelId: 'p1' },
    };
    const listeners = { addEventListener() {}, removeEventListener() {} };
    let buildArgs = null;
    const aiService = {
        buildAiContextMessages: (args) => {
            buildArgs = args;
            return [{ role: 'system', content: 'system' }, { role: 'user', content: 'user' }];
        },
        createChatMessage: (role, content, extra = {}) => ({ ...extra, role, content }),
        async *streamChatCompletion() {},
    };
    const controller = createAiChatController({
        state,
        aiService,
        showToast: () => {},
        nextTick: () => Promise.resolve(),
        deepToRaw: value => value,
        storage: { lsSet: () => true, lsSetRaw: () => true },
        documentRef: listeners,
        openAiPane: () => {},
    });
    return {
        state,
        controller,
        lastBuildArgs: () => buildArgs,
    };
}

test('无技能时 buildAiContextMessages 不注入技能提示，引文仍在 payload', () => {
    const messages = buildAiContextMessages({ quote: '被引用的原文', userPrompt: '解释这句话' });
    const system = messages[0];
    assert.equal(system.role, 'system');
    assert.equal(system.content.includes('当前伴读技能'), false, '普通对话不得注入技能提示');
    const payload = JSON.parse(messages.at(-1).content);
    assert.equal(payload.quote, '被引用的原文');
    assert.equal(payload.question, '解释这句话');

    const withSkill = buildAiContextMessages({
        quote: '被引用的原文',
        skill: { id: 's1', name: '翻译', prompt: 'Translate' },
        userPrompt: '翻译',
    });
    assert.equal(withSkill[0].content.includes('当前伴读技能：翻译'), true, '显式技能必须保留');
    assert.equal(withSkill[0].content.includes('Translate'), true);
});

test('取消技能后 sendAI 提交普通对话，payload 不带技能且引文仍在', async () => {
    const { state, controller, lastBuildArgs } = createHarness();
    const session = controller.createSession('被引用的原文');
    session.input = '普通问题';
    session.selectedSkillId = 's1';
    assert.equal(controller.selectedSkillName.value, '翻译');

    assert.equal(controller.clearSelectedSkill(), true);
    assert.equal(session.selectedSkillId, '');
    assert.equal(controller.selectedSkillName.value, '');

    assert.equal(controller.sendAI(), true);
    const args = lastBuildArgs();
    assert.ok(args, '必须调用 AI 上下文组装');
    assert.equal(args.skill, undefined, '取消技能后不得把技能传给请求');
    assert.equal(args.quote, '被引用的原文');
    assert.equal(args.userPrompt, '普通问题');

    const userMessage = session.messages.at(-2);
    assert.equal(userMessage.role, 'user');
    assert.equal(userMessage.content, '普通问题', '无技能时不得添加技能名前缀');
    assert.equal(userMessage.quote, '被引用的原文');
    assert.equal(userMessage.skillId, '');
    await new Promise(resolve => setTimeout(resolve, 0));
});

test('技能被删光后仍可发送普通对话', () => {
    const { state, controller } = createHarness();
    state.aiSkills = [];
    const session = controller.createSession('引文');
    session.input = '';
    assert.equal(controller.canSend.value, true, '引文存在时无技能也必须允许发送');
    session.quote = '';
    state.aiSkills = [];
    assert.equal(controller.canSend.value, false, '引文与问题都为空时必须禁止发送');
});
