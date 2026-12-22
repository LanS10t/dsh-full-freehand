"""Verify the pinned tree and derive DSH's declaration from FreeHand's own tool_specs."""
import hashlib
import json
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'scripts'))
from vendor import original
lock = json.loads((root / 'upstream.lock.json').read_bytes())
for name, digest in lock['sha256'].items():
    data = (root / 'vendor' / name.removeprefix('src/')).read_bytes()
    if hashlib.sha256(original(name, data)).hexdigest() != digest:
        raise SystemExit('Modified upstream file: ' + name)

sys.path.insert(0, str(root / 'vendor'))
from freehand.runtime.agent import tool_specs

(root / 'src').mkdir(exist_ok=True)
(root / 'dist').mkdir(exist_ok=True)
spec, = tool_specs('{account}')
spec.pop('type')
(root / 'src/bash.json').write_bytes((json.dumps(spec, indent=2, ensure_ascii=False) + '\n').encode())
print(f"{len(lock['sha256'])} files verified: {lock['commit']}")
