"""One Microsoft Agent per DSH turn. Only the host can execute tools or supply credentials."""
import base64
import json
import re
import subprocess
from pathlib import Path
import queue
import sys
import threading

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'vendor'))
from freehand import session
from freehand.runtime import agent, imagefiles, providers


# Chat merges request_extra into the finished HTTP body. Only the runtime may
# supply the conversation and callable surface, including legacy function fields.
RESERVED_FIELDS = {
    'model', 'messages', 'input', 'prompt', 'system', 'developer', 'instructions', 'conversation',
    'previous_response_id', 'tools', 'tool_choice', 'functions', 'function_call', 'tool_resources',
    'mcp_servers', 'skills', 'plugins', 'web_search_options',
}

# A separate stdin reader can interrupt a blocked model request or a pending tool.
messages = queue.Queue()


def send(kind, **data):
    sys.stdout.buffer.write(json.dumps(dict(kind=kind, **data), ensure_ascii=True).encode() + b'\n')
    sys.stdout.buffer.flush()


class SteeringText(str):
    """Carry inbox identity through FreeHand's websocket continuation without changing wire text."""
    message_id: str


def receive(runtime):
    while line := sys.stdin.buffer.readline():
        data = json.loads(line)
        if data['kind'] == 'cancel':
            break
        if data['kind'] == 'steer':
            # DSH owns the queue (including edits and fallback). Only the actual
            # Responses transport can consume its text, not an HTTP retry.
            steer = runtime._steer
            if steer is not None:
                text = SteeringText(data['text'])
                text.message_id = data['id']
                steer(text)
            continue
        messages.put(data)
    runtime.cancel()
    messages.put(None)


class HostCommand:
    """Adapt DSH completion to Agent._wait_command. Only DSH owns the deadline and termination."""
    result = None

    def wait(self, timeout=None):
        if self.result is None:
            try:
                self.result = messages.get(timeout=timeout)
            except queue.Empty:
                raise subprocess.TimeoutExpired('bash', timeout) from None
            if self.result is None:
                raise agent.Cancelled()
        return 0

    def poll(self):
        return 0 if self.result is not None or not messages.empty() else None


