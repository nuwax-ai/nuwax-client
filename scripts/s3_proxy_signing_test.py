"""Exercise the real AWS CLI plugin against a local SigV4-verifying server."""

import hashlib
import hmac
import http.server
from email.message import Message
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import unittest
from types import SimpleNamespace
from urllib.parse import parse_qsl, quote, urlsplit

import s3_proxy_signing as plugin


KEY = "fixture-secret"
ACCESS_KEY = "fixture-access"


class S3Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def handle_request(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        authorization = self.headers.get('Authorization', '')
        match = re.fullmatch(r'AWS4-HMAC-SHA256 Credential=([^/]+)/([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)', authorization)
        if not match:
            self.send_error(403, 'missing signature')
            return
        access, scope, signed, signature = match.groups()
        headers = signed.split(';')
        canonical_headers = ''.join(
            name + ':' + ' '.join((('s3.nuwax.com:9443' if name == 'host' else self.headers.get(name, '')).strip().split())) + '\n'
            for name in headers
        )
        path = urlsplit(self.path)
        query = '&'.join(sorted(quote(k, safe='~-._') + '=' + quote(v, safe='~-._') for k, v in parse_qsl(path.query, keep_blank_values=True)))
        payload = self.headers.get('x-amz-content-sha256', hashlib.sha256(body).hexdigest())
        canonical = '\n'.join([self.command, path.path, query, canonical_headers, signed, payload])
        date, region, service, end = scope.split('/')
        def sign(key, data):
            return hmac.new(key, data.encode(), hashlib.sha256).digest()
        signing_key = sign(sign(sign(sign(('AWS4' + KEY).encode(), date), region), service), end)
        to_sign = '\n'.join(['AWS4-HMAC-SHA256', self.headers['x-amz-date'], scope, hashlib.sha256(canonical.encode()).hexdigest()])
        valid = access == ACCESS_KEY and self.headers.get('Host') == self.server.expected_host and hmac.compare_digest(signature, hmac.new(signing_key, to_sign.encode(), hashlib.sha256).hexdigest())
        if not valid:
            self.send_error(403, 'invalid signature or wire Host')
            return
        self.server.operations.append((self.command, self.path))
        response = b''
        if self.command == 'POST' and 'uploads' in path.query:
            response = b'<InitiateMultipartUploadResult><Bucket>bucket</Bucket><Key>test</Key><UploadId>fixture</UploadId></InitiateMultipartUploadResult>'
        elif self.command == 'POST':
            response = b'<CompleteMultipartUploadResult><ETag>fixture</ETag></CompleteMultipartUploadResult>'
        self.send_response(200)
        self.send_header('Content-Length', str(len(response)))
        self.send_header('ETag', '"fixture"')
        self.end_headers()
        self.wfile.write(response)

    do_POST = do_PUT = do_DELETE = handle_request


class PluginTest(unittest.TestCase):
    def test_host_override_is_scoped_and_replaces_prior_host(self):
        headers = Message()
        headers['Host'] = 's3jp.nuwax.com'
        request = SimpleNamespace(url='https://s3jp.nuwax.com/bucket/key', headers=headers)
        plugin.before_sign(request)
        self.assertEqual(headers.get_all('Host'), ['s3.nuwax.com:9443'])
        request.headers = {'Host': headers['Host']}
        plugin.before_send(request)
        self.assertEqual(request.headers['Host'], 's3jp.nuwax.com')
        for url in ['https://s3.nuwax.com:9443/bucket', 'https://s3jp.nuwax.com.example/bucket', 'http://s3jp.nuwax.com/bucket']:
            other = SimpleNamespace(url=url, headers={'Host': 'unchanged'})
            plugin.before_sign(other)
            plugin.before_send(other)
            self.assertEqual(other.headers['Host'], 'unchanged')

    def test_cli_signs_for_upstream_but_routes_to_proxy(self):
        with tempfile.TemporaryDirectory() as folder:
            server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), S3Fixture)
            server.expected_host = '127.0.0.1:' + str(server.server_port)
            server.operations = []
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                folder = Path(folder)
                source = Path(__file__).resolve().parent
                (folder / 'fixture_plugin.py').write_text(
                    'import s3_proxy_signing as p\n'
                    'p.is_proxy = lambda request: request.url.startswith("http://' + server.expected_host + '/")\n'
                    'p.PROXY_HOST = "' + server.expected_host + '"\n'
                    'awscli_initialize = p.awscli_initialize\n'
                )
                (folder / 's3_proxy_signing.py').write_text((source / 's3_proxy_signing.py').read_text())
                (folder / 'config').write_text('[default]\nregion = us-east-1\ns3 =\n  addressing_style = path\n  preferred_transfer_client = classic\n  multipart_threshold = 8MB\n  multipart_chunksize = 8MB\n[plugins]\ncli_legacy_plugin_path = ' + str(folder) + '\nfixture = fixture_plugin\n')
                (folder / 'body').write_bytes(b'fixture content')
                env = dict(os.environ, AWS_CONFIG_FILE=str(folder / 'config'), AWS_SHARED_CREDENTIALS_FILE=str(folder / 'missing'), AWS_ACCESS_KEY_ID=ACCESS_KEY, AWS_SECRET_ACCESS_KEY=KEY, AWS_EC2_METADATA_DISABLED='true', NO_PROXY='127.0.0.1', no_proxy='127.0.0.1')
                for key in ('AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_ROLE_ARN', 'AWS_WEB_IDENTITY_TOKEN_FILE'):
                    env.pop(key, None)
                base = ['aws', '--endpoint-url', 'http://' + server.expected_host, '--region', 'us-east-1', '--no-cli-pager', 's3api']
                commands = [
                    ['create-multipart-upload', '--bucket', 'bucket', '--key', 'test'],
                    ['upload-part', '--bucket', 'bucket', '--key', 'test', '--upload-id', 'fixture', '--part-number', '1', '--body', str(folder / 'body')],
                    ['complete-multipart-upload', '--bucket', 'bucket', '--key', 'test', '--upload-id', 'fixture', '--multipart-upload', '{"Parts":[{"ETag":"fixture","PartNumber":1}]}'],
                    ['put-object', '--bucket', 'bucket', '--key', 'pointer', '--body', str(folder / 'body')],
                    ['delete-object', '--bucket', 'bucket', '--key', 'pointer'],
                ]
                for command in commands:
                    result = subprocess.run(base + command, env=env, text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, command[0] + ': ' + result.stderr)
                self.assertEqual(len(server.operations), len(commands))
                (folder / 'large').write_bytes(b'x' * (9 * 1024 * 1024))
                result = subprocess.run(['aws', '--endpoint-url', 'http://' + server.expected_host, 's3', 'cp', str(folder / 'large'), 's3://bucket/large', '--checksum-algorithm', 'SHA256', '--only-show-errors'], env=env, text=True, capture_output=True, timeout=30)
                self.assertEqual(result.returncode, 0, 'multipart cp: ' + result.stderr)
                self.assertTrue(any('partNumber=' in path for _, path in server.operations))
            finally:
                server.shutdown()
                server.server_close()
                thread.join()


if __name__ == '__main__':
    unittest.main()
