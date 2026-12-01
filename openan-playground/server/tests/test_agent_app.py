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

import uuid

import pytest
from a2a_t.common.prompt_resources.resource_access import PackagedPromptResourceAccess
from a2a_t.core.metadata import NOTIFICATION_T_EXTENSION_URI, MetadataContent
from a2a_t.core.standard_templates import SUBSCRIBE_INCIDENT_URI
from sqlalchemy import select
from sqlalchemy.orm import Session

from openan_debug.config import Settings
from openan_debug.models import RequestLog
from tests.conftest import TEST_ENV, auth_header


@pytest.fixture()
def settings(tmp_path):
    """变体池回落链路专用：关闭数据集检索以隔离被测行为。

    expanded 数据集已包含 subscribe-incident 模板 480 对样本，数据集匹配会抢在
    变体池之前返回文本 artifact（executor._select_stub 优先级：workflow → LLM →
    数据集 → 变体池）。本文件保护的是"种子变体 → 桩返回 / 无变体 → FAILED"，
    数据集匹配行为由 test_dataset_retrieval.py 单独保护。
    """
    env_path = tmp_path / ".env"
    env_path.write_text(TEST_ENV, encoding="utf-8")
    return Settings(
        db_path=tmp_path / "test.db",
        jwt_secret="test-secret",
        admin_password="admin-pass-01",
        language="zh-CN",
        env_path=env_path,
        dataset_search=False,
    )


@pytest.fixture()
def prompt_metadata():
    template_text = PackagedPromptResourceAccess().template_text(SUBSCRIBE_INCIDENT_URI, "zh-CN")
    data = {
        "通知主题": "Incident",
        "订阅条件": "故障优先级为：严重、高。故障名称为：光纤中断。",
        "上报通知数据格式": "通过DataPart上报Incident数据。",
    }
    for slot, value in data.items():
        template_text = template_text.replace("{{" + slot + "}}", value)
    content = MetadataContent(
        template_uri=SUBSCRIBE_INCIDENT_URI, prompt_text=template_text, extension_uri=NOTIFICATION_T_EXTENSION_URI
    )
    return content.build_metadata_content()


def _send_body(metadata: dict) -> dict:
    return {
        "message": {
            "messageId": str(uuid.uuid4()),
            "role": "ROLE_USER",
            "parts": [{"text": "subscribe incident"}],
            "metadata": metadata,
        }
    }


def test_agent_card_endpoint(client):
    resp = client.get("/debug/a2a/.well-known/agent-card.json")
    assert resp.status_code == 200
    card = resp.json()
    assert card["name"] == "OpenAN Debug Mock Agent"
    bindings = card["supportedInterfaces"]
    assert bindings[0]["protocolBinding"] == "HTTP+JSON"
    extension_uris = [ext["uri"] for ext in card["capabilities"]["extensions"]]
    assert NOTIFICATION_T_EXTENSION_URI in extension_uris


def test_send_message_fallback_returns_stub_artifact(client, seed_variant, prompt_metadata):
    headers = {"A2A-Version": "1.0", "A2A-Extensions": NOTIFICATION_T_EXTENSION_URI}
    resp = client.post("/debug/a2a/message:send", json=_send_body(prompt_metadata), headers=headers)
    assert resp.status_code == 200, resp.text
    text = resp.text
    assert "COMPLETED" in text
    assert "faultManagement.Incident" in text
    assert "ETH-LOS" in text


def test_send_message_response_echoes_extensions(client, seed_variant, prompt_metadata):
    headers = {"A2A-Version": "1.0", "A2A-Extensions": NOTIFICATION_T_EXTENSION_URI}
    resp = client.post("/debug/a2a/message:send", json=_send_body(prompt_metadata), headers=headers)
    assert resp.status_code == 200
    assert resp.headers.get("a2a-extensions") == NOTIFICATION_T_EXTENSION_URI


def test_send_message_without_extensions_header_is_not_echoed(client, seed_variant, prompt_metadata):
    headers = {"A2A-Version": "1.0"}
    resp = client.post("/debug/a2a/message:send", json=_send_body(prompt_metadata), headers=headers)
    assert resp.status_code == 200
    assert "a2a-extensions" not in resp.headers


def test_send_message_without_variant_fails(client, prompt_metadata):
    headers = {"A2A-Version": "1.0", "A2A-Extensions": NOTIFICATION_T_EXTENSION_URI}
    resp = client.post("/debug/a2a/message:send", json=_send_body(prompt_metadata), headers=headers)
    assert resp.status_code == 200
    assert "FAILED" in resp.text or "variant" in resp.text


def test_send_message_logs_history(client, seed_variant, prompt_metadata):
    headers = {"A2A-Version": "1.0", "A2A-Extensions": NOTIFICATION_T_EXTENSION_URI}
    client.post("/debug/a2a/message:send", json=_send_body(prompt_metadata), headers=headers)
    with Session(client.app.state.engine) as session:
        logs = session.scalars(select(RequestLog).where(RequestLog.direction == "inbound")).all()
    assert len(logs) == 1
    log = logs[0]
    assert log.template_uri == SUBSCRIBE_INCIDENT_URI
    assert log.task_state == "TASK_STATE_COMPLETED"
    assert log.latency_ms is not None
    assert log.request_body["requestedExtensions"] == [NOTIFICATION_T_EXTENSION_URI]
