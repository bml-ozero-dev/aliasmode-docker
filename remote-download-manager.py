"""Track completed downloads and serve them from a dedicated Chrome worker."""
import hashlib
import json
import os
import pathlib
import queue
import re
import select
import stat
import threading
import time
import urllib.parse
import urllib.request
import uuid

import websocket


TEMP_SUFFIXES = ('.crdownload', '.tmp', '.part')
CHUNK_SIZE = 256 * 1024


def file_key(state):
    return state.st_dev, state.st_ino, state.st_mtime_ns, state.st_size


class DownloadManager:
    def __init__(self, directory, cdp_port, log, *, retention=86400, capacity=2 * 1024**3,
                 protection=300):
        self.directory = pathlib.Path(directory).absolute()
        self.cdp_port = cdp_port
        self.log = log
        self.retention = retention
        self.capacity = capacity
        self.protection = protection
        self.lock = threading.Lock()
        self.stopped = threading.Event()
        self.epoch = uuid.uuid4().hex
        self.seq = 0
        self.records = {}
        self.observed = {}
        self.downloads = {}
        self.claimed = set()
        self.subscribers = set()
        self.next_cleanup = 0
        for name, state in self._files().items():
            self._register(name, state, preexisting=True)

    def start(self):
        self.threads = [threading.Thread(target=target, daemon=True)
                        for target in (self._watch_directory, self._watch_cdp)]
        for thread in self.threads:
            thread.start()

    def stop(self):
        self.stopped.set()

    def _files(self, include_temporary=False):
        files = {}
        if not stat.S_ISDIR(self.directory.lstat().st_mode):
            raise OSError('Download directory is no longer a directory')
        for path in self.directory.iterdir():
            if not include_temporary and path.name.lower().endswith(TEMP_SUFFIXES):
                continue
            try:
                state = path.lstat()
            except FileNotFoundError:
                continue
            if stat.S_ISREG(state.st_mode):
                files[path.name] = state
        return files

    def _register(self, name, state, preexisting=False):
        key = file_key(state)
        record = self.records.get(name)
        if record and record[0] == key:
            return record[1]['id']
        identity = hashlib.sha256(os.fsencode(name) + repr(key).encode()).hexdigest()
        if not preexisting:
            self.seq += 1
        file = {'id': identity, 'name': name, 'size': state.st_size,
                'completedAt': int((state.st_mtime if preexisting else time.time()) * 1000),
                'preexisting': preexisting, 'seq': 0 if preexisting else self.seq}
        self.records[name] = (key, file)
        if not preexisting:
            for subscriber in tuple(self.subscribers):
                try:
                    subscriber.put_nowait(file)
                except queue.Full:
                    # Reconnect with a fresh snapshot if the client falls behind.
                    self.subscribers.discard(subscriber)
        return identity

    def _resolve_completed(self, files, now):
        for guid, download in list(self.downloads.items()):
            if download['state'] != 'completed':
                continue
            suggested = pathlib.Path(download['name']).name
            stem, suffix = os.path.splitext(suggested)
            duplicate = re.compile(re.escape(stem) + r' \(\d+\)' + re.escape(suffix))
            path = pathlib.Path(download['path'])
            exact_path = path.name if path.parent == self.directory else None
            names = sorted(files, key=lambda name: (name != exact_path, name != suggested,
                                                    -files[name].st_mtime_ns))
            for name in names:
                if exact_path and name != exact_path:
                    continue
                if not exact_path and name != suggested and not duplicate.fullmatch(name):
                    continue
                state = files[name]
                if download['before'].get(name) == file_key(state):
                    continue
                record = self.records.get(name)
                if record and record[0] == file_key(state) and record[1]['id'] in self.claimed:
                    continue
                self.claimed.add(self._register(name, state))
                del self.downloads[guid]
                break
            else:
                if now >= download['deadline']:
                    del self.downloads[guid]

    def _scan(self):
        # Serializing scans keeps the CDP and filesystem paths from publishing twice.
        now = time.monotonic()
        files = self._files()
        self._resolve_completed(files, now)
        for name, (key, _) in list(self.records.items()):
            if name not in files or file_key(files[name]) != key:
                del self.records[name]
        for name in list(self.observed):
            if name not in files or name in self.records:
                del self.observed[name]
        for name, state in files.items():
            if name in self.records:
                continue
            key = file_key(state)
            old_key, first_seen = self.observed.get(name, (None, now))
            if key != old_key:
                self.observed[name] = (key, now)
            elif now - first_seen >= 0.75:
                self._register(name, state)
                del self.observed[name]
        self.claimed.intersection_update(file['id'] for _, file in self.records.values())

    def _snapshot(self):
        files = [file for _, file in self.records.values()]
        return {'epoch': self.epoch, 'files': sorted(files, key=lambda file: (file['seq'], file['completedAt']))}

    def listing(self):
        with self.lock:
            self._scan()
            return self._snapshot()

    def subscribe(self):
        with self.lock:
            self._scan()
            subscriber = queue.Queue(maxsize=256)
            self.subscribers.add(subscriber)
            return subscriber, self._snapshot()

    def unsubscribe(self, subscriber):
        with self.lock:
            self.subscribers.discard(subscriber)

    def cleanup(self, now=None):
        now = time.time() if now is None else now
        with self.lock:
            files = self._files(include_temporary=True)
            total = sum(state.st_size for state in files.values())
            for name, state in sorted(files.items(), key=lambda item: item[1].st_mtime):
                age = now - state.st_mtime
                temporary = name.lower().endswith(TEMP_SUFFIXES)
                if age < self.protection or name in self.observed:
                    continue
                if temporary and (age < self.retention or self.downloads):
                    continue
                completed = self.records.get(name)
                if completed and now - completed[1]['completedAt'] / 1000 < self.protection:
                    continue
                if age < self.retention and total <= self.capacity:
                    continue
                path = self.directory / name
                try:
                    if file_key(path.lstat()) != file_key(state):
                        continue
                    path.unlink()
                except FileNotFoundError:
                    pass
                except OSError as error:
                    self.log({'action': 'download-cleanup-error', 'detail': str(error)})
                    continue
                total -= state.st_size
                self.records.pop(name, None)
                self.observed.pop(name, None)

    def _watch_directory(self):
        while not self.stopped.is_set():
            try:
                with self.lock:
                    self._scan()
                now = time.monotonic()
                if now >= self.next_cleanup:
                    self.cleanup()
                    self.next_cleanup = now + 60
            except OSError as error:
                self.log({'action': 'download-scan-error', 'detail': str(error)})
            self.stopped.wait(0.25)

    def _cdp_event(self, message):
        method = message.get('method')
        if method not in ('Browser.downloadWillBegin', 'Browser.downloadProgress'):
            return
        params = message['params']
        guid = params['guid']
        with self.lock:
            if method == 'Browser.downloadWillBegin':
                self.downloads[guid] = {'name': params['suggestedFilename'], 'state': 'inProgress',
                                        'before': {name: file_key(state) for name, state in self._files().items()}}
                return
            download = self.downloads.get(guid)
            if not download:
                return
            state = params['state']
            if state == 'canceled':
                del self.downloads[guid]
            elif state == 'completed':
                download.update(state=state, path=params.get('filePath') or '', deadline=time.monotonic() + 2)
                self._scan()

    def _watch_cdp(self):
        while not self.stopped.is_set():
            connection = None
            try:
                endpoint = f'http://127.0.0.1:{self.cdp_port}/json/version'
                with urllib.request.urlopen(endpoint, timeout=5) as response:
                    url = json.load(response)['webSocketDebuggerUrl']
                connection = websocket.create_connection(url, timeout=5, suppress_origin=True)
                connection.send(json.dumps({'id': 1, 'method': 'Browser.setDownloadBehavior', 'params': {
                    'behavior': 'allow', 'downloadPath': str(self.directory), 'eventsEnabled': True}}))
                connection.settimeout(1)
                ack_deadline = time.monotonic() + 5
                while not self.stopped.is_set():
                    if ack_deadline and time.monotonic() >= ack_deadline:
                        raise RuntimeError('Browser.setDownloadBehavior timed out')
                    try:
                        raw = connection.recv()
                    except websocket.WebSocketTimeoutException:
                        continue
                    if not raw:
                        raise ConnectionError('CDP connection closed')
                    message = json.loads(raw)
                    if message.get('id') == 1:
                        if 'error' in message:
                            raise RuntimeError(str(message['error']))
                        ack_deadline = None
                    else:
                        self._cdp_event(message)
            except (OSError, websocket.WebSocketException, ValueError, KeyError, RuntimeError) as error:
                if not self.stopped.is_set():
                    self.log({'action': 'download-connection-error', 'detail': str(error)})
            finally:
                if connection:
                    try:
                        connection.close()
                    except Exception:
                        pass
                with self.lock:
                    self.downloads = {guid: download for guid, download in self.downloads.items()
                                      if download['state'] == 'completed'}
            self.stopped.wait(1.5)

    def serve_events(self, handler):
        subscriber, snapshot = self.subscribe()

        def send(event, data):
            payload = json.dumps(data, ensure_ascii=True, separators=(',', ':'))
            handler.wfile.write(f'event: {event}\ndata: {payload}\n\n'.encode())
            handler.wfile.flush()

        try:
            handler.send_response(200)
            handler.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            handler.send_header('Cache-Control', 'no-store')
            handler.send_header('X-Accel-Buffering', 'no')
            handler.send_header('Connection', 'close')
            if handler.headers.get('Origin') == handler.download_origin:
                handler.send_header('Access-Control-Allow-Origin', handler.download_origin)
                handler.send_header('Vary', 'Origin')
            handler.end_headers()
            send('init', snapshot)
            keepalive = time.monotonic() + 15
            while not self.stopped.is_set():
                with self.lock:
                    if subscriber not in self.subscribers:
                        break
                # The request has no body. Readability here means EOF or an unexpected request.
                if select.select([handler.connection], [], [], 0)[0]:
                    break
                try:
                    file = subscriber.get(timeout=1)
                except queue.Empty:
                    if time.monotonic() >= keepalive:
                        handler.wfile.write(b': keepalive\n\n')
                        handler.wfile.flush()
                        keepalive = time.monotonic() + 15
                else:
                    send('download-completed', {'epoch': self.epoch, 'file': file})
                    keepalive = time.monotonic() + 15
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            self.unsubscribe(subscriber)

    def _open(self, identity):
        if not re.fullmatch(r'[a-f0-9]{64}', identity):
            return None
        with self.lock:
            record = next(((name, key, file) for name, (key, file) in self.records.items()
                           if file['id'] == identity), None)
            if not record:
                return None
            name, key, file = record
            path = self.directory / name
            try:
                flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
                flags |= getattr(os, 'O_BINARY', 0)
                if os.open in os.supports_dir_fd:
                    directory_fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                    try:
                        with_fd = os.fdopen(os.open(name, flags, dir_fd=directory_fd), 'rb')
                    finally:
                        os.close(directory_fd)
                else:
                    if not stat.S_ISDIR(self.directory.lstat().st_mode) or path.is_symlink():
                        return None
                    with_fd = os.fdopen(os.open(path, flags), 'rb')
            except OSError:
                return None
            state = os.fstat(with_fd.fileno())
            if stat.S_ISREG(state.st_mode) and file_key(state) == key:
                return with_fd, file
            with_fd.close()
            return None

    def serve_file(self, handler, identity, head=False):
        try:
            opened = self._open(identity)
            if not opened:
                handler.headers_for(404, 'text/plain; charset=utf-8', 0)
                handler.end_headers()
                return
            source, file = opened
            with source:
                size = file['size']
                start, end, partial = 0, size - 1, False
                header = handler.headers.get('Range')
                if header is not None:
                    try:
                        match = re.fullmatch(r'bytes=(\d*)-(\d*)', header.strip(), re.ASCII)
                        if not match or not size:
                            raise ValueError('Invalid range')
                        first, last = match.groups()
                        if first:
                            start = int(first)
                            end = min(int(last), end) if last else end
                        else:
                            start = max(0, size - int(last))
                        if start > end:
                            raise ValueError('Unsatisfiable range')
                    except ValueError:
                        handler.headers_for(416, 'application/octet-stream', 0)
                        handler.send_header('Accept-Ranges', 'bytes')
                        handler.send_header('Content-Range', f'bytes */{size}')
                        handler.end_headers()
                        return
                    partial = True
                remaining = end - start + 1
                handler.headers_for(206 if partial else 200, 'application/octet-stream', remaining)
                handler.send_header('Accept-Ranges', 'bytes')
                if partial:
                    handler.send_header('Content-Range', f'bytes {start}-{end}/{size}')
                stem, suffix = os.path.splitext(file['name'])
                fallback = re.sub(r'[^A-Za-z0-9._ -]', '_', stem).strip(' ._') or 'download'
                fallback += re.sub(r'[^A-Za-z0-9.]', '_', suffix)
                encoded = urllib.parse.quote_from_bytes(os.fsencode(file['name']), safe='')
                handler.send_header('Content-Disposition', f'attachment; filename="{fallback}"; filename*=UTF-8\'\'{encoded}')
                handler.end_headers()
                if head:
                    return
                source.seek(start)
                sent = 0
                while remaining:
                    chunk = source.read(min(CHUNK_SIZE, remaining))
                    if not chunk:
                        break
                    handler.wfile.write(chunk)
                    sent += len(chunk)
                    remaining -= len(chunk)
                if not remaining:
                    self.log({'action': 'download-to-client', 'name': file['name'], 'bytes': sent})
        except (BrokenPipeError, ConnectionResetError):
            pass
