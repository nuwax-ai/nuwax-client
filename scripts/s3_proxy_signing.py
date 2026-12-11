"""Sign JP proxy requests for the Host that the proxy forwards to MinIO.

The proxy routes by the public Host, but replaces it before forwarding. SigV4
must therefore sign the upstream Host while the HTTP request retains JP Host.
This AWS CLI v2 plugin is enabled only by the release sync workflow.
"""

from urllib.parse import urlsplit

PROXY_HOST = "s3jp.nuwax.com"
UPSTREAM_HOST = "s3.nuwax.com:9443"


def is_proxy(request):
    url = urlsplit(request.url)
    return url.scheme == "https" and url.netloc.lower() == PROXY_HOST


def before_sign(request, **kwargs):
    if is_proxy(request):
        if "Host" in request.headers:
            del request.headers["Host"]
        request.headers["Host"] = UPSTREAM_HOST


def before_send(request, **kwargs):
    if is_proxy(request) and request.headers.get("Host") in (UPSTREAM_HOST, UPSTREAM_HOST.encode()):
        request.headers["Host"] = PROXY_HOST


def awscli_initialize(cli):
    cli.register("before-sign.s3", before_sign)
    cli.register("before-send.s3", before_send)
