# -*- coding: utf-8 -*-
# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0
#
#    Licensed under the Apache License, Version 2.0 (the "License"); you may
#    not use this file except in compliance with the License. You may obtain
#    a copy of the License at
#
#         http://www.apache.org/licenses/LICENSE-2.0
#
#    Unless required by applicable law or agreed to in writing, software
#    distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
#    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
#    License for the specific language governing permissions and limitations
#    under the License.

"""心跳上报测试：卡片收集的过滤/容错 + 上报的 URL/身份头/应答区间动态纠正与失败降级。

外部边界只 mock urllib.request.urlopen（注册中心网络），不 mock 被测模块内部。
"""
import io
import json
import urllib.error

import pytest

from mockagent_engine import heartbeat
from mockagent_engine.heartbeat import HeartbeatReporter, collect_cards


CARD_TEMPLATE = {
    "name": "mockagent_demo-agent",
    "provider": {"organization": "OpenAN-Stub"},
}


def _write_card(root, agent_id, card):
    agent_dir = root / agent_id
    agent_dir.mkdir(parents=True, exist_ok=True)
    (agent_dir / heartbeat.CARD_FILENAME).write_text(json.dumps(card, ensure_ascii=False), encoding="utf-8")


@pytest.fixture()
def cards_root(tmp_path):
    """自建 agents 目录：两张 mockagent_* 卡 + 一张其它前缀卡 + 一份坏 JSON。"""
    _write_card(tmp_path, "demo-b", {**CARD_TEMPLATE, "name": "mockagent_demo-b"})
    _write_card(tmp_path, "demo-a", {**CARD_TEMPLATE, "name": "mockagent_demo-a"})
    _write_card(tmp_path, "other", {**CARD_TEMPLATE, "name": "other-agent"})
    (tmp_path / "broken" / heartbeat.CARD_FILENAME).parent.mkdir(exist_ok=True)
    (tmp_path / "broken" / heartbeat.CARD_FILENAME).write_text("{not-json", encoding="utf-8")
    return tmp_path


def test_collect_cards_filters_by_prefix_and_keeps_path_order(cards_root):
    """只保留前缀匹配的卡片，路径顺序稳定（便于日志对账），org 取 provider.organization。"""
    cards = collect_cards("mockagent_", agents_root=cards_root)
    assert cards == [
        ("mockagent_demo-a", "OpenAN-Stub"),
        ("mockagent_demo-b", "OpenAN-Stub"),
    ]


def test_collect_cards_skips_invalid_card_file(cards_root, capsys):
    """坏 JSON 卡片跳过并告警，不影响其余卡片收集。"""
    cards = collect_cards("other", agents_root=cards_root)
    assert cards == [("other-agent", "OpenAN-Stub")]
    out = capsys.readouterr().out
    assert "跳过无效卡片文件" in out


def test_collect_cards_missing_root_returns_empty(tmp_path):
    assert collect_cards("mockagent_", agents_root=tmp_path / "nope") == []


def _fake_urlopen(monkeypatch, body=b'{"interval": 10, "health_status": "HEALTHY"}', status=200):
    captured = {}

    def fake_urlopen(req, timeout=None):
        captured["url"] = req.full_url
        captured["headers"] = dict(req.header_items())
        captured["method"] = req.get_method()
        if status != 200:
            raise urllib.error.HTTPError(req.full_url, status, "err", None, io.BytesIO(b'{"detail":"x"}'))
        return io.BytesIO(body) if isinstance(body, bytes) else body

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    return captured


def test_report_one_posts_heartbeat_with_quoted_identity(cards_root, monkeypatch):
    """上报 POST 到 {registry}/rest/.../{org}/{name}/heartbeat，URL 段做百分号编码，
    并携带 owner 身份头（trusted_proxy 模式必需）。"""
    captured = _fake_urlopen(monkeypatch)
    reporter = HeartbeatReporter([("mockagent_demo/a", "Open AN")], "http://reg:8080/", "mock-monitor")
    reporter._report_one("mockagent_demo/a", "Open AN")
    assert captured["method"] == "POST"
    assert captured["url"] == "http://reg:8080/rest/v1/registry-center/agent-cards/Open%20AN/mockagent_demo%2Fa/heartbeat"
    # urllib 会把头名按组件规范化大小写，按小写比较
    headers = {k.lower(): v for k, v in captured["headers"].items()}
    assert headers.get(heartbeat.IDENTITY_HEADER.lower()) == "CN=mock-monitor"


def test_report_one_adopts_server_interval(monkeypatch):
    """注册中心应答 interval（≥1 的数值）动态纠正上报周期。"""
    _fake_urlopen(monkeypatch, body=b'{"interval": 12}')
    reporter = HeartbeatReporter(["x"], "http://reg", "cn", interval=30.0)
    reporter._report_one("x", "org")
    assert reporter.interval == 12.0


@pytest.mark.parametrize(
    "body",
    [b'{"interval": 0}', b'{"interval": "soon"}', b"{}", b""],
    ids=["below-minimum", "non-numeric", "missing-key", "empty-body"],
)
def test_report_one_ignores_invalid_server_interval(body, monkeypatch):
    """interval 非数值或 <1 时不采纳，保持原周期。"""
    _fake_urlopen(monkeypatch, body=body)
    reporter = HeartbeatReporter(["x"], "http://reg", "cn", interval=30.0)
    reporter._report_one("x", "org")
    assert reporter.interval == 30.0


@pytest.mark.parametrize("status", [404, 401, 500], ids=["unregistered", "identity", "server-error"])
def test_report_one_http_error_degrades_to_warn(status, monkeypatch, capsys):
    """卡片未注册(404)/身份不符(401)/服务端错误(500)：告警记录后返回，不抛异常中断。"""
    _fake_urlopen(monkeypatch, status=status)
    reporter = HeartbeatReporter(["x"], "http://reg", "cn")
    reporter._report_one("x", "org")  # 不应抛异常
    assert f"HTTP {status}" in capsys.readouterr().out


def test_report_one_network_failure_degrades_to_warn(monkeypatch, capsys):
    """连接失败等非 HTTP 错误同样降级为告警，不中断其他卡片。"""
    def boom(req, timeout=None):
        raise OSError("connection refused")

    monkeypatch.setattr("urllib.request.urlopen", boom)
    reporter = HeartbeatReporter(["x"], "http://reg", "cn")
    reporter._report_one("x", "org")
    assert "上报失败" in capsys.readouterr().out


def test_report_one_state_change_only_logging(monkeypatch, capsys):
    """同一卡片持续同样失败只告警一次，状态变化才再次打印（避免周期日志刷屏）。"""
    _fake_urlopen(monkeypatch, status=404)
    reporter = HeartbeatReporter(["x"], "http://reg", "cn")
    reporter._report_one("x", "org")
    reporter._report_one("x", "org")
    reporter._report_one("x", "org")
    out = capsys.readouterr().out
    assert out.count("-> HTTP 404") == 1


def test_start_stop_lifecycle(monkeypatch):
    """start 启动后台线程且幂等；stop 后线程退出。"""
    reported = []
    monkeypatch.setattr(HeartbeatReporter, "_report_one", lambda self, name, org: reported.append(name))
    reporter = HeartbeatReporter([("a", "org-a"), ("b", "org-b")], "http://reg", "cn", interval=1.0)
    reporter.start()
    assert reporter._thread is not None
    thread = reporter._thread
    reporter.start()  # 幂等：不另起线程
    assert reporter._thread is thread
    reporter.stop()
    assert reporter._thread is None
    assert not thread.is_alive()
    assert set(reported) == {"a", "b"}