class HostAgent(agent.Agent):
    def exchange(self, kind, **data):
        self._check_cancel()
        send(kind, **data)
        reply = messages.get()
        if kind == 'bash' and reply and reply['kind'] == 'started':
            command = HostCommand()
            try:
                self._wait_command(command, reply['timeout'])
            except subprocess.TimeoutExpired:
                # The executor is already killing the process. Await the authoritative tool result.
                command.wait()
            reply = command.result
        if reply is None:
            raise agent.Cancelled()
        if reply['kind'] != kind:
            raise RuntimeError('unexpected DSH response')
        if reply.get('error'):
            raise RuntimeError(reply['error'])
        return reply

    def credentials(self, force_refresh=False):
        # DSH owns all provider authorization. Direct transport is limited to
        # explicitly selected, credential-free loopback endpoints.
        return None, 'dsh' if self.native_adapter else 'none'

    @property
    def tools(self):
        return super().tools if self.host_tools is None else self.host_tools

    def tool_host(self, name, args, call_id):
        if not any(spec['name'] == name for spec in self.host_tools):
            return f'unknown tool {name}'
        response = self.exchange('tool', name=name, args=args, callId=call_id)
        self.tool_cut = True
        self.journal('tool_result', tool=name, chars=len(response['text']))
        for item in response.get('queued', []):
            self.queue_message(item['text'], item['images'])
        if response.get('images'):
            return [{'type': 'input_text', 'text': response['text']}, *response['images']]
        return response['text']

    def fallback_http(self, detail):
        super().fallback_http(detail)
        send('fallback')

    def steered(self, texts):
        super().steered(texts)
        # FreeHand calls this only after a continuation has actually consumed input.
        send('consumed', ids=[t.message_id for t in texts if isinstance(t, SteeringText)])

    def relay(self, kind, data):
        if kind == 'response.created' and self._steer is not None:
            send('steerable')
        elif kind == 'response.output_text.delta':
            send('delta', text=data['delta'])

    def load_prompt(self):
        super().load_prompt()
        self.prompt = self.prompt.replace(str(self.h / 'transcript.json'), self.visible)

    def save_transcript(self, good=True):
        super().save_transcript(good)
        if not self._cancel.is_set() and not getattr(self, 'interrupting', False):
            raw = (self.h / 'transcript.json').read_bytes()
            if self.exchange('publish', text=raw.decode()).get('written'):
                agent.write_json(self.state_dir / 'projection.json', {'sha': agent.sha(raw), 'file': self.visible})

    def load_transcript_if_edited(self, when='before the call'):
        # A cancelled turn can checkpoint privately after DSH has revoked its signal.
        # Never interpret its unchanged, older workspace mirror as a new user edit.
        last = agent.read_json(self.state_dir / 'projection.json', {})
        if last.get('file') == self.visible:
            edited = self.exchange('read').get('text')
            if edited is not None and agent.sha(edited.encode()) != last['sha']:
                (self.h / 'transcript.json').write_bytes(edited.encode())
        super().load_transcript_if_edited(when)

    def interrupted(self):
        # Agent.interrupted clears its cancel flag before saving. The DSH pipe is already closed.
        self.interrupting = True
        super().interrupted()
        agent.write_json(self.state_dir / 'pending.json', self.notes)

    def save_meta(self):
        super().save_meta()
        # Only publish a cut once every call in the group has a durable result.
        # A queued steer is not yet part of the native history at this point.
        if getattr(self, 'tool_cut', False):
            self.tool_cut = False
            if not self._cancel.is_set() and not getattr(self, 'interrupting', False) and not self._inbox:
                self.exchange('checkpoint')

    def account(self, resp, **kwargs):
        super().account(resp, **kwargs)
        self.usage()

    def usage(self):
        keys = ('input_tokens', 'output_tokens', 'cached_tokens', 'cache_write_tokens', 'reasoning_tokens')
        send('usage', totals={k: self.meta[k] for k in keys})

    def journal(self, kind, **fields):
        super().journal(kind, **fields)
        if kind == 'assistant':
            send('assistant', text=fields['text'])

    def tool_bash(self, args, k):
        timeout = int(float(args['timeout_s'] if args.get('timeout_s') is not None else self.cfg.get('bash_timeout_s') or 120))
        if not 1 <= timeout <= 86400:
            return f'bash: timeout_s must be between 1 and 86400 seconds, got {timeout}; the command was not run'
        ids = self.provider.open_calls(self.items)
        response = self.exchange('bash', args=args, callId=ids[0] if ids else None, timeout=timeout,
                                 output=self.out_path(k).name, limit=int(self.cfg.get('tool_output_max_chars') or 40000))
        # Only the post-policy DSH result is allowed back into FreeHand's conversation.
        result = response['text']
        self.tool_cut = True
        if stats := response.get('stats'):
            self.meta['bash_calls'] += 1
            self.journal('tool_result', tool='bash', **stats)
        else:
            self.journal('tool_error', tool='bash', error=result[:3000])
        for item in response.get('queued', []):
            self.queue_message(item['text'], item['images'])
        return result


