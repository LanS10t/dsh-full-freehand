"""Materialize only the upstream modules used by the DSH bridge, directly from Git objects."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

PIN = '3a712af82a5a0f3f7097563b7dceae0489e2ed9e'
ROOT = Path(__file__).resolve().parents[1]
FILES = ['LICENSE', 'THIRD_PARTY_NOTICES.md'] + [
    'src/freehand/' + name for name in [
        '__init__.py', 'modelmetadata.py', 'model-metadata.json', 'session.py', 'mcp.py', 'prompt.md',
        *('runtime/' + f + '.py' for f in ('__init__', 'agent', 'auth', 'calltrace', 'compaction', 'imagefiles',
                                          'progress', 'providers', 'pylaunch', 'shellenv', 'wsclient')),
    ]
]


def vendor(checkout):
    hashes = {}
    for source in FILES:
        data = subprocess.check_output(['git', '-C', checkout, 'show', f'{PIN}:{source}'])
        dest = ROOT / 'vendor' / source.removeprefix('src/')
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        hashes[source] = hashlib.sha256(data).hexdigest()
    lock = dict(repository='https://github.com/microsoft/FreeHand', commit=PIN, package='freehand-ai',
                version='0.1.5', release='50ffa8842478ff61982d1b2b543fe8486412566c', sha256=hashes)
    (ROOT / 'upstream.lock.json').write_bytes((json.dumps(lock, indent=2) + '\n').encode())


if __name__ == '__main__':
    vendor(sys.argv[1])
