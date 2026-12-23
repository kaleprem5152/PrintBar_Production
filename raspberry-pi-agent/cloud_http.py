"""
HTTP to the PrintBar cloud over connections that stay open.

A new connection costs three extra round trips (TCP + TLS) on every call, and one print makes six or more calls.
urllib3's pool is thread-safe; no cookies or per-request state live on the session.
"""
import socket

import requests
from requests.adapters import HTTPAdapter

_KEEPALIVE = [(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1), (socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)]
# Mobile networks drop idle connections silently. Probing every 15 s keeps them open, and notices a dead one
# within about 30 s, so a print does not start by waiting for a timeout on it. (Names absent on some platforms.)
for _name, _value in (("TCP_KEEPIDLE", 15), ("TCP_KEEPINTVL", 5), ("TCP_KEEPCNT", 3)):
    if hasattr(socket, _name):
        _KEEPALIVE.append((socket.IPPROTO_TCP, getattr(socket, _name), _value))


class _KeepAliveAdapter(HTTPAdapter):
    def init_poolmanager(self, *args, **kwargs):
        super().init_poolmanager(*args, socket_options=_KEEPALIVE, **kwargs)


_session = requests.Session()
_session.mount("https://", _KeepAliveAdapter(pool_maxsize=8))
_session.mount("http://", _KeepAliveAdapter(pool_maxsize=8))

get = _session.get
post = _session.post
patch = _session.patch
