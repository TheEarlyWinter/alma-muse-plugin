// Embedded Python helper source so Alma's single-file plugin bundler
// (AppData/Roaming/alma/plugin-cache/<hash>.mjs) never loses the helper script.
export const MUSE_GATEWAY_HELPER_PY = String.raw`"""One JSON request on stdin. Watch emits NDJSON deltas before the final reply."""

import base64
import contextlib
import io
import json
import sys


ROOT = 'workspace/your_files/alma_uploads/'
# muse-cli sends each request in one unchunked Noise frame (<= 65,535 B ciphertext / 65,519 B plaintext).
# 45 KiB raw -> 61,440 B base64, leaving > 3 KiB headroom for JSON, protobuf headers and the AEAD tag.
CHUNK_BYTES = 46080
ERRORS = {
    'auth': 'Muse authentication required',
    'gateway': 'Muse gateway request failed',
    'timeout': 'Muse gateway request timed out',
    'internal': 'Invalid request or unavailable Muse helper',
}


def failure(kind):
    # Never forward exception text, gateway payloads, cookies or CLI diagnostics.
    return {'ok': False, 'error': {'kind': kind, 'message': ERRORS[kind]}}


def call(gw, method, body):
    reply = gw.call_json(method, body=body)
    if not isinstance(reply, dict) or reply.get('ok') is False:
        return {}
    # muse-cli 0.3.44 unwraps result in call_json; accept the wire envelope too.
    result = reply.get('result', reply)
    return result if isinstance(result, dict) else {}


def cleanup_partial(gw, path):
    try:
        call(gw, 'fs.delete', {'path': path, 'recursive': False})
    except Exception:
        pass


def upload(gw, path, data, size, cli=None):
    total = 0
    created = False
    # Even an empty file needs one create/truncate request.
    try:
        for offset in range(0, max(len(data), 1), size):
            chunk = data[offset:offset + size]
            first = offset == 0
            result = call(gw, 'fs.write', {
                'path': path, 'overwrite': first, 'append': not first, 'create_parent': first,
                'data_base64': base64.b64encode(chunk).decode('ascii'),
            })
            written = result.get('bytes_written')
            if (type(written) is not int or written != len(chunk)
                    or result.get('path') not in (path, '/' + path)):
                if created:
                    cleanup_partial(gw, path)
                return failure('gateway')
            created = True
            total += written
    except Exception as exc:
        auth = cli is not None and (isinstance(exc, cli.AuthError) or getattr(exc, 'status', None) in (401, 403))
        timed_out = isinstance(exc, TimeoutError) or (cli is not None and cli.is_timeout(exc))
        if created and not auth and not timed_out:
            cleanup_partial(gw, path)
        raise
    return {'ok': True, 'path': path, 'bytes_written': total}


def watch(gw, sid, output):
    body = {'capabilities': ['chat_cancel', 'delta_stream']}
    if sid:
        body['session_id'] = sid
    active = {}
    subscribed = None

    def receive(line):
        nonlocal subscribed
        event = json.loads(line)
        p = event.get('payload')
        if not isinstance(p, dict):
            return
        if event.get('type') == 'res' and p.get('subscribed'):
            if bool(p.get('is_thread')) == bool(sid) and (not sid or p.get('session_id') == sid):
                subscribed = p.get('session_id')
                if subscribed:
                    print(json.dumps({'event': 'ready', 'session_id': sid}), file=output, flush=True)
            return
        if not subscribed or p.get('session_id') != subscribed:
            return
        kind, mid = event.get('event'), p.get('message_id')
        if not isinstance(mid, str) or not mid or p.get('reply_to_message_id') == mid:
            return
        if kind == 'delta.message_start' and len(active) < 8:
            active.setdefault(mid, 0)
        elif kind == 'delta.message_done':
            active.pop(mid, None)
        elif kind == 'delta.text_append' and mid in active and isinstance(p.get('text'), str):
            active[mid] += len(p['text'])
            if active[mid] > 65536:
                active.pop(mid)
                return
            print(json.dumps({'event': 'append', 'id': mid, 'session_id': sid,
                              'text': p['text']}, ensure_ascii=False), file=output, flush=True)

    gw.subscribe_raw('chat.subscribe', body=body, max_records=12000, idle_timeout=45,
                     overall_timeout=180, on_record=receive)
    return {'ok': True}


def run(request, output=None):
    op = request.get('op')
    if op == 'upload':
        path = request.get('path', '')
        size = request.get('chunk_bytes', CHUNK_BYTES)
        if (not isinstance(path, str) or not path.startswith(ROOT) or '..' in path
                or '\\' in path or not path.isprintable() or any(p in ('', '.') for p in path.split('/'))
                or type(size) is not int or size <= 0 or size > CHUNK_BYTES):
            return failure('internal')
        data = base64.b64decode(request['data_base64'], validate=True)
    elif op in ('cancel', 'watch'):
        sid = request.get('session_id')
        if sid is not None and not isinstance(sid, str):
            return failure('internal')
    else:
        return failure('internal')

    from muse_cli import cli
    try:
        gw = cli.connect(cli.load_config())
        try:
            if op == 'watch':
                return watch(gw, sid, output)
            if op == 'upload':
                return upload(gw, path, data, size, cli)
            result = call(gw, 'chat.cancel', {'session_id': sid} if sid else {})
            if not isinstance(result.get('cancelled'), bool):
                return failure('gateway')
            return {'ok': True, 'cancelled': result['cancelled'], 'message_id': result.get('message_id')}
        finally:
            gw.close()
    except Exception as exc:
        if isinstance(exc, cli.AuthError) or getattr(exc, 'status', None) in (401, 403):
            return failure('auth')
        if isinstance(exc, TimeoutError) or cli.is_timeout(exc):
            return failure('timeout')
        if isinstance(exc, cli.GatewayError):
            return failure('gateway')
        return failure('internal')


def main():
    stream = sys.stdout
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            response = run(json.loads(sys.stdin.read().lstrip('\ufeff')), stream)
            output = json.dumps(response)
    except Exception:
        output = json.dumps(failure('internal'))
    print(output, flush=True)


if __name__ == '__main__':
    main()
`
