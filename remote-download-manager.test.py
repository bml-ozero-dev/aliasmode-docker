"""Archive, CDP and HTTP regressions for remote downloads, using the standard library."""
import base64
import hashlib
import http.client
import http.server
import importlib.util
import json
import os
import pathlib
import queue
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
import urllib.parse
from unittest import mock

APP = pathlib.Path(__file__).resolve().parent
TEMPLATE = APP / 'docker' / 'remote-template'


class WebSocketException(Exception):
    pass


class WebSocketTimeoutException(WebSocketException):
    pass


def websocket_accept(key):
    return base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()


class CdpWire:
    """Only the final text frames needed by the local CDP fixture."""

    def __init__(self, connection, *, client=False):
        self.connection = connection
        self.client = client

    def settimeout(self, timeout):
        self.connection.settimeout(timeout)

    def close(self):
        # Match the older websocket-client signature exercised by the worker.
        self.connection.close()

    def _read(self, size):
        result = bytearray()
        while len(result) < size:
            chunk = self.connection.recv(size - len(result))
            if not chunk:
                raise WebSocketException('CDP fixture disconnected')
            result.extend(chunk)
        return result

    def send(self, text):
        payload = text.encode()
        mask_bit = 128 if self.client else 0
        if len(payload) < 126:
            header = bytes((0x81, mask_bit | len(payload)))
        else:
            header = bytes((0x81, mask_bit | 126)) + struct.pack('!H', len(payload))
        if self.client:
            mask = os.urandom(4)
            header += mask
            payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
        self.connection.sendall(header + payload)

    def recv(self):
        try:
            opcode, length = self._read(2)
            masked = bool(length & 128)
            if opcode != 0x81 or masked == self.client:
                raise WebSocketException('Unexpected CDP fixture frame')
            length &= 127
            if length == 126:
                length, = struct.unpack('!H', self._read(2))
            mask = self._read(4) if masked else None
            data = self._read(length)
            if mask:
                data = bytes(byte ^ mask[index % 4] for index, byte in enumerate(data))
            return data.decode()
        except socket.timeout as error:
            raise WebSocketTimeoutException() from error


def connect_cdp(url, *, timeout, suppress_origin, connection_type=CdpWire):
    target = urllib.parse.urlsplit(url)
    connection = socket.create_connection((target.hostname, target.port), timeout=timeout)
    key = base64.b64encode(os.urandom(16)).decode()
    assert suppress_origin
    try:
        request = (f'GET {target.path} HTTP/1.1\r\nHost: {target.netloc}\r\nUpgrade: websocket\r\n'
                   f'Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n')
        connection.sendall(request.encode())
        with connection.makefile('rb') as reader:
            status = reader.readline()
            headers = http.client.parse_headers(reader)
        if b' 101 ' not in status or headers.get('Sec-WebSocket-Accept') != websocket_accept(key):
            raise WebSocketException('CDP fixture handshake failed')
        return connection_type(connection, client=True)
    except BaseException:
        connection.close()
        raise


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


worker = load('remote_worker', APP / 'remote-worker.py')
websocket_stub = types.ModuleType('websocket')
websocket_stub.create_connection = connect_cdp
websocket_stub.WebSocketException = WebSocketException
websocket_stub.WebSocketTimeoutException = WebSocketTimeoutException
with mock.patch.dict(sys.modules, {'websocket': websocket_stub}):
    manager_module = load('remote_download_manager', APP / 'remote-download-manager.py')


class DownloadTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = pathlib.Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        cls.original_bridge = (TEMPLATE / 'bridge.py').read_text(encoding='utf-8')
        cls.original_js = (TEMPLATE / 'www/dual60-bridge.js').read_text(encoding='utf-8')
        cls.bridge_code = worker.patch_download_bridge(cls.original_bridge)
        cls.client_code = worker.patch_download_client(cls.original_js)
        cls.generated_bridge = folder / 'bridge.py'
        cls.generated_client = folder / 'dual60-bridge.js'
        cls.generated_bridge.write_text(cls.bridge_code, encoding='utf-8')
        cls.generated_client.write_text(cls.client_code, encoding='utf-8')
        # The generated HTTP routes run unchanged. Unrelated desktop services need X11.
        modules = {'websocket': websocket_stub,
                   'remote_download_manager': manager_module,
                   'file_chooser': types.SimpleNamespace(ChooserWatch=None),
                   'responsive_screen': types.SimpleNamespace(screen_size=lambda: (640, 400),
                                                              screen_capacity=lambda: (3840, 2160))}
        with mock.patch.dict(sys.modules, modules):
            root = "/home/selkies-dual60-check/dual60"
            cls.bridge = types.ModuleType('generated_bridge')
            exec(compile(cls.bridge_code.replace(root, folder.as_posix()), str(cls.generated_bridge), 'exec'),
                 cls.bridge.__dict__)

    def setUp(self):
        self.directory = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.events = queue.Queue()

    def manager(self, port=0, **kwargs):
        result = manager_module.DownloadManager(self.directory, port, self.events.put, **kwargs)
        self.addCleanup(result.stop)
        return result

    def start_bridge(self, manager):
        self.bridge.DOWNLOADS = manager
        server = self.enterContext(self.bridge.DownloadServer(('127.0.0.1', 0), self.bridge.Handler))
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        connection = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=5)
        self.addCleanup(connection.close)
        return connection

    def request(self, connection, method, path, headers=None):
        connection.request(method, path, headers={'Host': '127.0.0.1:14793', **(headers or {})})
        return connection.getresponse()

    def event(self, response):
        name = response.readline().decode().strip().removeprefix('event: ')
        payload = json.loads(response.readline().decode().removeprefix('data: '))
        self.assertEqual(response.readline(), b'\n')
        return name, payload

    def test_archive_patches_and_syntax(self):
        self.assertNotIn('download_socket', self.bridge_code)
        self.assertNotIn('raw=file.read_bytes()', self.bridge_code)
        self.assertNotIn("const downloadStore='remote-downloads:'", self.client_code)
        self.assertNotIn('response.blob()', self.client_code)
        self.assertNotIn('setInterval(downloads,700)', self.client_code)
        self.assertEqual(self.client_code.count('accountRemoteDownloads(api, toolbar, status);'), 1)
        with self.assertRaisesRegex(RuntimeError, '远程下载模板版本不符'):
            worker.patch_download_bridge(self.original_bridge.replace('def file_id(file):', 'def renamed(file):'))
        with self.assertRaisesRegex(RuntimeError, '远程下载模板版本不符'):
            worker.patch_download_client(self.original_js.replace('setInterval(downloads,700)', 'other()'))
        subprocess.run([sys.executable, '-m', 'py_compile', str(self.generated_bridge)], check=True)
        subprocess.run(['node', '--check', str(self.generated_client)], check=True)

    def test_preferences_preserve_existing_settings_without_idle_extension(self):
        profile = self.directory / 'profile'
        downloads = self.directory / 'downloads'
        prefs = profile / 'Default' / 'Preferences'
        prefs.parent.mkdir(parents=True)
        prefs.write_text(json.dumps({'extensions': {'ui': {'developer_mode': True}},
                                     'download': {'other': 'keep'}, 'intl': ['zh-CN']}))
        with mock.patch.object(worker.subprocess, 'run') as run:
            worker.configure_download_preferences(profile, downloads, None, 'worker')
            self.assertEqual(run.call_args.args[0], ['chown', '-R', 'worker:worker', str(profile)])
        self.assertEqual(json.loads(prefs.read_text()), {
            'extensions': {'ui': {'developer_mode': True}}, 'intl': ['zh-CN'], 'download': {
                'other': 'keep', 'default_directory': str(downloads), 'prompt_for_download': False,
                'directory_upgrade': True}})

    def test_cdp_reconnect_and_push_to_all_sse_subscribers(self):
        policies, replies = queue.Queue(), queue.Queue()
        close_errors = queue.Queue()
        name = '报告.xlsx'
        (self.directory / name).write_bytes(b'history')
        renamed = self.directory / '报告 (1).xlsx'

        def cdp(connection):
            policy = json.loads(connection.recv())
            policies.put(policy)
            connection.send(json.dumps({'id': policy['id'], 'result': {}}))
            if replies.get(timeout=5) == 'disconnect':
                return
            connection.send(json.dumps({'method': 'Browser.downloadWillBegin', 'params': {
                'guid': 'a', 'suggestedFilename': name}}))
            (self.directory / '报告 (1).xlsx.crdownload').write_bytes(b'x' * 1024)
            connection.send(json.dumps({'method': 'Browser.downloadProgress', 'params': {
                'guid': 'a', 'state': 'completed'}}))
            # Rename after CDP completion and let the bridge discover the collision suffix.
            time.sleep(0.1)
            (self.directory / '报告 (1).xlsx.crdownload').rename(renamed)
            replies.get(timeout=5)

        class CdpHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == '/json/version':
                    url = f'ws://127.0.0.1:{self.server.server_port}/devtools/browser/test'
                    body = json.dumps({'webSocketDebuggerUrl': url}).encode()
                    self.send_response(200)
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path != '/devtools/browser/test' or self.headers.get('Upgrade') != 'websocket':
                    self.send_error(404)
                    return
                self.send_response(101)
                self.send_header('Upgrade', 'websocket')
                self.send_header('Connection', 'Upgrade')
                self.send_header('Sec-WebSocket-Accept', websocket_accept(self.headers['Sec-WebSocket-Key']))
                self.end_headers()
                self.connection.settimeout(5)
                cdp(CdpWire(self.connection))

        class BrokenClose(CdpWire):
            errors = iter((TypeError, OSError))

            def close(self):
                super().close()
                error = next(self.errors, None)
                if error:
                    close_errors.put(error)
                    raise error('CDP close regression fixture')

        server = self.enterContext(http.server.ThreadingHTTPServer(('127.0.0.1', 0), CdpHandler))
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.enterContext(mock.patch.object(websocket_stub, 'create_connection',
                                          lambda url, **kwargs: connect_cdp(url, connection_type=BrokenClose, **kwargs)))
        manager = self.manager(server.server_port)
        manager.start()
        bridge = self.start_bridge(manager)
        stream = self.request(bridge, 'GET', '/downloads/events')
        self.addCleanup(stream.close)
        second = self.start_bridge(manager)
        second_stream = self.request(second, 'GET', '/downloads/events')
        self.addCleanup(second_stream.close)
        for response in (stream, second_stream):
            event, payload = self.event(response)
            self.assertEqual(event, 'init')
            self.assertEqual([(f['name'], f['seq'], f['preexisting']) for f in payload['files']], [(name, 0, True)])
        expected = {'id': 1, 'method': 'Browser.setDownloadBehavior', 'params': {
            'behavior': 'allow', 'downloadPath': str(self.directory), 'eventsEnabled': True}}
        for error in (TypeError, OSError):
            self.assertEqual(policies.get(timeout=5), expected)
            replies.put('disconnect')
            self.assertEqual(self.events.get(timeout=5)['action'], 'download-connection-error')
            self.assertIs(close_errors.get(timeout=5), error)
        self.assertEqual(policies.get(timeout=5), expected)
        self.assertTrue(manager.threads[1].is_alive())
        replies.put('download')
        for response in (stream, second_stream):
            event, payload = self.event(response)
            self.assertEqual(event, 'download-completed')
            file = payload['file']
            self.assertEqual((file['name'], file['seq'], file['preexisting']), (renamed.name, 1, False))
        self.assertEqual(len(manager.listing()['files']), 2)
        with manager.lock:
            self.assertIn(file['id'], manager.claimed)
        stream.close()
        second_stream.close()
        deadline = time.monotonic() + 3
        while manager.subscribers and time.monotonic() < deadline:
            time.sleep(0.025)
        self.assertFalse(manager.subscribers)
        manager.stop()
        replies.put('stop')
        for thread in manager.threads:
            thread.join(timeout=3)
            self.assertFalse(thread.is_alive())

    def test_get_range_head_and_traversal(self):
        data = bytes(range(256)) * 4097
        for name in ('资料.pdf', '数据.xlsx'):
            (self.directory / name).write_bytes(data)
        manager = self.manager()
        connection = self.start_bridge(manager)
        listing = self.request(connection, 'GET', '/downloads')
        for file in json.loads(listing.read())['files']:
            self.assertTrue(file['preexisting'])
            self.assertEqual(file['seq'], 0)
            url = '/download?id=' + file['id']
            response = self.request(connection, 'GET', url)
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader('Content-Type'), 'application/octet-stream')
            suffix = pathlib.Path(file['name']).suffix
            self.assertEqual(response.getheader('Content-Disposition'),
                             f'attachment; filename="download{suffix}"; filename*=UTF-8\'\'{urllib.parse.quote(file["name"])}')
            self.assertEqual(response.read(), data)
            self.assertEqual(self.events.get(timeout=2)['bytes'], len(data))
            response = self.request(connection, 'GET', url, {'Range': 'bytes=255-270'})
            self.assertEqual(response.status, 206)
            self.assertEqual(response.getheader('Content-Range'), f'bytes 255-270/{len(data)}')
            self.assertEqual(response.read(), data[255:271])
            self.assertEqual(self.events.get(timeout=2)['bytes'], 16)
            response = self.request(connection, 'HEAD', url, {'Range': 'bytes=-12'})
            self.assertEqual(response.status, 206)
            self.assertEqual(response.getheader('Content-Length'), '12')
            self.assertEqual(response.read(), b'')
            response = self.request(connection, 'HEAD', url)
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader('Content-Length'), str(len(data)))
            self.assertEqual(response.read(), b'')
            response = self.request(connection, 'GET', url, {'Range': f'bytes={len(data)}-'})
            self.assertEqual(response.status, 416)
            self.assertEqual(response.getheader('Content-Range'), f'bytes */{len(data)}')
            self.assertEqual(response.read(), b'')
        for path in ('/download?id=..%2Fsecret', '/download?id=C%3A%5Csecret', '/download?id=' + '0'*64):
            response = self.request(connection, 'GET', path)
            self.assertEqual(response.status, 404)
            self.assertEqual(response.read(), b'')

    def test_scan_uses_stable_size_and_ignores_temporary_files(self):
        manager = self.manager()
        subscriber, init = manager.subscribe()
        self.assertEqual(init['files'], [])
        temp = self.directory / '表格.csv.part'
        temp.write_bytes(b'incomplete')
        with mock.patch.object(manager_module.time, 'monotonic', return_value=100):
            self.assertEqual(manager.listing()['files'], [])
            name = self.directory / '表格.csv'
            name.write_bytes(b'a')
            self.assertEqual(manager.listing()['files'], [])
        with mock.patch.object(manager_module.time, 'monotonic', return_value=101):
            name.write_bytes(b'ab')
            self.assertEqual(manager.listing()['files'], [])
        with mock.patch.object(manager_module.time, 'monotonic', return_value=102):
            file, = manager.listing()['files']
            self.assertEqual((file['name'], file['seq'], file['size']), (name.name, 1, 2))
            self.assertEqual(subscriber.get_nowait(), file)
            self.assertEqual(manager.listing()['files'], [file])
            self.assertTrue(subscriber.empty())

    def test_cleanup_expired_and_capacity_oldest_first(self):
        now = time.time()
        for name, age in [('expired.pdf', 90000), ('old.xlsx', 1200), ('middle.csv', 900),
                          ('recent.pdf', 60), ('orphan.part', 90000), ('active.crdownload', 1)]:
            file = self.directory / name
            file.write_bytes(b'x' * 10)
            os.utime(file, (now-age, now-age))
        manager = self.manager(capacity=30)
        manager.cleanup(now)
        self.assertEqual({f.name for f in self.directory.iterdir()}, {'middle.csv', 'recent.pdf', 'active.crdownload'})
        self.assertEqual({f['name'] for f in manager.listing()['files']}, {'middle.csv', 'recent.pdf'})


if __name__ == '__main__':
    unittest.main(verbosity=2)
