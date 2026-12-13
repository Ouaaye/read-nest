#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""watch_handoff.py 值守开关回归（R011）。

只测调度治理：推进方式解析、false 零派发、DONE 收口与 backlog 自动开轮。
用临时夹具与注入的 runner 跑 dispatch，不启动真实 CLI，不占用 8752，不碰真书库/金库。
"""
import contextlib
import io
import json
import os
import re
import sys
import tempfile
import unittest
from unittest import mock

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

import watch_handoff as wh  # noqa: E402

ROUND_TEXT = """# R011 · 测试轮次

> 档位/升级理由：flash（默认档，无条件）

## 下一棒提示词

【codex 施工方｜当前模型：openkodo/deepseek-v4.1-flash-1017】测试用提示词，不会真的投递。
"""

# 票面角色称谓（G-18 票面闸门比对的就是这几个字）；写卡时前面还可以带角色名，如
# 「【codex 施工方｜当前模型：…】」或「【R011 施工方｜…】」，夹具只换称谓与角色名两段。
KNOWN_TICKET_ROLES = ("施工方", "审计方", "预检方")


def state_text(status="PLAN_APPROVED", owner="codex", advance="true", round_ref="R011"):
    lines = [
        "# HANDOFF STATE — 当前状态",
        "",
        "- **阶段**: `%s`" % status,
    ]
    if advance is not None:
        lines.append("- **推进方式**: `%s`" % advance)
    lines += [
        "- **里程碑**: 测试轮次",
        "- **责任方**: %s" % owner,
        "- **轮次**: `%s`" % round_ref,
        "- **本轮范围**: 见 [%s](rounds/%s.md)" % (round_ref, round_ref),
        "- **下一动作**: 测试动作",
        "- **施工验证**: 测试施工",
        "- **审计验证**: 测试审计",
        "- **阻塞**: 无",
        "- **真机待办**: 无",
        "- **待死鬼拍板**: 无",
        "",
    ]
    return "\n".join(lines)


class Fixture:
    """临时项目根：STATE + 轮次文件 + 锚点 + 去掉 requireGit 的配置副本。"""

    def __init__(self, tmp, status="PLAN_APPROVED", owner="codex", advance="true"):
        self.root = os.path.realpath(tmp)
        os.makedirs(os.path.join(self.root, "handoff", "rounds"), exist_ok=True)
        with open(os.path.join(self.root, "AGENTS.md"), "w", encoding="utf-8") as stream:
            stream.write("# 测试锚点\n")
        self.state_path = os.path.join(self.root, "handoff", "STATE.md")
        self.write_state(status=status, owner=owner, advance=advance)
        self.write_round("R011", ROUND_TEXT)
        self.write_backlog([{"round": "R011", "title": "测试轮次", "status": "active"}])
        self.fake_bin = os.path.join(self.root, "fake-cli.exe")
        with open(self.fake_bin, "w", encoding="utf-8") as stream:
            stream.write("")
        self.config_path = os.path.join(self.root, "handoff.config.json")
        with open(os.path.join(PROJECT_ROOT, "handoff.config.json"), "r", encoding="utf-8") as stream:
            cfg = json.load(stream)
        cfg["requireGit"] = False
        cfg["anchors"] = ["AGENTS.md"]
        for agent in ("codex", "qodercli", "precheck"):
            cfg["agents"][agent]["command"] = ["fake-%s.exe" % agent]
            cfg["agents"][agent]["bin"] = self.fake_bin
        with open(self.config_path, "w", encoding="utf-8") as stream:
            json.dump(cfg, stream, ensure_ascii=False, indent=2)
        self.cfg = wh.load_config(self.config_path, self.root)

    def write_state(self, status="PLAN_APPROVED", owner="codex", advance="true", round_ref="R011"):
        with open(self.state_path, "w", encoding="utf-8") as stream:
            stream.write(state_text(status=status, owner=owner, advance=advance, round_ref=round_ref))
        self.sync_ticket_role(status, round_ref)

    def sync_ticket_role(self, status, round_ref="R011"):
        """把卡上裸段的票面称谓改成该态收件方的（G-18 票面闸门上线后的夹具约定）。

        历史用例测的是锚点、HEAD 漂移、数字闸门这些别的判据，票面角色不是它们的变量，
        所以由夹具统一补齐合规票面；**要测不一致本身，就在 write_state 之后再 write_round
        覆盖卡面**。查不到称谓的角色（如 死鬼）不动卡面，也不该被派棒。
        """
        cfg = getattr(self, "cfg", None)
        if not cfg:
            return
        agent = ((cfg.get("states") or {}).get(status) or {}).get("to")
        if not agent:
            return
        want = wh._agent_role(agent, cfg)
        if want == "角色":
            return
        path = os.path.join(self.root, "handoff", "rounds", round_ref + ".md")
        if not os.path.isfile(path):
            return
        with open(path, "r", encoding="utf-8") as stream:
            text = stream.read()
        head = re.search(r"【([^】]*)】", text)
        if not head:
            return
        left, sep, right = head.group(1).partition("｜")
        ticket_role = next((role for role in KNOWN_TICKET_ROLES if role in left), None)
        if ticket_role is None or ticket_role == want:
            return
        new_left = left.replace(ticket_role, want)
        for name in (cfg.get("agents") or {}):
            if name != agent and re.search(r"(^|\s)%s(\s|$)" % re.escape(name), new_left):
                new_left = re.sub(r"(^|\s)%s(\s|$)" % re.escape(name), r"\g<1>%s\g<2>" % agent, new_left)
        if sep:
            new_left += sep + right
        with open(path, "w", encoding="utf-8") as stream:
            stream.write(text[:head.start(1)] + new_left + text[head.end(1):])

    def write_round(self, round_ref, text):
        path = os.path.join(self.root, "handoff", "rounds", round_ref + ".md")
        with open(path, "w", encoding="utf-8") as stream:
            stream.write(text)

    def write_backlog(self, items):
        path = os.path.join(self.root, "handoff", "backlog.json")
        with open(path, "w", encoding="utf-8") as stream:
            json.dump({"items": items}, stream, ensure_ascii=False)


class Recorder:
    """替代 run_agent：记录被派发的命令，可按棒次改写 STATE。"""

    def __init__(self, fixture=None, rewrite=None):
        self.fixture = fixture
        self.rewrite = rewrite
        self.calls = []

    def __call__(self, command, cwd, timeout, env):
        self.calls.append(list(command))
        if self.rewrite is not None:
            self.rewrite(self.fixture, len(self.calls), list(command))
        return 0, "", False


class AdvanceParseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def parse(self, advance):
        return wh.parse_state(state_text(advance=advance), self.fx.cfg)

    def test_advance_true(self):
        state = self.parse("true")
        self.assertIs(state["advance"], True)
        self.assertEqual(state["problems"], [])

    def test_advance_false(self):
        state = self.parse("false")
        self.assertIs(state["advance"], False)
        self.assertEqual(state["problems"], [])

    def test_advance_case_insensitive(self):
        self.assertIs(self.parse("TRUE")["advance"], True)
        self.assertIs(self.parse("False")["advance"], False)

    def test_advance_missing_is_problem(self):
        state = self.parse(None)
        self.assertIsNone(state["advance"])
        self.assertTrue(any("推进方式" in p for p in state["problems"]), state["problems"])

    def test_advance_illegal_value_is_problem(self):
        for value in ("yes", "1", "是", "true-ish"):
            with self.subTest(value=value):
                state = self.parse(value)
                self.assertIsNone(state["advance"])
                self.assertTrue(any("推进方式" in p for p in state["problems"]), state["problems"])

    def test_advance_line_optional_when_config_omits_it(self):
        project = wh.load_config(os.path.join(PROJECT_ROOT, "handoff.config.json"), PROJECT_ROOT)
        cfg = {key: value for key, value in project.items() if not key.startswith("_")}
        cfg = json.loads(json.dumps(cfg))
        cfg["parser"]["advanceLine"] = None
        cfg["requireGit"] = False
        cfg["anchors"] = ["AGENTS.md"]
        path = os.path.join(self.tmp.name, "no-advance.config.json")
        with open(path, "w", encoding="utf-8") as stream:
            json.dump(cfg, stream, ensure_ascii=False)
        generic = wh.load_config(path, self.fx.root)
        state = wh.parse_state(state_text(advance="true"), generic)
        self.assertIsNone(state["advance"])
        self.assertFalse(any("推进方式" in p for p in state["problems"]), state["problems"])

    def test_project_config_declares_advance_line(self):
        cfg = wh.load_config(os.path.join(PROJECT_ROOT, "handoff.config.json"), PROJECT_ROOT)
        self.assertIsNotNone(cfg["_parser"]["_advance_re"])


class DispatchGuardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def dispatch(self, runner, max_steps=4):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = wh.dispatch(self.fx.state_path, self.fx.root, self.fx.cfg,
                               model="openkodo/deepseek-v4.1-flash-1017", runner=runner, timeout=5, max_steps=max_steps)
        return code, out.getvalue()

    def test_codex_requires_explicit_model(self):
        runner = Recorder(self.fx)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = wh.dispatch(self.fx.state_path, self.fx.root, self.fx.cfg,
                               runner=runner, timeout=5, max_steps=1)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [])
        self.assertIn("显式指定 -m", out.getvalue())

    def test_compose_auto_title_uses_explicit_model_first(self):
        state = wh.read_state(self.fx.state_path, self.fx.cfg)
        prompt = wh.compose_auto(state, self.fx.cfg, model="openkodo/deepseek-v4.1-flash-1017")
        self.assertTrue(prompt.startswith("【codex 施工方｜当前模型：openkodo/deepseek-v4.1-flash-1017】"))

    def test_false_spawns_no_subprocess(self):
        self.fx.write_state(advance="false")
        runner = Recorder(self.fx)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 0)
        self.assertEqual(runner.calls, [])
        self.assertIn("推进方式=false", output)

    def test_missing_advance_refuses_to_dispatch(self):
        self.fx.write_state(advance=None)
        runner = Recorder(self.fx)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [])
        self.assertIn("推进方式", output)

    def test_illegal_advance_refuses_to_dispatch(self):
        self.fx.write_state(advance="yes")
        runner = Recorder(self.fx)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [])
        self.assertIn("推进方式", output)

    def test_done_without_pending_backlog_stops(self):
        self.fx.write_state(status="DONE", owner="死鬼", advance="true")
        runner = Recorder(self.fx)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 0)
        self.assertEqual(runner.calls, [])
        self.assertIn("DONE", output)

    def test_done_with_dirty_worktree_waits_for_commit(self):
        self.fx.write_state(status="DONE", owner="死鬼", advance="true")
        self.fx.write_backlog([{"round": "R012", "title": "下一轮", "status": "pending"}])
        runner = Recorder(self.fx)
        with mock.patch.object(wh, "_worktree_clean", return_value=False):
            code, output = self.dispatch(runner)
        self.assertEqual(code, 0)
        self.assertEqual(runner.calls, [])
        self.assertIn("工作树尚未提交", output)
        state = wh.read_state(self.fx.state_path, self.fx.cfg)
        self.assertEqual(state["roundRef"], "R011")

    def test_done_with_clean_worktree_opens_next_round(self):
        self.fx.write_state(status="DONE", owner="死鬼", advance="true")
        self.fx.write_backlog([{"round": "R012", "title": "下一轮", "status": "pending"}])
        self.fx.write_round("R012", ROUND_TEXT)

        def rewrite(fixture, step, command):
            fixture.write_state(status="DONE", owner="死鬼", advance="true", round_ref="R012")

        runner = Recorder(self.fx, rewrite=rewrite)
        with mock.patch.object(wh, "_worktree_clean", return_value=True):
            code, output = self.dispatch(runner)
        self.assertEqual(code, 0)
        self.assertEqual(len(runner.calls), 1)
        self.assertEqual(runner.calls[0][0], "fake-codex.exe")
        self.assertIn("DONE → PLAN_APPROVED / codex / R012", output)
        state = wh.read_state(self.fx.state_path, self.fx.cfg)
        self.assertEqual((state["status"], state["roundRef"]), ("DONE", "R012"))
        with open(os.path.join(self.fx.root, "handoff", "backlog.json"), encoding="utf-8") as stream:
            items = json.load(stream)["items"]
        self.assertEqual(items[0]["status"], "done")

    def test_done_transition_does_not_consume_dispatch_step(self):
        self.fx.write_state(status="DONE", owner="死鬼", advance="true")
        self.fx.write_backlog([{"round": "R012", "title": "下一轮", "status": "pending"}])
        self.fx.write_round("R012", ROUND_TEXT)

        def rewrite(fixture, step, command):
            fixture.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true", round_ref="R012")

        runner = Recorder(self.fx, rewrite=rewrite)
        with mock.patch.object(wh, "_worktree_clean", return_value=True):
            code, output = self.dispatch(runner, max_steps=1)
        self.assertEqual(code, 1)
        self.assertEqual(len(runner.calls), 1)
        self.assertEqual(runner.calls[0][0], "fake-codex.exe")
        self.assertIn("第 1 棒", output)
        state = wh.read_state(self.fx.state_path, self.fx.cfg)
        self.assertEqual((state["status"], state["roundRef"]), ("AUDIT_PENDING", "R012"))

    def test_done_with_empty_backlog_stops(self):
        self.fx.write_state(status="DONE", owner="死鬼", advance="true")
        self.fx.write_backlog([])
        runner = Recorder(self.fx)
        with mock.patch.object(wh, "_worktree_clean", return_value=True):
            code, output = self.dispatch(runner)
        self.assertEqual(code, 0)
        self.assertEqual(runner.calls, [])
        self.assertIn("backlog 已空", output)

    def test_need_human_decision_stays_human_gate(self):
        self.fx.write_state(status="NEED_HUMAN_DECISION", owner="死鬼", advance="true")
        runner = Recorder(self.fx)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 0)
        self.assertEqual(runner.calls, [])
        self.assertIn("NEED_HUMAN_DECISION", output)

    def test_true_dispatches_once_then_stops_at_done(self):
        def rewrite(fixture, step, command):
            fixture.write_state(status="DONE", owner="死鬼", advance="true")

        runner = Recorder(self.fx, rewrite=rewrite)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 0)
        self.assertEqual(len(runner.calls), 1)
        self.assertEqual(runner.calls[0][0], "fake-codex.exe")
        self.assertIn("状态变化：PLAN_APPROVED → DONE", output)

    def test_advance_flip_to_false_after_a_step_stops_dispatch(self):
        def rewrite(fixture, step, command):
            fixture.write_state(status="AUDIT_PENDING", owner="qodercli", advance="false")

        runner = Recorder(self.fx, rewrite=rewrite)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 0)
        self.assertEqual(len(runner.calls), 1)
        self.assertIn("状态变化：PLAN_APPROVED → AUDIT_PENDING", output)
        self.assertIn("推进方式=false", output)


class OpenRoundAtomicityTests(unittest.TestCase):
    """R017：开轮写盘失败必须回滚，且熔断不派发。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name, status="DONE", owner="死鬼")
        self.fx.write_backlog([
            {"round": "R011", "title": "测试轮次", "status": "active"},
            {"round": "R012", "title": "下一轮", "status": "pending"},
        ])
        self.fx.write_round("R012", ROUND_TEXT)
        self.backlog_path = os.path.join(self.fx.root, "handoff", "backlog.json")
        self.state_before = self.read(self.fx.state_path)
        self.backlog_before = self.read(self.backlog_path)

    def tearDown(self):
        self.tmp.cleanup()

    def read(self, path):
        with open(path, "r", encoding="utf-8") as stream:
            return stream.read()

    def backlog_items(self):
        with open(self.backlog_path, encoding="utf-8") as stream:
            return json.load(stream)["items"]

    def dispatch(self, runner=None):
        runner = runner or Recorder(self.fx)
        out = io.StringIO()
        with mock.patch.object(wh, "_worktree_clean", return_value=True), \
                contextlib.redirect_stdout(out):
            code = wh.dispatch(self.fx.state_path, self.fx.root, self.fx.cfg,
                               model="openkodo/deepseek-v4.1-flash-1017", runner=runner,
                               timeout=5, max_steps=2)
        return code, out.getvalue(), runner

    def assert_stopped_without_dispatch(self, code, output, runner):
        self.assertEqual(code, 1)
        self.assertEqual(runner.calls, [])
        self.assertIn("backlog 开轮失败", output)

    def assert_files_restored(self):
        self.assertEqual(self.read(self.fx.state_path), self.state_before)
        self.assertEqual(self.read(self.backlog_path), self.backlog_before)
        state = wh.read_state(self.fx.state_path, self.fx.cfg)
        self.assertEqual((state["status"], state["roundRef"], state["owner"]),
                         ("DONE", "R011", "死鬼"))
        self.assertEqual(self.backlog_items()[1]["status"], "pending")

    def test_state_write_failure_rolls_back_backlog(self):
        real_write = wh._atomic_write
        state_path = os.path.realpath(self.fx.state_path)

        def failing_write(path, text):
            if os.path.realpath(path) == state_path:
                raise OSError("注入：STATE 写盘失败")
            real_write(path, text)

        with mock.patch.object(wh, "_atomic_write", side_effect=failing_write):
            code, output, runner = self.dispatch()
        self.assert_stopped_without_dispatch(code, output, runner)
        self.assertIn("STATE 写入失败，已回滚 backlog", output)
        self.assertIn("注入：STATE 写盘失败", output)
        self.assert_files_restored()

    def test_state_parse_failure_after_write_restores_both_files(self):
        real_write = wh._atomic_write
        state_path = os.path.realpath(self.fx.state_path)
        writes = {"state": 0}

        def corrupt_write(path, text):
            if os.path.realpath(path) == state_path:
                writes["state"] += 1
                if writes["state"] == 1:
                    real_write(path, text.replace("- **推进方式**: `true`\n", ""))
                    return
                real_write(path, text)
            else:
                real_write(path, text)

        with mock.patch.object(wh, "_atomic_write", side_effect=corrupt_write):
            code, output, runner = self.dispatch()
        self.assert_stopped_without_dispatch(code, output, runner)
        self.assertIn("STATE 写后解析失败，已回滚 STATE 与 backlog", output)
        self.assertIn("推进方式", output)
        self.assert_files_restored()

    def test_rollback_failure_reports_both_causes(self):
        real_write = wh._atomic_write
        state_path = os.path.realpath(self.fx.state_path)
        backlog_path = os.path.realpath(self.backlog_path)
        writes = {"backlog": 0}

        def flaky_write(path, text):
            target = os.path.realpath(path)
            if target == state_path:
                raise OSError("注入：STATE 写盘失败")
            if target == backlog_path:
                writes["backlog"] += 1
                if writes["backlog"] == 2:
                    raise OSError("注入：backlog 回滚失败")
            real_write(path, text)

        with mock.patch.object(wh, "_atomic_write", side_effect=flaky_write):
            code, output, runner = self.dispatch()
        self.assert_stopped_without_dispatch(code, output, runner)
        self.assertIn("STATE 写入失败，且 backlog 回滚失败", output)
        self.assertIn("注入：STATE 写盘失败", output)
        self.assertIn("注入：backlog 回滚失败", output)

    def test_missing_state_label_writes_nothing(self):
        text = state_text(status="DONE", owner="死鬼", advance="true", round_ref="R011")
        text = text.replace("- **施工验证**: 测试施工\n", "")
        with open(self.fx.state_path, "w", encoding="utf-8") as stream:
            stream.write(text)
        self.state_before = text

        code, output, runner = self.dispatch()
        self.assert_stopped_without_dispatch(code, output, runner)
        self.assertIn("施工验证", output)
        self.assertEqual(self.read(self.fx.state_path), self.state_before)
        self.assertEqual(self.read(self.backlog_path), self.backlog_before)


