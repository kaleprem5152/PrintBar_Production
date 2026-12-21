"""
Tests for config.py — validation never exits (degraded mode), queue aliases.
"""
import sys
import pytest


def reload_config():
    if "config" in sys.modules:
        del sys.modules["config"]
    import config
    return config


def _env(monkeypatch, prod="true", url="https://example.com", secret="a" * 64, k="192.168.1.101", c="192.168.1.102"):
    monkeypatch.setenv("PRODUCTION_MODE", prod)
    monkeypatch.setenv("CLOUD_API_URL", url)
    monkeypatch.setenv("DEVICE_AUTH_SECRET", secret)
    monkeypatch.setenv("KYOCERA_IP", k)
    monkeypatch.setenv("CANON_IP", c)


def test_validates_ok(monkeypatch):
    _env(monkeypatch, prod="false", url="https://printbarproduction.up.railway.app")
    report = reload_config().validate_config()
    assert not report.degraded and report.errors == []


def test_missing_cloud_url_is_degraded_not_exit(monkeypatch):
    _env(monkeypatch, url="")
    report = reload_config().validate_config()  # must not raise SystemExit
    assert report.degraded and any("CLOUD_API_URL" in e for e in report.errors)


def test_weak_secret_is_degraded_not_exit(monkeypatch):
    _env(monkeypatch, secret="change-this-in-production")
    report = reload_config().validate_config()
    assert report.degraded and any("DEVICE_AUTH_SECRET" in e for e in report.errors)


def test_missing_secret_says_unpaired(monkeypatch):
    _env(monkeypatch, secret="")
    monkeypatch.delenv("PRINTBAR_DEVICE_SECRET", raising=False)
    monkeypatch.delenv("KIOSK_AGENT_SECRET", raising=False)
    report = reload_config().validate_config()
    assert any("not paired" in e for e in report.errors)


def test_missing_printer_ips_do_not_degrade_in_production(monkeypatch):
    """A Pi without discovered printers must NOT crash-loop: warnings only."""
    _env(monkeypatch, k="", c="")
    report = reload_config().validate_config()
    assert not report.degraded
    assert len(report.warnings) >= 2


def test_localhost_cloud_url_is_degraded_in_production(monkeypatch):
    _env(monkeypatch, url="http://localhost:3000")
    assert reload_config().validate_config().degraded


def test_dev_mode_allows_localhost(monkeypatch):
    _env(monkeypatch, prod="false", url="http://localhost:3000")
    assert not reload_config().validate_config().degraded


def test_queue_defaults_are_canonical(monkeypatch):
    monkeypatch.delenv("KYOCERA_QUEUE", raising=False)
    monkeypatch.delenv("CANON_QUEUE", raising=False)
    cfg = reload_config()
    assert cfg.KYOCERA_QUEUE == "PRINTBAR_KYOCERA"
    assert cfg.CANON_QUEUE == "PRINTBAR_CANON"


def test_legacy_lowercase_queue_names_are_aliases(monkeypatch):
    monkeypatch.setenv("KYOCERA_QUEUE", "printbar-kyocera")
    monkeypatch.setenv("CANON_QUEUE", "printbar_canon")
    cfg = reload_config()
    assert cfg.KYOCERA_QUEUE == "PRINTBAR_KYOCERA"
    assert cfg.CANON_QUEUE == "PRINTBAR_CANON"
    assert cfg.printer_role_of_queue("printbar-canon") == "canon"
    assert cfg.printer_role_of_queue("PRINTBAR_KYOCERA") == "kyocera"
    assert cfg.printer_role_of_queue("something-else") is None
    assert "printbar-kyocera" in cfg.queue_aliases("PRINTBAR_KYOCERA")
