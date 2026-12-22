"""Run a pinned, unmodified Microsoft Agent against local synthetic inputs (no DSH adapter)."""
import hashlib
import json
import os
from pathlib import Path
import sys

base = Path(__file__).resolve().parents[1]
source = Path(sys.argv[1]) if len(sys.argv) > 1 else base / 'vendor'
sys.path.insert(0, str(base / 'scripts'))
from vendor import original
lock = json.loads((base / 'upstream.lock.json').read_bytes())
for name, sha in lock['sha256'].items():
    if name.startswith('src/'):
        path = source / name[4:]
        data = path.read_bytes()
        assert hashlib.sha256(original(name, data) if source == base / 'vendor' else data).hexdigest() == sha, name
sys.path.insert(0, str(source))
from freehand import session
from freehand.runtime.agent import Agent

req = json.load(sys.stdin)
assert req['config']['api_base'].startswith('http://127.0.0.1:')
if os.name == 'nt':
    # Auth.home's chmod check has no Windows equivalent. No production home or login is consulted.
    session.auth.home = lambda: Path(os.environ['FREEHAND_HOME'])
root = session.create(Path.cwd(), interactive=req['mode'] != 'headless', overrides=req['config'],
                      project=False, web=req['mode'] == 'web')
ref = Agent(root)
ref.log_to_stderr = False
ref.start()
ref.steerable = req['mode'] != 'headless'
if req.get('steer'):
    def steer_once(kind, data):
        if kind == 'response.created':
            ref.stream_listener = None
            ref.queue_message(req['steer'])
    ref.stream_listener = steer_once
results = []
for i, text in enumerate(req['inputs']):
    if req.get('fork') and i == 1:
        root = session.fork(root)
        ref = Agent(root)
        ref.log_to_stderr = False
        ref.start()
    if not i:
        text = session.context_block(Path.cwd(), project=False) + text
    if req['mode'] == 'headless':
        (root / 'task.md').write_bytes(text.encode())
        ref.run()
        results.append([ref.meta['status'], ref.meta['finish_summary']])
    else:
        results.append(ref.submit(text))
print(json.dumps(dict(results=results, root=str(root), meta=ref.meta, items=ref.items)))