class SandboxLayoutTests(unittest.TestCase):
    def read_project_file(self, relative_path):
        with open(os.path.join(PROJECT_ROOT, relative_path), "r", encoding="utf-8") as stream:
            return stream.read()

    def test_active_sandbox_paths_are_consolidated(self):
        # ReadNest 落地件口径（源项目断言绑 playwright.config.mjs / run-contract-service.mjs，
        # ReadNest 无这些入口）：产物目录统一进 .sandbox/，compactSignal/回报归档落 .sandbox 下，
        # 审计/预检棒白名单必须引用现行基线入口。
        gitignore = self.read_project_file(".gitignore")
        self.assertIn(".sandbox/", gitignore)

        config = json.loads(self.read_project_file("handoff.config.json"))
        archive_dir = config["auto"]["outputArchive"]["dir"]
        self.assertTrue(archive_dir.startswith(".sandbox/"),
                        "棒回报归档必须落在 .sandbox/ 下，避免进提交")
        signal = config.get("compactSignal") or {}
        self.assertTrue(signal.get("flagPath", ".sandbox/compact-hit.flag").startswith(".sandbox/"),
                        "压缩 flag 落点必须在 .sandbox/ 下")
        for agent in ("qodercli", "precheck"):
            command = " ".join(config["agents"][agent]["command"])
            self.assertIn("./scripts/check-baseline.ps1", command,
                          "%s 白名单必须包含现行命令行基线入口" % agent)


class OnceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def run_once(self):
        argv = ["watch_handoff.py", "--root", self.fx.root,
                "--config", self.fx.config_path, "--file", self.fx.state_path, "--once"]
        out = io.StringIO()
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(out):
            code = wh.main()
        return code, out.getvalue()

    def test_once_missing_advance_fails(self):
        self.fx.write_state(advance=None)
        code, output = self.run_once()
        self.assertEqual(code, 1)
        self.assertIn("推进方式", output)

    def test_once_false_notes_auto_is_disabled(self):
        self.fx.write_state(advance="false")
        code, output = self.run_once()
        self.assertEqual(code, 0)
        self.assertIn("--auto 不会派发", output)


class D25RegressionTests(unittest.TestCase):
    """外部复核 D25 修复回归：非法态不重派、HEAD 漂移熔断、子标题不截断、active 自检、pending 无跳过。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def dispatch(self, runner, max_steps=4):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = wh.dispatch(self.fx.state_path, self.fx.root, self.fx.cfg,
                               model="openkodo/deepseek-v4.1-flash-1017", runner=runner, timeout=5, max_steps=max_steps)
        return code, out.getvalue()

    def test_in_progress_is_illegal_and_not_redispatched(self):
        self.fx.write_state(status="IN_PROGRESS", owner="codex", advance="true")
        runner = Recorder(self.fx)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [])
        self.assertIn("IN_PROGRESS", output)

    def test_head_drift_fuses_even_with_clean_worktree(self):
        def rewrite(fixture, step, command):
            fixture.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true")

        runner = Recorder(self.fx, rewrite=rewrite)
        with mock.patch.object(wh, "_git_head", side_effect=["aaaa1111", "bbbb2222"]):
            code, output = self.dispatch(runner)
        self.assertEqual(code, 1)
        self.assertEqual(len(runner.calls), 1)
        self.assertIn("HEAD", output)
        self.assertIn("漂移", output)

    def test_prompt_subheading_not_truncated(self):
        text = (
            "# R011 · 测试轮次\n\n"
            "## 下一棒提示词\n\n"
            "【codex 施工方｜当前模型：x】开头正文。\n\n"
            "### 任务清单\n\n"
            "子标题下的正文必须保留。\n\n"
            "尾部正文。\n\n"
            "## 下一节归档\n\n"
            "这段不该进提示词。\n"
        )
        self.fx.write_round("R011", text)
        state = wh.read_state(self.fx.state_path, self.fx.cfg)
        prompt, problem = wh.extract_prompt(state, self.fx.cfg)
        self.assertEqual(problem, "")
        self.assertIn("### 任务清单", prompt)
        self.assertIn("尾部正文", prompt)
        self.assertNotIn("下一节归档", prompt)

    def test_active_backlog_mismatch_refuses_open(self):
        self.fx.write_state(status="DONE", owner="死鬼", advance="true", round_ref="R011")
        self.fx.write_backlog([
            {"round": "R012", "title": "半截轮", "status": "active"},
            {"round": "R013", "title": "下一轮", "status": "pending"},
        ])
        self.fx.write_round("R013", ROUND_TEXT)
        runner = Recorder(self.fx)
        with mock.patch.object(wh, "_worktree_clean", return_value=True):
            code, output = self.dispatch(runner)
        self.assertEqual(code, 1)
        self.assertEqual(runner.calls, [])
        self.assertIn("active", output)

    def test_pending_starting_with_wu_not_appended(self):
        state = {"roundRef": "R011", "pending": "无（口径全集见 handoff/调度机制-口径全集.md）"}
        text, problem = wh.build_prompt(state, self.fx.cfg)
        self.assertEqual(problem, "")
        self.assertNotIn("【待拍板】", text)
        state["pending"] = "撞上要拍板的坑了"
        text, _ = wh.build_prompt(state, self.fx.cfg)
        self.assertIn("【待拍板】", text)


class OutputArchiveAndGateTests(unittest.TestCase):
    """G-12（2026-12-04）：棒回报按轮次+角色落盘、审计提示词带引擎证据锚点、
    提示词数字闸门拦下无出处计数。全部走注入 runner，不起真 CLI、不占 8752。

    事故背景：14 窗在未读施工棒回报的情况下把「施工自报 214/74/67 属虚报」写进审计
    提示词，真数是 210/68/186。这三项就是让同类事故变成物理不可能。
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def dispatch(self, runner, max_steps=4, model="openkodo/deepseek-v4.1-flash-1017"):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = wh.dispatch(self.fx.state_path, self.fx.root, self.fx.cfg,
                               model=model, runner=runner, timeout=5, max_steps=max_steps)
        return code, out.getvalue()

    def echo_runner(self, text, rewrite=None, code=0, timed_out=False):
        calls = []

        def runner(command, cwd, timeout, env):
            calls.append(" ".join(command))
            if rewrite is not None:
                rewrite(self.fx, len(calls), list(command))
            return code, text, timed_out
        return calls, runner

    def archive_path(self, agent, round_ref="R011"):
        return os.path.join(self.fx.root, ".sandbox", "dispatch",
                            "%s-%s.output" % (round_ref, agent))

    def read(self, path):
        with open(path, "r", encoding="utf-8") as stream:
            return stream.read()

    def test_report_archived_at_predictable_path(self):
        def rewrite(fixture, step, command):
            fixture.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true")

        calls, runner = self.echo_runner("白盒 68 通过 / 0 失败\n契约 210 通过 / 0 失败\n",
                                        rewrite=rewrite)
        code, output = self.dispatch(runner, max_steps=1)
        self.assertEqual(len(calls), 1)
        self.assertNotIn("未发生有效交棒", output)
        path = self.archive_path("codex")
        self.assertTrue(os.path.isfile(path), "回报未落到 .sandbox/dispatch/<轮次>-<角色>.output")
        body = self.read(path)
        self.assertTrue(body.startswith("# dispatch: round=R011 agent=codex exit=0 timed_out=False"),
                        body[:120])
        self.assertIn("契约 210 通过", body)
        self.assertIn("[证据落盘]", output)

    def test_timed_out_report_is_still_archived(self):
        calls, runner = self.echo_runner("跑到一半被杀\n", code=124, timed_out=True)
        code, output = self.dispatch(runner, max_steps=1)
        self.assertEqual(code, 1)
        self.assertIn("timed_out=True", self.read(self.archive_path("codex")))
        self.assertIn("跑到一半被杀", self.read(self.archive_path("codex")))

    def test_rearchive_rotates_old_report_and_respects_keep_limit(self):
        cfg = self.fx.cfg
        cfg["auto"]["outputArchive"] = {"dir": ".sandbox/dispatch", "keep": 3, "requireCite": True}
        directory = os.path.join(self.fx.root, ".sandbox", "dispatch")
        os.makedirs(directory, exist_ok=True)
        for index in range(6):
            path, problem = wh._archive_agent_output(self.fx.root, "R011", "codex", 0,
                                                     "第 %d 次派发的回报" % index, False, cfg)
            self.assertEqual(problem, "")
            self.assertEqual(path, self.archive_path("codex"))
        names = sorted(os.listdir(directory))
        archives = [name for name in names if name != "R011-codex.output"]
        self.assertEqual(len(archives), 3, names)
        self.assertIn("第 5 次派发的回报", self.read(self.archive_path("codex")))

    def test_audit_prompt_carries_engine_evidence_anchor(self):
        def rewrite(fixture, step, command):
            if step == 1:
                fixture.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true")

        calls, runner = self.echo_runner("契约 210 通过 / 0 失败\n", rewrite=rewrite)
        self.dispatch(runner, max_steps=2)
        self.assertEqual(len(calls), 2)
        audit_prompt = calls[1]
        self.assertIn("【引擎证据锚点】", audit_prompt)
        self.assertIn("R011-codex.output", audit_prompt)
        self.assertIn("字节", audit_prompt)
        self.assertIn("你的本棒回报将由引擎落盘到：", audit_prompt)
        self.assertIn("R011-qodercli.output", audit_prompt)

    def test_audit_anchor_states_missing_prev_report(self):
        self.fx.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true")
        calls, runner = self.echo_runner("审计完成\n")
        self.dispatch(runner, max_steps=1, model="magpie/group/group-audit")
        self.assertEqual(len(calls), 1)
        self.assertIn("回报文件缺失", calls[0])

    def test_gate_blocks_unsourced_numbers_and_spawns_nothing(self):
        poisoned = ROUND_TEXT.replace("测试用提示词，不会真的投递。",
                                      "施工自报 契约 991、白盒 992，与落盘不符，属数字虚报。")
        self.fx.write_round("R011", poisoned)
        calls, runner = self.echo_runner("不该被启动\n")
        code, output = self.dispatch(runner, max_steps=1)
        self.assertEqual(code, 2, output)
        self.assertEqual(calls, [], "无出处数字仍派了棒")
        self.assertIn("991", output)
        self.assertIn("零命中（无出处）", output)

    def test_gate_does_not_match_the_prompt_against_itself(self):
        # 与上一条同源：数字只出现在提示词里。若语料没剥掉提示词段，991 会自己命中自己。
        poisoned = ROUND_TEXT.replace("测试用提示词，不会真的投递。", "施工报 契约 991 通过。")
        self.fx.write_round("R011", poisoned)
        prompt_body = poisoned.split("## 下一棒提示词")[1].strip()
        problems = wh.prompt_number_gate(prompt_body, self.fx.root, "R011", self.fx.cfg)
        self.assertTrue(problems, "提示词自引用未被剥离，闸门形同虚设")

    def test_gate_passes_when_number_is_sourced_from_archived_report(self):
        wh._archive_agent_output(self.fx.root, "R011", "codex", 0,
                                 "实测：契约 991 通过 / 0 失败、白盒 992 通过 / 0 失败\n", False,
                                 self.fx.cfg)
        sourced = ROUND_TEXT.replace("测试用提示词，不会真的投递。",
                                     "施工报 契约 991、白盒 992，核对是否与落盘一致。")
        self.fx.write_round("R011", sourced)
        calls, runner = self.echo_runner("审计完成\n")
        code, output = self.dispatch(runner, max_steps=1, model="openkodo/deepseek-v4.1-flash-1017")
        self.assertEqual(len(calls), 1, output)
        self.assertIn("R011-codex.output", calls[0])

    def test_gate_ignores_ports_line_numbers_and_repeat_counts(self):
        noise = ("读序：AGENTS.md → tests/contract/contract-conformance.mjs 第 1418 行 → "
                 "tests/e2e/r053-verify-progress.spec.mjs:96-99；端口 8752 即 origin 不许换；"
                 "跑 npm run test:e2e -- --repeat-each=3；R057 已收口。")
        self.fx.write_round("R011", ROUND_TEXT.replace("测试用提示词，不会真的投递。", noise))
        calls, runner = self.echo_runner("施工完成\n")
        code, output = self.dispatch(runner, max_steps=1)
        self.assertEqual(len(calls), 1, "位置编号被误判成测试计数：%s" % output)
        self.assertNotIn("零命中", output)

    def test_archive_dir_outside_sandbox_rejected_at_config_load(self):
        bad_path = os.path.join(self.fx.root, "bad.config.json")
        cfg = json.loads(self.read(self.fx.config_path))
        cfg.setdefault("auto", {})["outputArchive"] = {"dir": "handoff/outputs"}
        with open(bad_path, "w", encoding="utf-8") as stream:
            json.dump(cfg, stream, ensure_ascii=False)
        with self.assertRaises(wh.ConfigError):
            wh.load_config(bad_path, self.fx.root)

    def test_gate_disabled_when_require_cite_false(self):
        self.fx.cfg["auto"]["outputArchive"] = {"dir": ".sandbox/dispatch", "keep": 5,
                                                "requireCite": False}
        poisoned = ROUND_TEXT.replace("测试用提示词，不会真的投递。", "施工自报 契约 991 属虚报。")
        self.fx.write_round("R011", poisoned)
        calls, runner = self.echo_runner("不该被拦\n")
        body = poisoned.split("## 下一棒提示词")[1].strip()
        self.assertEqual(wh.prompt_number_gate(body, self.fx.root, "R011", self.fx.cfg), [],
                         "requireCite=false 仍拦人，开关不生效")
        self.dispatch(runner, max_steps=1)
        self.assertEqual(len(calls), 1, "requireCite=false 时仍拒绝派发")

    def test_gate_honours_custom_number_context(self):
        cfg = self.fx.cfg
        cfg["auto"]["outputArchive"] = {"dir": ".sandbox/dispatch", "keep": 5,
                                        "requireCite": True, "numberContext": ["冒烟"]}
        text = "冒烟用例 987 条，另有 契约 210。"
        # 987 由自定义词「冒烟」+尾单位命中；210 既不在词表也没有尾单位，不该被算作测试计数。
        self.assertEqual(wh._prompt_test_numbers(text, cfg), {"987"},
                         "词表未按配置生效（自定义词没命中，或内置词仍命中）")
        with self.assertRaises(wh.ConfigError):
            bad = json.loads(self.read(self.fx.config_path))
            bad.setdefault("auto", {})["outputArchive"] = {"numberContext": "契约"}
            path = os.path.join(self.fx.root, "bad2.config.json")
            with open(path, "w", encoding="utf-8") as stream:
                json.dump(bad, stream, ensure_ascii=False)
            wh.load_config(path, self.fx.root)

    def test_project_config_declares_output_archive(self):
        cfg = json.loads(self.read(os.path.join(PROJECT_ROOT, "handoff.config.json")))
        archive = cfg["auto"]["outputArchive"]
        self.assertEqual(archive["dir"], ".sandbox/dispatch")
        self.assertIsInstance(archive["keep"], int)
        self.assertTrue(archive["requireCite"])
        self.assertIn("契约", archive["numberContext"],
                      "词表必须在配置里显式声明，别把项目特化命名焊进通用引擎")