def restore_seed(runtime, seed, cfg, req):
    """Restore the native cut, then append only DSH's remaining visible tail."""
    snapshot = seed.get('snapshot')
    items = []
    if snapshot:
        runtime.meta.update(snapshot['meta'], status='idle', finish_summary=None)
        items = snapshot['items']
        cfg = {**cfg, 'provider': snapshot['provider'], 'model': snapshot['model']}
        # The parent may already have changed providers or advanced several turns.
        # Resolve only content-addressed image data named by this exact cut.
        owner = snapshot['owner']
        if not re.fullmatch('[a-f0-9]{64}', owner):
            raise ValueError('invalid checkpoint owner')
        folder = runtime.h.parent / owner / imagefiles.DIRECTORY
        for digest in set(re.findall(r'freehand-image:([a-f0-9]{64})', json.dumps(items))):
            source = folder / digest
            if source.is_symlink() or folder.is_symlink():
                raise ValueError('invalid image checkpoint')
            data = imagefiles._read(source, imagefiles.MAX_BYTES)
            if agent.sha(data) != digest:
                raise ValueError('image checkpoint changed')
            imagefiles._store(runtime.h, data)
    tail = []
    for msg in seed['tail']:
        if msg['role'] == 'user':
            text = msg['text']
            if not items and not tail:
                text = session.context_block(Path(req['cwd']), project=req['trusted'], mcp_names=[]) + text
            tail.append(agent.user_message([{'type': 'input_text', 'text': text}, *msg['images']]))
        elif msg['role'] == 'tool':
            tail.append({'type': 'function_call_output', 'call_id': msg['callId'], 'output': msg['text']})
        else:
            for block in msg['content']:
                if block['type'] == 'text':
                    tail.append({'type': 'message', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': block['text']}]})
                else:
                    tail.append({'type': 'function_call', 'call_id': block['id'], 'name': block['name'], 'arguments': block['arguments']})
    runtime.items = items + providers.convert(tail, providers.RESPONSES, cfg['provider'])
    runtime.provider = providers.get(cfg['provider'])
    runtime.cfg = {**agent.DEFAULT_CONFIG, **cfg}
    runtime.repair_tool_pairs()
    agent.write_json(runtime.h / 'config.json', cfg)
    agent.Agent.save_transcript(runtime)
    runtime.save_meta()
    for name in ('pending.json', 'projection.json', 'anchor.json'):
        (runtime.state_dir / name).unlink(missing_ok=True)


class AdapterResponses(providers.Responses):
    """Use the native Responses history grammar but keep authentication and wire I/O in DSH."""
    def send(self, runtime, token, kind):
        items = imagefiles.outgoing(runtime, self.name)
        runtime.sending({'input': items, 'instructions': runtime.prompt, 'tools': runtime.tools}, 'input')
        packet = runtime.exchange('adapter', items=items, prompt=runtime.prompt, tools=runtime.tools,
                                  limit=runtime.cfg.get('max_output_tokens'), summary=runtime._compacting)
        if failure := packet.get('failure'):
            code = failure.get('code')
            status = failure.get('status') or {'CONTEXT_LENGTH': 400, 'RATE_LIMIT': 429}.get(code, 400)
            raise providers.HTTPStatusError(status, json.dumps({'error': failure}))
        return packet['response']


def drive(req, runtime):
    root = runtime.h
    cwd = Path(req['cwd'])
    # Isolate Home even on Windows, where upstream's POSIX permission check uses os.getuid().
    session.auth.home = lambda: root.parent.parent
    # This per-turn process owns a DSH state directory, not a personal FreeHand
    # profile. Keep upstream context formatting and opt-in project rules, but
    # never discover instructions in state or scan skill roots (including forks).
    session.user_file = lambda: None
    session.skill_dirs = lambda cwd, project=True: []
    # No subprocess (including git rev-parse) may inherit the bridge's protocol pipe.
    session.git_root = lambda path: next((p for p in (path, *path.parents) if (p / '.git').exists()), None)
    runtime.host_tools = req.get('tools')
    if runtime.host_tools is not None:
        environment = session.environment
        session.environment = lambda cwd: re.sub(r'^shell: .*$', 'shell: OMP bash', environment(cwd), flags=re.M)
    runtime.visible = req['visible']
    runtime.user = req['user']
    runtime.log_to_stderr = False
    interactive = req['mode'] != 'headless'
    cfg = session.new_config(cwd, interactive=interactive, overrides=req['config'])
    # Check the resolved value: settings and per-model defaults are merged in
    # Python, and dict.update also accepts arrays of key/value pairs.
    extra = cfg.get('request_extra')
    if extra is not None and (not isinstance(extra, dict) or not RESERVED_FIELDS.isdisjoint(extra)):
        raise ValueError('request_extra 必须是 JSON 对象，不能覆盖模型、提示、工具或对话历史。')
    agent._compaction.validate(cfg.get('compaction'))
    prompt = session.PROMPT.read_text(encoding='utf-8')
    if runtime.host_tools is not None:
        names = ', '.join(tool['name'] for tool in runtime.host_tools)
        prompt = prompt.replace('Tool: bash.', f'Tools: {names}. Follow their declared argument schemas.')
    if req['mode'] == 'web':
        prompt += session.DISPLAY_NOTE
    if interactive:
        prompt += session.INTERACTIVE_NOTE
    if req.get('promptSuffix'):
        prompt += '\n' + req['promptSuffix']
    (root / 'prompt.md').write_text(prompt, encoding='utf-8')
    if req.get('seed'):
        restore_seed(runtime, req['seed'], cfg, req)
    old = agent.read_json(root / 'config.json', {})
    if not old:
        agent.write_json(root / 'config.json', cfg)
    resumed = runtime.start()
    pending = runtime.state_dir / 'pending.json'
    if pending.exists():
        runtime.notes.extend(agent.read_json(pending, []))
        pending.unlink()
    if resumed and old.get('provider') != cfg['provider']:
        runtime.switch_api(cfg['model'], cfg['provider'])
        runtime.notes = [s.replace(str(root / 'transcript.json'), runtime.visible) for s in runtime.notes]
    runtime.cfg = {**agent.DEFAULT_CONFIG, **cfg}
    runtime.native_adapter = req.get('native', False)
    if runtime.native_adapter:
        runtime.provider = AdapterResponses()
    runtime.load_prompt()
    agent.write_json(root / 'config.json', cfg)
    runtime.usage()
    runtime.steerable = interactive
    runtime._ws_off = req['httpOnly']
    runtime.stream_listener = runtime.relay
    inputs = req['inputs']
    if req.get('compact'):
        with runtime._session_lock():
            runtime.load_transcript_if_edited('between turns')
            if runtime.compact_context(force=True):
                return 'done', '已压缩上下文，保留近期消息。'
            return 'done', '未压缩：没有可安全裁剪的历史，或摘要未能缩短上下文。原文已保留。'
    if req.get('retry'):
        # Web continuation carries no new human text. Never append an empty user item.
        with runtime._session_lock():
            try:
                status, text = runtime.run_turn(interactive=interactive)
                runtime.meta['status'] = 'idle' if status == 'replied' else status
                runtime.meta['finish_summary'] = None if status == 'replied' else text
                runtime.save_meta()
                return status, text
            except agent.Cancelled:
                runtime.interrupted()
                raise
    first = inputs[0]
    text = first['text']
    if (not resumed or not runtime.items) and req['mode'] != 'runtime':
        text = session.context_block(cwd, project=req['trusted'], mcp_names=[]) + text
    for item in inputs[1:]:
        runtime.queue_message(item['text'], item['images'])
    if interactive:
        return runtime.submit(text, first['images'], clear_cancel=False)
    with runtime._session_lock():
        try:
            runtime.load_transcript_if_edited('between turns')
            runtime.items.append(runtime.provider.user([{'type': 'input_text', 'text': text}, *first['images']]))
            runtime.save_transcript()
            status, summary = runtime.run_turn(interactive=False)
            runtime.finish(status, summary)
            return status, summary
        except agent.Cancelled:
            runtime.interrupted()
            raise


def main():
    req = json.loads(sys.stdin.buffer.readline())
    runtime = HostAgent(Path(req['root']))
    # Only local images authorized and read by DSH may be captured from a model edit.
    def local_image(raw, workdir, home=None, limit=imagefiles.MAX_BYTES):
        data = runtime.exchange('image', path=raw, limit=limit).get('data')
        raw = base64.b64decode(data) if data else b''
        if len(raw) > limit or not imagefiles.image_mime(raw):
            raise ValueError('not a supported PNG, JPEG, GIF or WEBP image.')
        return raw
    imagefiles.local_data = local_image
    reader = threading.Thread(target=receive, args=(runtime,), daemon=True)
    reader.start()
    try:
        status, text = drive(req, runtime)
        send('end', status=status, text=text)
    except agent.Cancelled:
        send('end', status='cancelled', text='')
    except Exception as error:
        send('failure', name=type(error).__name__, message=str(error)[:1000])
    finally:
        # The peer closes its writer upon the terminal packet. Never abandon a buffered stdin lock.
        reader.join()


if __name__ == '__main__':
    main()
