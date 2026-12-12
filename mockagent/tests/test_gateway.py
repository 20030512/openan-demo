# SPDX-License-Identifier: Apache-2.0
"""The mounted host must resolve every sibling through the same gateway."""
from types import SimpleNamespace

from fastapi import FastAPI

from mockagent_engine import gateway


def test_runner_sees_mounted_peers_before_the_first_host_is_built(monkeypatch, tmp_path):
    instances = [(tmp_path / name, {"id": name, "publicUrl": "http://127.0.0.1:9007"})
                 for name in ("host", "worker")]
    observed = {}

    def runner(instance, define, settings, **options):
        observed[instance["id"]] = [peer["publicUrl"] for peer in define["instances"]]
        return FastAPI()

    monkeypatch.setattr(gateway, "make_engine", lambda settings: object())
    monkeypatch.setattr(gateway, "init_db", lambda engine, settings: None)
    monkeypatch.setattr(gateway, "load_agent_instance", lambda path: object())
    monkeypatch.setattr(gateway, "build_runner_app", runner)
    base = "http://127.0.0.1:29300"
    gateway.build_gateway_app(instances, {}, public_url_base=base, settings=SimpleNamespace(heartbeat_enabled=False))

    expected = [f"{base}/agents/host", f"{base}/agents/worker"]
    assert observed == {"host": expected, "worker": expected}
    assert all(instance["publicUrl"] == "http://127.0.0.1:9007" for _, instance in instances)