DEFAULT_TIER_LINE = "> 档位/升级理由：flash（默认档，无条件）"
FLASH = "openkodo/deepseek-v4.1-flash-1017"
GEMINI = "test/gemini-4-neon"
SOL = "codex-gpt/gpt-6.2-sol"


class ModelTierGateTests(unittest.TestCase):
    """G-13（2026-12-05）：施工路由白名单 + 轮次卡档位闸门。

    口径：默认一律 flash；12-09 User 定盘后 gemini 档整档删除（test/gemini-4-neon 退役），
    升档与攻坚一律 sol（codex-gpt/gpt-6.2-sol），只限四条条件且理由写进轮次卡。
    引擎三件事——键不在白名单不派、卡上没「档位」行不派、卡档与 -m 不一致不派。
    全部走注入 runner，不起真 CLI。
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def card(self, tier_line=None):
        """改轮次卡的档位行；tier_line=None 表示整行缺失（旧卡的样子）。"""
        if tier_line is None:
            return ROUND_TEXT.replace(DEFAULT_TIER_LINE + "\n", "")
        return ROUND_TEXT.replace(DEFAULT_TIER_LINE, "> 档位/升级理由：%s" % tier_line)

    def set_card(self, tier_line):
        self.fx.write_round("R011", self.card(tier_line))

    def dispatch(self, runner, model=FLASH, max_steps=1):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = wh.dispatch(self.fx.state_path, self.fx.root, self.fx.cfg,
                               model=model, runner=runner, timeout=5, max_steps=max_steps)
        return code, out.getvalue()

    def recorder(self, rewrite=None):
        def bump(fixture, step, command):
            if rewrite:
                rewrite(fixture, step, command)

        return Recorder(self.fx, rewrite=bump)

    def read(self, path):
        with open(path, "r", encoding="utf-8") as stream:
            return stream.read()

    # ── 放行路径 ──

    def test_default_tier_dispatches(self):
        runner = self.recorder()
        code, output = self.dispatch(runner)
        self.assertEqual(len(runner.calls), 1, output)
        self.assertIn(FLASH, " ".join(runner.calls[0]), "-m 没带进派发命令")

    def test_escalated_tier_with_reason_dispatches(self):
        self.set_card("sol（②改引擎/跨模块：watch_handoff 状态机重写）")
        runner = self.recorder()
        code, output = self.dispatch(runner, model=SOL)
        self.assertEqual(len(runner.calls), 1, output)

    def test_hard_tier_dispatches_with_reason(self):
        self.set_card("sol（攻坚轮：跨模块协议改造，flash 两棒未收敛）")
        runner = self.recorder()
        code, output = self.dispatch(runner, model=SOL)
        self.assertEqual(len(runner.calls), 1, output)

    def test_last_tier_line_wins_after_midround_upgrade(self):
        # 轮次卡轮内 append：打回后升档再写一行，引擎以最后一条为准。
        self.fx.write_round("R011", ROUND_TEXT + "\n%s\n" % "> 档位/升级理由：sol（①同轮打回 2 次后的下一棒）")
        runner = self.recorder()
        code, output = self.dispatch(runner, model=SOL)
        self.assertEqual(len(runner.calls), 1, output)
        self.assertNotIn("越档", output)

    def test_audit_baton_is_not_gated(self):
        self.fx.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true")
        runner = self.recorder()
        code, output = self.dispatch(runner, model="magpie/group/group-audit")
        self.assertEqual(len(runner.calls), 1, "档位闸门误伤审计棒：%s" % output)

    def test_policy_absent_keeps_legacy_behaviour(self):
        del self.fx.cfg["auto"]["modelPolicy"]
        runner = self.recorder()
        code, output = self.dispatch(runner, model="teamorouter-2/gemini-4-neon")
        self.assertEqual(len(runner.calls), 1, "没配 modelPolicy 就应完全放行：%s" % output)

    # ── 拒派路径 ──

    def test_missing_tier_line_refuses_dispatch(self):
        self.fx.write_round("R011", self.card(None))
        runner = self.recorder()
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [], "轮次卡缺档位行仍派了棒")
        self.assertIn("缺「档位」", output)

    def test_unknown_key_outside_whitelist_refuses_dispatch(self):
        # 未登记的键一律拒派：整组顺序会漂到未登记渠道键，绕过档位。
        self.set_card("sol（②改引擎）")
        runner = self.recorder()
        code, output = self.dispatch(runner, model="teamorouter-2/gemini-4-neon")
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [], "白名单外键仍派了棒")
        self.assertIn("不在 auto.modelPolicy 白名单", output)

    # ── 施工组键默认档（12-08 ReadNest 定盘：group/auto-developer 进 tiers[0] 首位，
    #    母版 availabilityFallback 节已删；组内 drain 轮转由网关负责，换模原因行不再需要）──

    def append_line(self, line):
        path = os.path.join(self.fx.root, "handoff", "rounds", "R011.md")
        with open(path, "a", encoding="utf-8") as stream:
            stream.write("\n" + line + "\n")

    def test_group_default_key_dispatches_at_default_tier(self):
        runner = self.recorder()
        code, output = self.dispatch(runner, model="group/auto-developer")
        self.assertEqual(len(runner.calls), 1, output)
        self.assertNotIn("拒派", output)

    def test_unknown_group_key_refuses_dispatch(self):
        runner = self.recorder()
        code, output = self.dispatch(runner, model="group/auto-tester")
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [], "未登记组键仍派了棒")
        self.assertIn("不在 auto.modelPolicy 白名单", output)

    def test_stale_swap_model_reason_line_is_inert(self):
        self.append_line("> 换模原因：无")
        runner = self.recorder()
        code, output = self.dispatch(runner, model="group/auto-developer")
        self.assertEqual(len(runner.calls), 1, output)

    def test_group_key_cannot_carry_escalation(self):
        self.set_card("sol（②改引擎/跨模块）")
        runner = self.recorder()
        code, output = self.dispatch(runner, model="group/auto-developer")
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [], "组键借卡面升档绕过了四条条件")
        self.assertIn("档位不符", output)

    def test_over_tier_refuses_dispatch(self):
        runner = self.recorder()
        code, output = self.dispatch(runner, model=SOL)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [], "卡写 flash 却派 sol 仍放行")
        self.assertIn("越档", output)

    def test_under_tier_refuses_dispatch(self):
        self.set_card("sol（③跨文件 ≥5 个：本轮改 7 个文件）")
        runner = self.recorder()
        code, output = self.dispatch(runner, model=FLASH)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [], "派发档位低于卡片声明，路由与工单不符")
        self.assertIn("档位不符", output)

    def test_escalation_without_reason_refuses_dispatch(self):
        for reason in ("sol（无）", "sol", "sol（默认）", "sol（待补）"):
            with self.subTest(reason=reason):
                self.set_card(reason)
                runner = self.recorder()
                code, output = self.dispatch(runner, model=SOL)
                self.assertEqual(code, 2)
                self.assertEqual(runner.calls, [], "非默认档没写理由仍派了棒：%s" % reason)
                self.assertIn("升级理由", output)

    def test_unknown_tier_name_on_card_refuses_dispatch(self):
        # 简称歧义：网关里有两条近似 DeepSeek V4.1 Flash，卡上必须写完整键或档位名。
        self.set_card("deepseek-flash（默认）")
        runner = self.recorder()
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [])
        self.assertIn("既不是档位名也不是白名单键", output)

    def test_card_declaring_model_key_is_accepted(self):
        self.set_card("%s（④大文件单点改造）" % SOL)
        runner = self.recorder()
        code, output = self.dispatch(runner, model=SOL)
        self.assertEqual(len(runner.calls), 1, output)

    def test_unreadable_round_card_blocks_gate(self):
        # 卡读不到时闸门自己也要给结论（dispatch 里更早的 extract_prompt 已经先拦，
        # 这里单测闸门函数的行为，避免两条拒派路径互相掩盖）。
        os.remove(os.path.join(self.fx.root, "handoff", "rounds", "R011.md"))
        problems = wh.model_policy_problems(self.fx.cfg, "codex", "R011", FLASH)
        self.assertTrue(any("读不到轮次卡" in p for p in problems), problems)

    def test_model_none_checks_card_only(self):
        self.fx.write_round("R011", self.card(None))
        problems = wh.model_policy_problems(self.fx.cfg, "codex", "R011", None)
        self.assertTrue(any("缺「档位」" in p for p in problems), problems)
        self.fx.write_round("R011", ROUND_TEXT)
        self.assertEqual(wh.model_policy_problems(self.fx.cfg, "codex", "R011", None), [])

    def test_empty_model_refuses_dispatch(self):
        problems = wh.model_policy_problems(self.fx.cfg, "codex", "R011", "")
        self.assertTrue(any("必须显式给出" in p for p in problems), problems)

    # ── --once 自检与配置期校验 ──

    def test_once_reports_tier_gate_and_exits_two(self):
        self.fx.write_round("R011", self.card(None))
        argv = ["watch_handoff.py", "--root", self.fx.root,
                "--config", self.fx.config_path, "--file", self.fx.state_path, "--once"]
        out = io.StringIO()
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(out):
            code = wh.main()
        self.assertEqual(code, 2)
        self.assertIn("档位闸门", out.getvalue())

    def test_once_with_matching_model_passes_gate(self):
        argv = ["watch_handoff.py", "--root", self.fx.root, "--config", self.fx.config_path,
                "--file", self.fx.state_path, "--once", "--model", FLASH]
        out = io.StringIO()
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(out):
            code = wh.main()
        self.assertEqual(code, 0, out.getvalue())
        self.assertNotIn("档位闸门", out.getvalue())

    def reload(self, mutate):
        cfg = json.loads(self.read(self.fx.config_path))
        mutate(cfg)
        path = os.path.join(self.fx.root, "bad-tier.config.json")
        with open(path, "w", encoding="utf-8") as stream:
            json.dump(cfg, stream, ensure_ascii=False)
        return wh.load_config(path, self.fx.root)

    def test_config_rejects_broken_policy(self):
        cases = (
            ("tiers 为空", lambda c: c["auto"].__setitem__("modelPolicy", {"tiers": []})),
            ("档位名重复", lambda c: c["auto"]["modelPolicy"].__setitem__(
                "tiers", [{"name": "flash", "models": [FLASH]}, {"name": "flash", "models": [GEMINI]}])),
            ("同键跨两档", lambda c: c["auto"]["modelPolicy"].__setitem__(
                "tiers", [{"name": "flash", "models": [FLASH]}, {"name": "gemini", "models": [FLASH]}])),
            ("models 空", lambda c: c["auto"]["modelPolicy"].__setitem__(
                "tiers", [{"name": "flash", "models": []}])),
            ("多档 default", lambda c: c["auto"]["modelPolicy"].__setitem__(
                "tiers", [{"name": "flash", "models": [FLASH], "default": True},
                          {"name": "gemini", "models": [GEMINI], "default": True}])),
            ("applyTo 非列表", lambda c: c["auto"]["modelPolicy"].__setitem__("applyTo", "codex")),
            ("tierLine 空白", lambda c: c["auto"]["modelPolicy"].__setitem__("tierLine", " ")),
            ("整节写成 null 以外类型", lambda c: c["auto"].__setitem__("modelPolicy", "flash")),
            ("兜底键不是字符串", lambda c: c["auto"]["modelPolicy"].__setitem__(
                "availabilityFallback", {"key": ["group/auto-developer"]})),
            ("兜底 reasonLine 空白", lambda c: c["auto"]["modelPolicy"].__setitem__(
                "availabilityFallback", {"key": "group/auto-developer", "reasonLine": " "})),
            ("兜底节写成字符串", lambda c: c["auto"]["modelPolicy"].__setitem__(
                "availabilityFallback", "group/auto-developer")),
        )
        for label, mutate in cases:
            with self.subTest(case=label):
                with self.assertRaises(wh.ConfigError):
                    self.reload(mutate)

    def test_group_key_in_tiers_without_fallback_is_valid(self):
        # ReadNest 12-08 定盘：组键进默认档 tiers、无 availabilityFallback 节，必须合法加载。
        cfg = self.reload(lambda c: c["auto"]["modelPolicy"].__setitem__(
            "tiers", [{"name": "flash", "models": ["group/auto-developer", FLASH], "default": True}]))
        self.assertEqual(wh.model_policy_problems(cfg, "codex", "R011", "group/auto-developer"), [],
                         "组键为默认档正式键时不得被要求换模原因")

    def test_null_policy_section_means_gate_off(self):
        cfg = self.reload(lambda c: c["auto"].__setitem__("modelPolicy", None))
        self.assertEqual(wh.model_policy_problems(cfg, "codex", "R011", "随便什么键"), [])

    def test_master_config_declares_tiers_with_full_default_key(self):
        cfg = json.loads(self.read(os.path.join(PROJECT_ROOT, "handoff.config.json")))
        policy = cfg["auto"]["modelPolicy"]
        tiers = policy["tiers"]
        self.assertEqual(tiers[0]["name"], "flash")
        self.assertTrue(tiers[0].get("default"))
        self.assertEqual(tiers[0]["models"], ["group/auto-developer", FLASH, "MiniMax-M4", "codex-gpt/gpt-6.3-astra"],
                         "ReadNest 定盘：默认档组键在前；12-09 临时增 free 时段施工键 MiniMax-M4；"
                         "12-12 User 授权增试水键 codex-gpt/gpt-6.3-astra（30 美金上限，异常即回滚组键）")
        self.assertEqual([tier["name"] for tier in tiers], ["flash", "sol", "claude"],
                         "12-09 User 定盘：Gemini 退役后 gemini 档整档删除；12-13 User 定盘 A 方案："
                         "新增 claude 档＝Claude Code CLI 载波专用（仅打回升档/攻坚），默认施工棒不进本档")
        keys = [key for tier in tiers for key in tier["models"]]
        self.assertNotIn(GEMINI, keys, "test/gemini-4-neon 已退役，不得再登记进档位白名单")
        self.assertIn(SOL, keys)
        self.assertIn("group/auto-developer", keys,
                         "施工组键必须登记为默认档正式键（User 12-08 定盘，覆盖母版兜底口径）")
        self.assertNotIn("availabilityFallback", policy,
                         "组键进档后兜底节必须整节删除，否则组键派发会被要求换模原因")
        self.assertEqual(policy["applyTo"], ["codex"], "档位闸门只管施工棒")


SEALED_TEXT = ROUND_TEXT.replace("## 下一棒提示词", "## 上一棒提示词（已归档 R011）")


class DoneOpenRoundTests(unittest.TestCase):
    """12-05 修：本轮卡已封存时，DONE 自动开轮不再被提示词预检堵死。

    病根：read_state 把 build_prompt 的预检 problem 混进 problems，dispatch 在进
    while 之前就 `if problems: return 2`——调度按轮末纪律封存 R###.md（裸「## 下一棒提示词」
    被调度改名归档，12-06 G-17 明文：提示词段与其归档只由调度撰写）之后，--auto 永远到不了自动开轮分支。放行只针对「已封存轮次读不到提示词」
    这一件事：解析层有 problem、没配 backlog、非 DONE 场景，以及新轮自己的闸门照旧拒派。
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def seal(self, round_ref="R011"):
        self.fx.write_round(round_ref, SEALED_TEXT)

    def dispatch(self, runner, max_steps=4, model="openkodo/deepseek-v4.1-flash-1017"):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = wh.dispatch(self.fx.state_path, self.fx.root, self.fx.cfg,
                               model=model, runner=runner, timeout=5, max_steps=max_steps)
        return code, out.getvalue()

    def read(self, path):
        with open(path, "r", encoding="utf-8") as stream:
            return stream.read()

    def test_read_state_separates_prompt_problem_from_parse_problems(self):
        self.seal()
        state = wh.read_state(self.fx.state_path, self.fx.cfg)
        self.assertEqual(state["parseProblems"], [], "解析层不该被算成问题")
        self.assertIn("下一棒提示词", state["promptProblem"])
        self.assertEqual(state["problems"], [state["promptProblem"]])

    def test_parse_problem_is_not_prompt_problem(self):
        self.fx.write_state(advance=None)
        state = wh.read_state(self.fx.state_path, self.fx.cfg)
        self.assertTrue(state["parseProblems"], "缺推进方式应记在解析层")
        self.assertEqual(state["promptProblem"], "", "解析失败时不该有提示词预检问题")

    def test_done_with_sealed_round_opens_next_round(self):
        self.fx.write_state(status="DONE", owner="死鬼", advance="true")
        self.seal()
        self.fx.write_backlog([{"round": "R011", "title": "上一轮", "status": "done"},
                               {"round": "R012", "title": "下一轮", "status": "pending"}])
        self.fx.write_round("R012", ROUND_TEXT)

        def rewrite(fixture, step, command):
            fixture.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true",
                                round_ref="R012")

        runner = Recorder(self.fx, rewrite=rewrite)
        with mock.patch.object(wh, "_worktree_clean", return_value=True):
            code, output = self.dispatch(runner, max_steps=1)
        self.assertIn("跳过对已封存轮次的提示词预检", output)
        self.assertIn("DONE → PLAN_APPROVED / codex / R012", output)
        self.assertEqual(len(runner.calls), 1, "开轮后没派新轮的棒：%s" % output)
        self.assertEqual(runner.calls[0][0], "fake-codex.exe")
        self.assertIn("R012", " ".join(runner.calls[0]))
        self.assertEqual(code, 1, output)          # max-steps 用尽，不是预检拒派
        self.assertNotIn("自动调度拒绝", output)
        state = wh.read_state(self.fx.state_path, self.fx.cfg)
        self.assertEqual((state["status"], state["roundRef"]), ("AUDIT_PENDING", "R012"))

    def test_done_with_sealed_round_without_backlog_still_refuses(self):
        self.fx.write_state(status="DONE", owner="死鬼", advance="true")
        self.seal()
        del self.fx.cfg["backlog"]
        runner = Recorder(self.fx)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [], "没配 backlog 也放宽了预检")
        self.assertIn("自动调度拒绝", output)
        self.assertIn("下一棒提示词", output)

    def test_done_with_sealed_round_and_empty_backlog_stops(self):
        self.fx.write_state(status="DONE", owner="死鬼", advance="true")
        self.seal()
        self.fx.write_backlog([{"round": "R011", "title": "上一轮", "status": "done"}])
        runner = Recorder(self.fx)
        with mock.patch.object(wh, "_worktree_clean", return_value=True):
            code, output = self.dispatch(runner)
        self.assertEqual(code, 0, output)
        self.assertEqual(runner.calls, [])
        self.assertIn("backlog 已空", output, "开轮分支该被走到（而不是预检就拒派）")

    def test_non_done_missing_prompt_still_refuses(self):
        self.fx.write_state(status="PLAN_APPROVED", owner="codex", advance="true")
        self.seal()
        self.fx.write_backlog([{"round": "R012", "title": "下一轮", "status": "pending"}])
        runner = Recorder(self.fx)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [], "非 DONE 场景也放宽了预检")
        self.assertIn("自动调度拒绝", output)

    def test_parse_problem_at_done_is_not_deferred(self):
        # 审计覆盖写漏标签（八标签不齐）仍属解析失败，不适用自动开轮放行。
        self.fx.write_state(status="DONE", owner="死鬼", advance=None)
        self.seal()
        self.fx.write_backlog([{"round": "R012", "title": "下一轮", "status": "pending"}])
        runner = Recorder(self.fx)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2)
        self.assertEqual(runner.calls, [])
        self.assertIn("推进方式", output)

    def test_sealed_round_defer_does_not_relax_tier_gate(self):
        self.fx.write_state(status="DONE", owner="死鬼", advance="true")
        self.seal()
        self.fx.write_backlog([{"round": "R012", "title": "下一轮", "status": "pending"}])
        self.fx.write_round("R012", ROUND_TEXT.replace(DEFAULT_TIER_LINE + chr(10), ""))
        runner = Recorder(self.fx)
        with mock.patch.object(wh, "_worktree_clean", return_value=True):
            code, output = self.dispatch(runner)
        self.assertEqual(code, 2, output)
        self.assertEqual(runner.calls, [], "新轮卡自身不合格仍派了棒")
        self.assertIn("DONE → PLAN_APPROVED / codex / R012", output)
        self.assertIn("缺「档位」", output)
        self.assertIn("自动调度拒绝", output)

    def test_handoff_to_sealed_done_continues_chain(self):
        # 接力现场：施工交审计、审计写完 DONE 并封存本轮——交棒后的同一判据也要放行，
        # 否则链路在交棒那一刻断掉，下一轮得人工建。
        self.fx.write_state(status="PLAN_APPROVED", owner="codex", advance="true")
        self.fx.write_backlog([{"round": "R011", "title": "本轮", "status": "active"},
                               {"round": "R012", "title": "下一轮", "status": "pending"}])
        self.fx.write_round("R012", ROUND_TEXT)

        def rewrite(fixture, step, command):
            if step == 1:                       # 施工交审计
                fixture.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true")
            elif step == 2:                      # 审计写完 DONE 并按规矩封存本轮卡
                fixture.write_state(status="DONE", owner="死鬼", advance="true")
                fixture.write_round("R011", SEALED_TEXT)
            else:                                # 开轮后的新棒交回审计，链路干净收尾
                fixture.write_state(status="NEED_HUMAN_DECISION", owner="死鬼", advance="true",
                                    round_ref="R012")

        runner = Recorder(self.fx, rewrite=rewrite)
        with mock.patch.object(wh, "_worktree_clean", return_value=True):
            code, output = self.dispatch(runner)
        self.assertEqual(code, 0, output)
        self.assertIn("交棒后阶段=DONE", output)
        self.assertIn("DONE → PLAN_APPROVED / codex / R012", output)
        self.assertEqual(len(runner.calls), 3, "接力链应在开轮后继续，实际 %d 棒" % len(runner.calls))


