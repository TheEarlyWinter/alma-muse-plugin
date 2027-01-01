// Embedded Python helper source so Alma's single-file plugin bundler
// (AppData/Roaming/alma/plugin-cache/<hash>.mjs) never loses the helper script.
export const MUSE_GATEWAY_HELPER_PY = String.raw`"""One JSON request on stdin, one sanitized JSON reply on stdout."""

import base64
import contextlib
import io
import json
import sys


ROOT = 'workspace/your_files/alma_uploads/'
CHUNK_BYTES = 196608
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
    # muse-cli 0.3.41 unwraps result in call_json; accept the wire envelope too.
    result = reply.get('result', reply)
    return result if isinstance(result, dict) else {}


def upload(gw, path, data, size):
    total = 0
    # Even an empty file needs one create/truncate request.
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
            return failure('gateway')
        total += written
    return {'ok': True, 'path': path, 'bytes_written': total}


def run(request):
    op = request.get('op')
    if op == 'upload':
        path = request.get('path', '')
        size = request.get('chunk_bytes', CHUNK_BYTES)
        if (not isinstance(path, str) or not path.startswith(ROOT) or '..' in path
                or '\\' in path or not path.isprintable() or any(p in ('', '.') for p in path.split('/'))
                or type(size) is not int or size <= 0):
            return failure('internal')
        data = base64.b64decode(request['data_base64'], validate=True)
    elif op == 'cancel':
        sid = request.get('session_id')
        if sid is not None and not isinstance(sid, str):
            return failure('internal')
    else:
        return failure('internal')

    from muse_cli import cli
    try:
        gw = cli.connect(cli.load_config())
        try:
            if op == 'upload':
                return upload(gw, path, data, size)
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
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            response = run(json.loads(sys.stdin.read().lstrip('\ufeff')))
            output = json.dumps(response)
    except Exception:
        output = json.dumps(failure('internal'))
    print(output, flush=True)


if __name__ == '__main__':
    main()
`