PRECHECK_MODEL = "magpie/group/group-audit"


class PrecheckRoundTests(unittest.TestCase):
    """G-15（2026-12-05）：预检棒 precheck 的派发、打回态来源白名单与锚点前序表。

    口径：施工交棒改投 PRECHECK_PENDING/precheck（审计组键，只读把三套各跑单遍）；绿写
    AUDIT_PENDING/qodercli，红写 CHANGES_REQUESTED/codex 并计入同一份打回额度。引擎只加两件
    ——打回来源白名单读 `auto.reworkAgents`（不把「只能由审计产生」写死成角色名），证据锚点的
    「上一棒」读 `auto.evidencePredecessors`；数字闸门、档位闸门、HEAD 漂移守卫对新态照常生效。
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def read(self, path):
        with open(path, "r", encoding="utf-8") as stream:
            return stream.read()

    def dispatch(self, runner, max_steps=4, model=None):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = wh.dispatch(self.fx.state_path, self.fx.root, self.fx.cfg,
                               model=model, runner=runner, timeout=5, max_steps=max_steps)
        return code, out.getvalue()

    def echo(self, rewrite=None, text="预检回报：白盒 68 通过 / 0 失败\n"):
        calls = []

        def runner(command, cwd, timeout, env):
            calls.append(" ".join(command))
            if rewrite is not None:
                rewrite(self.fx, len(calls), list(command))
            return 0, text, False
        return calls, runner

    def seed_report(self, agent, body, round_ref="R011"):
        path, problem = wh._archive_agent_output(self.fx.root, round_ref, agent, 0, body,
                                                 False, self.fx.cfg)
        self.assertEqual(problem, "")
        return path

    def reload(self, mutate):
        cfg = json.loads(self.read(self.fx.config_path))
        mutate(cfg)
        path = os.path.join(self.fx.root, "bad-precheck.config.json")
        with open(path, "w", encoding="utf-8") as stream:
            json.dump(cfg, stream, ensure_ascii=False)
        return wh.load_config(path, self.fx.root)

    # ── 路由：PRECHECK_PENDING → precheck ──

    def test_precheck_state_routes_to_precheck_agent(self):
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")
        calls, runner = self.echo()
        code, output = self.dispatch(runner, max_steps=1)
        self.assertEqual(len(calls), 1, output)
        self.assertTrue(calls[0].startswith("fake-precheck.exe"), calls[0])
        self.assertIn("-m %s" % PRECHECK_MODEL, calls[0], "预检没带审计组键")
        self.assertIn("【precheck 预检方｜当前模型：%s】" % PRECHECK_MODEL, calls[0],
                      "角色标题没写预检方，watchdog 抓的 `当前模型：` 也会跟着错")
        self.assertEqual(code, 1, output)
        self.assertIn("未发生有效交棒", output)

    def test_precheck_owner_must_match_the_role(self):
        self.fx.write_state(status="PRECHECK_PENDING", owner="codex")
        calls, runner = self.echo()
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2, output)
        self.assertEqual(calls, [], "责任方不是 precheck 仍派了棒")
        self.assertIn("应交给 precheck", output)

    def test_precheck_is_not_tier_checked(self):
        # 档位闸门 applyTo 只圈 codex：预检用审计组键不属于施工档位体系。
        self.assertEqual(wh.model_policy_problems(self.fx.cfg, "precheck", "R011", PRECHECK_MODEL),
                         [])
        self.assertTrue(wh.model_policy_problems(self.fx.cfg, "codex", "R011", PRECHECK_MODEL))

    def test_shared_model_flag_overrides_precheck_default(self):
        # B11 的既有事实，钉在这里当文档：--model 是单标量，连续轮转会施工键灌给预检/审计。
        # 所以无人值守跑完整接力要么逐棒 --max-steps 1 分别给键，要么不带 --model 走各自 defaultModel。
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")
        calls, runner = self.echo()
        self.dispatch(runner, max_steps=1, model=FLASH)
        self.assertEqual(len(calls), 1)
        self.assertIn("-m %s" % FLASH, calls[0])
        self.assertIn("【precheck 预检方｜当前模型：%s】" % FLASH, calls[0])
        self.assertNotIn("-m %s" % PRECHECK_MODEL, calls[0],
                         "--model 已经给了施工键，defaultModel 不该再出现在命令行里")

    # ── 锚点前序表 ──

    def test_precheck_anchor_points_at_construction_report(self):
        self.seed_report("codex", "施工自报 契约 210 通过 / 0 失败\n")
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")
        calls, runner = self.echo()
        self.dispatch(runner, max_steps=1)
        self.assertIn("【引擎证据锚点】", calls[0])
        self.assertIn("上一棒（codex 施工）回报全文", calls[0])
        self.assertIn("R011-codex.output", calls[0])
        self.assertIn("R011-precheck.output", calls[0], "本棒落点没告诉预检棒")

    def test_audit_anchor_carries_precheck_and_construction(self):
        self.seed_report("codex", "施工自报 契约 210 通过 / 0 失败\n")
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")

        def rewrite(fixture, step, command):
            if step == 1:
                fixture.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true")
            else:
                fixture.write_state(status="NEED_HUMAN_DECISION", owner="死鬼", advance="true")

        calls, runner = self.echo(rewrite=rewrite)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 0, output)
        self.assertEqual(len(calls), 2, output)
        self.assertTrue(calls[1].startswith("fake-qodercli.exe"), calls[1][:60])
        self.assertIn("上一棒（precheck 预检）回报全文", calls[1])
        self.assertIn("上一棒（codex 施工）回报全文", calls[1],
                      "审计只拿到预检回报，就没法把施工自报与预检实测对着看")

    def test_anchor_reports_missing_predecessors_instead_of_guessing(self):
        # 盘上一份前序回报都没有：逐个报缺失，绝不凭记忆补数字。
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")
        calls, runner = self.echo()
        self.dispatch(runner, max_steps=1)
        self.assertIn("回报文件缺失", calls[0])
        self.assertIn("R011-codex.output", calls[0])

    # ── 打回态来源白名单 ──

    def test_precheck_rework_is_accepted_and_stops_for_dispatcher(self):
        self.fx.write_state(status="PLAN_APPROVED", owner="codex", advance="true")

        def rewrite(fixture, step, command):
            if step == 1:
                fixture.write_state(status="PRECHECK_PENDING", owner="precheck", advance="true")
            else:
                fixture.write_state(status="CHANGES_REQUESTED", owner="codex", advance="true")

        calls, runner = self.echo(rewrite=rewrite)
        code, output = self.dispatch(runner, model=FLASH)
        self.assertEqual(code, 0, output)
        self.assertEqual(len(calls), 2, "打回来源合法却多派/少派了棒：%s" % output)
        self.assertIn("来源合法", output)
        self.assertNotIn("自动调度拒绝", output)
        self.assertIn("停在调度计数", output, "母版未启用自动 +1，必须在这里说清由调度计数")

    def test_construction_written_rework_is_refused(self):
        self.fx.write_state(status="PLAN_APPROVED", owner="codex", advance="true")

        def rewrite(fixture, step, command):
            fixture.write_state(status="CHANGES_REQUESTED", owner="codex", advance="true")

        calls, runner = self.echo(rewrite=rewrite)
        code, output = self.dispatch(runner, model=FLASH)
        self.assertEqual(code, 2, output)
        self.assertEqual(len(calls), 1, "施工自写自打回还被派了第二棒")
        self.assertIn("CHANGES_REQUESTED 只能由 qodercli、precheck 产生，上一棒是 codex", output)

    def test_audit_written_rework_is_accepted(self):
        self.fx.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true")

        def rewrite(fixture, step, command):
            fixture.write_state(status="CHANGES_REQUESTED", owner="codex", advance="true")

        calls, runner = self.echo(rewrite=rewrite)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 0, output)
        self.assertIn("来源合法", output)

    def test_legitimate_rework_does_not_auto_dispatch_the_rework_baton(self):
        # CHANGES_REQUESTED 在 config.states 里是可派态（→ codex），但母版没有打回自动推进：
        # 来源合法也必须停手，否则 0/2 额度形同虚设，施工能被无限打回重派。
        self.assertIn("CHANGES_REQUESTED", self.fx.cfg["states"])
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck", advance="true")

        def rewrite(fixture, step, command):
            fixture.write_state(status="CHANGES_REQUESTED", owner="codex", advance="true")

        calls, runner = self.echo(rewrite=rewrite)
        code, output = self.dispatch(runner, model=FLASH)
        self.assertEqual(code, 0, output)
        self.assertEqual(len(calls), 1, "母版自行派了返工棒：%s" % output)
        self.assertIn("来源合法", output)
        self.assertIn("停在调度计数", output)

    def test_gate_disabled_when_section_absent(self):
        # 整键删掉 = 闸门关闭：CHANGES_REQUESTED 回到「按 states 路由给 codex」的普通态，
        # 不再拦来源。这条负例证明白名单是配置驱动的，不是焊在引擎里的角色名。
        del self.fx.cfg["auto"]["reworkAgents"]
        self.fx.write_state(status="PLAN_APPROVED", owner="codex", advance="true")

        def rewrite(fixture, step, command):
            if step == 1:
                fixture.write_state(status="CHANGES_REQUESTED", owner="codex", advance="true")
            else:
                fixture.write_state(status="NEED_HUMAN_DECISION", owner="死鬼", advance="true")

        calls, runner = self.echo(rewrite=rewrite)
        code, output = self.dispatch(runner, model=FLASH)
        self.assertNotIn("只能由", output, "闸门关着却还在拦来源")
        self.assertEqual(len(calls), 2, output)
        self.assertTrue(calls[1].startswith("fake-codex.exe"), calls[1][:60])
        self.assertEqual(code, 0, output)

    # ── 配置校验与母版快照 ──

    def test_config_rejects_broken_rework_agents(self):
        cases = (
            ("白名单含未配置角色", lambda c: c["auto"].__setitem__(
                "reworkAgents", ["qodercli", "ghost"])),
            ("白名单为空列表", lambda c: c["auto"].__setitem__("reworkAgents", [])),
            ("白名单含空白名", lambda c: c["auto"].__setitem__("reworkAgents", ["qodercli", " "])),
            ("白名单写成字符串", lambda c: c["auto"].__setitem__("reworkAgents", "qodercli")),
            ("reworkState 是空串", lambda c: c["auto"].__setitem__("reworkState", " ")),
        )
        for label, mutate in cases:
            with self.subTest(case=label):
                with self.assertRaises(wh.ConfigError):
                    self.reload(mutate)

    def test_config_rejects_broken_evidence_agents(self):
        cases = (
            ("锚点名单含未配置角色", lambda c: c["auto"].__setitem__(
                "evidenceAgents", ["precheck", "ghost"])),
            ("锚点名单为空", lambda c: c["auto"].__setitem__("evidenceAgents", [])),
            ("锚点名单写成对象", lambda c: c["auto"].__setitem__("evidenceAgents", {"precheck": "codex"})),
            ("候选表指向未配置角色", lambda c: c["auto"]["evidencePredecessors"].__setitem__(
                "precheck", ["ghost"])),
            ("候选表列表为空", lambda c: c["auto"]["evidencePredecessors"].__setitem__(
                "precheck", [])),
            ("候选表写成列表", lambda c: c["auto"].__setitem__("evidencePredecessors", ["codex"])),
        )
        for label, mutate in cases:
            with self.subTest(case=label):
                with self.assertRaises(wh.ConfigError):
                    self.reload(mutate)

    def test_agent_role_prefers_config_then_builtin_map(self):
        self.assertEqual(wh._agent_role("precheck", self.fx.cfg), "预检方")
        self.assertEqual(wh._agent_role("precheck", self.fx.cfg, short=True), "预检")
        self.assertEqual(wh._agent_role("claude", self.fx.cfg), "角色")
        self.fx.cfg["agents"]["codex"]["role"] = "施工者"
        self.assertEqual(wh._agent_role("codex", self.fx.cfg), "施工者")

    def test_once_reads_out_the_rework_rule_instead_of_silent_pass(self):
        # --once 判不了生产者（进程首读没有 last_agent），但必须把规则念出来：
        # 别让调度以为 CHANGES_REQUESTED 会被 --auto 自动派返工棒。
        self.fx.write_state(status="CHANGES_REQUESTED", owner="codex", advance="true")
        argv = ["watch_handoff.py", "--root", self.fx.root,
                "--config", self.fx.config_path, "--file", self.fx.state_path, "--once"]
        out = io.StringIO()
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(out):
            code = wh.main()
        output = out.getvalue()
        self.assertEqual(code, 0, output)
        self.assertIn("来源白名单 qodercli、precheck", output)
        self.assertIn("停在调度计 0/2 额度", output)

    def test_master_config_declares_precheck_route(self):
        cfg = json.loads(self.read(os.path.join(PROJECT_ROOT, "handoff.config.json")))
        self.assertEqual(cfg["states"]["PRECHECK_PENDING"]["to"], "precheck")
        self.assertEqual(cfg["states"]["CHANGES_REQUESTED"]["to"], "codex",
                         "打回态没登记进 states 就会被解析层判成非法状态，预检红根本交不出去")
        self.assertIn("precheck", cfg["parser"]["ownerValues"])
        self.assertEqual(cfg["agents"]["precheck"]["command"], cfg["agents"]["qodercli"]["command"],
                         "预检载体不是复制审计角色（工具白名单必须同审计）")
        self.assertEqual(cfg["agents"]["precheck"]["defaultModel"], PRECHECK_MODEL)
        self.assertEqual(cfg["auto"]["reworkAgents"], ["qodercli", "precheck"],
                         "打回来源白名单的键名与项目版 D52 保持一致，别在母版另起一名")
        self.assertEqual(cfg["auto"]["evidenceAgents"], ["precheck", "qodercli"])
        self.assertEqual(cfg["auto"]["evidencePredecessors"]["qodercli"], ["precheck", "codex"])

    def test_evidence_agents_list_narrows_who_gets_an_anchor(self):
        # 与项目版 D52 同名键：evidenceAgents 决定哪些棒带锚点，没列进来的只剩本棒落点一行。
        self.fx.cfg["auto"]["evidenceAgents"] = ["precheck"]
        self.seed_report("codex", "施工自报 契约 210 通过 / 0 失败\n")
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck", advance="true")

        def rewrite(fixture, step, command):
            if step == 1:
                fixture.write_state(status="AUDIT_PENDING", owner="qodercli", advance="true")
            else:
                fixture.write_state(status="NEED_HUMAN_DECISION", owner="死鬼", advance="true")

        calls, runner = self.echo(rewrite=rewrite)
        code, output = self.dispatch(runner)
        self.assertEqual(code, 0, output)
        self.assertEqual(len(calls), 2, output)
        self.assertIn("上一棒（codex 施工）回报全文", calls[0])
        self.assertNotIn("回报全文", calls[1], "被 evidenceAgents 摘掉的棒仍拿到了锚点")
        self.assertIn("你的本棒回报将由引擎落盘到", calls[1], "落点提示不该一起被摘掉")


class TicketRoleGateTests(unittest.TestCase):
    """G-18（12-06）：卡上裸段的票面角色必须与本态收件方一致才许派棒。

    病根来自 My-BookShelf R060 实跑：施工交棒后 STATE 已写 `PRECHECK_PENDING/precheck`，
    可卡上裸段还是那张施工票。`extract_prompt` 只按标题取段、**不看角色**（compose_auto
    只是另外注入一行权威标题，票体原样跟着走），于是补派会把施工票投进 precheck 载体——
    看着像"派了棒却没动"，实际是拿别人的活去问错的人。项目版把这条判据放在看门狗（D56 的
    C 项），母版不含看门狗，所以钉在引擎里：`dispatch` 与 `--once` 调同一个函数、同一判据。
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def dispatch(self, runner, max_steps=1, model=None):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = wh.dispatch(self.fx.state_path, self.fx.root, self.fx.cfg,
                               model=model, runner=runner, timeout=5, max_steps=max_steps)
        return code, out.getvalue()

    def echo(self, text="预检回报：白盒 68 通过 / 0 失败\n"):
        calls = []

        def runner(command, cwd, timeout, env):
            calls.append(" ".join(command))
            return 0, text, False
        return calls, runner

    def run_once(self):
        argv = ["watch_handoff.py", "--root", self.fx.root,
                "--config", self.fx.config_path, "--file", self.fx.state_path, "--once"]
        out = io.StringIO()
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(out):
            code = wh.main()
        return code, out.getvalue()

    def test_construction_ticket_is_refused_when_owner_is_precheck(self):
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")
        self.fx.write_round("R011", ROUND_TEXT)      # 裸段仍是上一棒的施工票（R060 现场）
        calls, runner = self.echo()
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2, output)
        self.assertEqual(calls, [], "票面写着施工方，仍把棒派给了预检载体")
        self.assertIn("票面角色与责任方不一致", output)
        self.assertIn("施工方", output, "拒派文案要带上卡面实际角色，否则调度不知改哪一行")

    def test_matching_precheck_ticket_is_dispatched(self):
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")
        self.fx.write_round("R011", ROUND_TEXT.replace("codex 施工方", "precheck 预检方"))
        calls, runner = self.echo()
        code, output = self.dispatch(runner)
        self.assertEqual(len(calls), 1, output)
        self.assertIn("fake-precheck.exe", calls[0])
        self.assertNotIn("票面角色", output, "票面一致却念了闸门文案")

    def test_ticket_without_role_title_is_refused(self):
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")
        self.fx.write_round("R011", "# R011 · 测试轮次\n\n## 下一棒提示词\n\n没有角色标题的正文。\n")
        calls, runner = self.echo()
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2, output)
        self.assertEqual(calls, [], "无票面标题等于无法核对，不该放行")
        self.assertIn("票面缺角色标题", output)

    def test_gate_switched_off_by_config_dispatches_anyway(self):
        # auto.roleTicketGate=false 的口子留给「项目票面写法不同」的落地场景，关掉就不拦。
        self.fx.cfg["auto"]["roleTicketGate"] = False
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")
        self.fx.write_round("R011", ROUND_TEXT)
        calls, runner = self.echo()
        self.dispatch(runner)
        self.assertEqual(len(calls), 1, "闸门关了仍拒派，开关不生效")

    def test_missing_bare_section_names_the_dormant_ticket(self):
        card = (ROUND_TEXT.replace("## 下一棒提示词", "## 上一棒提示词（已归档 R011）")
                + "\n## 预检提示词（未启用）\n\n"
                  "【precheck 预检方｜当前模型：magpie/group/group-audit】三套各跑单遍。\n")
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")
        self.fx.write_round("R011", card)
        state = wh.read_state(self.fx.state_path, self.fx.cfg)
        self.assertIn("预检提示词（未启用）", state["promptProblem"],
                      "带后缀的段没被点名，调度分不清是没写还是没启用")
        self.assertIn("带后缀", state["promptProblem"])
        calls, runner = self.echo()
        code, output = self.dispatch(runner)
        self.assertEqual(code, 2, output)
        self.assertEqual(calls, [], "没有裸段还照派，等于把空提示词投给 CLI")

    def test_once_uses_the_same_gate_as_dispatch(self):
        self.fx.write_state(status="PRECHECK_PENDING", owner="precheck")
        self.fx.write_round("R011", ROUND_TEXT)
        code, output = self.run_once()
        self.assertEqual(code, 2, output)
        self.assertIn("票面角色闸门", output)

    def test_master_config_declares_and_validates_the_gate(self):
        with open(os.path.join(PROJECT_ROOT, "handoff.config.json"), "r", encoding="utf-8") as stream:
            cfg = json.load(stream)
        self.assertIs(cfg["auto"]["roleTicketGate"], True,
                      "母版默认开闸：三棒链下误投是实测踩过的坑，不是假想风险")
        bad = json.loads(json.dumps(cfg))
        bad["auto"]["roleTicketGate"] = "yes"
        path = os.path.join(self.fx.root, "bad-ticket.config.json")
        with open(path, "w", encoding="utf-8") as stream:
            json.dump(bad, stream, ensure_ascii=False)
        with self.assertRaises(wh.ConfigError):
            wh.load_config(path, self.fx.root)

    def test_compose_mode_is_not_checked(self):
        # compose 模式下标题由引擎按收件方生成，无从「票面写错角色」，闸门必须沉默。
        cfg = dict(self.fx.cfg)
        cfg["promptSource"] = {"type": "compose"}
        self.assertEqual(wh.ticket_role_gate(cfg, "precheck", "任何正文"), "")


class CompactSignalTests(unittest.TestCase):
    """G-20（12-08）：compactSignal 可选节的 schema 校验。

    引擎不消费 compact flag——落盘方是用户级钩子 hooks/compact-watch.ps1，换窗判据留在
    调度层（AGENTS §7.3 信号①）。这里测的是「配置写错必须引擎启动就报」：钩子按
    fail-open 设计永远静默 exit 0，坏配置在钩子侧没有任何响动，只能靠 load_config 拦；
    不响的那一侧（引擎）替会装死的那一侧（钩子）把关，信号才不会假装有。
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def reload(self, mutate=None):
        """在夹具配置副本（已去 requireGit、换假 CLI）上改 compactSignal 再重载。"""
        with open(self.fx.config_path, "r", encoding="utf-8") as stream:
            cfg = json.load(stream)
        if mutate:
            mutate(cfg)
        path = os.path.join(self.fx.root, "compact-signal.config.json")
        with open(path, "w", encoding="utf-8") as stream:
            json.dump(cfg, stream, ensure_ascii=False)
        return wh.load_config(path, self.fx.root)

    def test_missing_section_is_allowed(self):
        # 老工程没这节照跑：可选字段，缺省即无压缩感知，不影响任何派发。
        cfg = self.reload(lambda c: c.pop("compactSignal", None))
        self.assertNotIn("compactSignal", cfg)

    def test_master_config_ships_enabled_section(self):
        with open(os.path.join(PROJECT_ROOT, "handoff.config.json"), "r", encoding="utf-8") as stream:
            cfg = json.load(stream)
        signal = cfg.get("compactSignal")
        self.assertIsInstance(signal, dict, "母版必须带这节，落地项目才知道开关存在与默认落点")
        self.assertIs(signal.get("enabled"), True)
        self.assertEqual(signal.get("flagPath"), ".sandbox/compact-hit.flag",
                         "默认落 .sandbox/（.gitignore 已覆盖，flag 不脏工作树；收口规则也不清它旁边的心跳区）")

    def test_disabled_section_is_valid(self):
        # enabled:false 是合法显式关闭（工程不想要压缩感知），钩子只记日志不落 flag。
        cfg = self.reload(lambda c: c.__setitem__("compactSignal", {"enabled": False}))
        self.assertIs(cfg["compactSignal"]["enabled"], False)

    def test_non_object_section_is_refused(self):
        for bad in ("on", True, ["enabled"]):
            with self.assertRaises(wh.ConfigError):
                self.reload(lambda c, value=bad: c.__setitem__("compactSignal", value))

    def test_non_bool_enabled_is_refused(self):
        with self.assertRaises(wh.ConfigError):
            self.reload(lambda c: c.__setitem__("compactSignal", {"enabled": "yes"}))

    def test_blank_flag_path_is_refused(self):
        for bad in ("", "   ", 7, None):
            with self.assertRaises(wh.ConfigError):
                self.reload(lambda c, value=bad: c.__setitem__("compactSignal", {"enabled": True, "flagPath": value}))

    def test_absolute_or_escaping_flag_path_is_refused(self):
        # 钩子以用户级注册覆盖所有会话，flagPath 留绝对/越界口子等于允许它往金库
        # 或别的项目目录写文件——母版红线（真实数据目录只读）伸进了配置面，这里钉死。
        for bad in ("C:\\tmp\\compact.flag", "/tmp/compact.flag", "../compact.flag",
                    ".sandbox/../../handoff/compact.flag", "D:/flag"):
            with self.assertRaises(wh.ConfigError):
                self.reload(lambda c, value=bad: c.__setitem__("compactSignal",
                                                              {"enabled": True, "flagPath": value}))

    def test_backslash_relative_path_is_accepted(self):
        # flagPath 写 Windows 风格相对路径必须同样合法（钩子内部也做 / → \ 归一）。
        cfg = self.reload(lambda c: c.__setitem__("compactSignal",
                                                  {"enabled": True, "flagPath": ".sandbox\\compact-hit.flag"}))
        self.assertTrue(cfg["compactSignal"]["flagPath"].startswith(".sandbox"))


if __name__ == "__main__":
    unittest.main()


class CarrierByModelTests(unittest.TestCase):
    """12-13 User 定盘 A 方案：按路由键换施工载波（codex 默认，claude/opus 键走 Claude Code CLI）。"""

    CFG = {
        "command": ["node.exe", "codex.js", "exec"],
        "modelCommand": ["-m", "{model}"],
        "cwdFlag": "-C",
        "bin": "node.exe",
        "pathNames": ["node.exe"],
        "carrierByModel": {
            "patterns": ["claude", "opus"],
            "command": ["claude.exe", "-p"],
            "modelCommand": ["--model", "{model}"],
            "cwdFlag": None,
            "bin": "claude.exe",
            "pathNames": ["claude.exe"],
        },
    }

    def test_pattern_hit_switches_carrier(self):
        eff = wh.effective_agent_cfg(self.CFG, "claude-2/claude-opus-5-5")
        self.assertEqual(eff["command"], ["claude.exe", "-p"])
        self.assertIsNone(eff["cwdFlag"])
        self.assertEqual(eff["modelCommand"], ["--model", "{model}"])

    def test_default_key_keeps_codex_carrier(self):
        eff = wh.effective_agent_cfg(self.CFG, "group/auto-developer")
        self.assertEqual(eff["command"], ["node.exe", "codex.js", "exec"])
        self.assertEqual(eff["cwdFlag"], "-C")

    def test_missing_section_is_noop(self):
        cfg = {"command": ["x.exe"], "modelCommand": ["-m", "{model}"]}
        self.assertIs(wh.effective_agent_cfg(cfg, "opus"), cfg)
        self.assertIs(wh.effective_agent_cfg(self.CFG, None), self.CFG)

    def test_master_config_declares_claude_carrier_and_tier(self):
        with open(os.path.join(PROJECT_ROOT, "handoff.config.json"), encoding="utf-8-sig") as stream:
            cfg = json.loads(stream.read())
        cx = cfg["agents"]["codex"]
        carrier = cx["carrierByModel"]
        self.assertEqual(carrier["patterns"], ["claude", "opus"])
        self.assertTrue(carrier["command"][0].endswith("claude.exe"))
        self.assertTrue(cx["command"][0].endswith("node.exe"), "默认载波必须仍是 codex CLI（node.exe 拉起）")
        flash_models = cfg["auto"]["modelPolicy"]["tiers"][0]["models"]
        self.assertTrue(all("opus" not in m and "claude" not in m for m in flash_models),
                         "flash 默认档不得混入 claude 载波键")
        claude_tier = [t for t in cfg["auto"]["modelPolicy"]["tiers"] if t["name"] == "claude"][0]
        self.assertIn("claude-2/claude-opus-5-5", claude_tier["models"])

