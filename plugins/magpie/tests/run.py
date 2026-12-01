"""Run the account routing acceptance test on macOS with an isolated Magpie build."""
import argparse
import base64
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import http.cookiejar
import hashlib
import json
import os
from pathlib import Path
import platform
import secrets
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
MODEL = 'agyembedded/gemini-fixture'


def port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def save(path, value):
    path.write_text(json.dumps(value))


def wait(check, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if value := check():
                return value
        except (OSError, ValueError):
            pass
        time.sleep(.05)
    raise TimeoutError('test condition was not reached')


def package(home):
    # Resolve production modules from the installed tarball in release checks.
    # Synthetic grants, data and receipts still come from the test fixture.
    source = Path(os.environ.get('AGY_ACCEPTANCE_PACKAGE_DIR', REPO)).resolve(strict=True)
    pkg = home / 'plugin'
    pkg.mkdir()
    modules = {'AccountStore': 'src/account-store', 'AccountPool': 'src/account-pool',
               'ProxyManager': 'src/proxy-manager', 'createPoolDispatch': 'plugins/magpie/pool-dispatch',
               'createMagpieProvider':'plugins/magpie/provider',
               'buildDirectRequest':'src/direct-provider',
               'SchemaWorkerPool':'src/schema-contract',
               'nativeCloudCodeFetch': 'src/agy-native-transport', 'resolveNativeBinary': 'src/agy-native-transport'}
    entry = home / 'bundle.cjs'
    entry.write_text('module.exports={' + ','.join(
        f'{name}:require({json.dumps(str(source / module))}).{name}' for name, module in modules.items()) + '}')
    subprocess.run(['bun', 'build', str(entry), '--target=bun', '--format=cjs', '--outfile='+str(pkg/'core.cjs')],
                   check=True, stdout=subprocess.DEVNULL)
    subprocess.run(['bun','build',str(source/'src/schema-worker.js'),'--target=bun','--format=cjs',
                    '--outfile='+str(pkg/'schema-worker.cjs')],check=True,stdout=subprocess.DEVNULL)
    target = pkg / 'native/bin'
    target.mkdir(parents=True)
    arch = {'arm64': 'arm64', 'x86_64': 'x64'}[platform.machine()]
    manifest = source / 'native/bin/manifest.json'
    native = json.loads(manifest.read_text())['platforms']['darwin-'+arch]['file']
    shutil.copyfile(manifest, target/'manifest.json')
    shutil.copyfile(manifest.parent/native, target/native)
    shutil.copyfile(HERE/'routing-provider.mjs', pkg/'index.mjs')
    save(pkg/'package.json', {'name':'local-agy-routing-test','version':'0.0.0','type':'module','main':'./index.mjs'})
    return pkg


def exercise_image_input(get, gw, key):
    auth = {'Authorization':'Bearer '+key, 'X-Magpie-Session':'fixture-vision'}
    catalog = {m['id']:m for m in get(gw+'/v1/models', headers=auth)['data']}
    assert set(catalog[MODEL]['modalities']['input']) == {'text','image','video'}
    assert catalog['agyembedded/claude-fixture']['modalities']['input'] == ['text']
    assert 'image' not in (catalog[MODEL]['modalities'].get('output') or [])
    png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQ77gDAAJ9AZRCh53sAAAAAElFTkSuQmCC'
    parts = [{'type':'text','text':'image-input'}, {'type':'image_url','image_url':{'url':'data:image/png;base64,'+png}}]
    response = get(gw+'/v1/chat/completions', {'model':MODEL, 'messages':[{'role':'user','content':parts}]}, auth)
    assert response['choices'][0]['message']['content'] == hashlib.sha256(base64.b64decode(png)).hexdigest()

def exercise_video_input(get, gw, key, model=MODEL, label="fixture", with_chat_file=False):
    # Two synthetic frames over two seconds, red then blue. The fake
    # upstream hashes the video/mp4 bytes in the final Google request body.
    video = (HERE/'two-frames.mp4').read_bytes()
    digest = hashlib.sha256(video).hexdigest()
    encoded = base64.b64encode(video).decode('ascii')
    url = 'data:video/mp4;base64,' + encoded
    headers = {'Authorization': 'Bearer ' + key, 'X-Magpie-Session': 'video-' + label}
    chat_parts = [('url', {'type':'video_url','video_url':{'url':url}})]
    if with_chat_file:
        chat_parts.append(('file', {'type':'file', 'file':{'filename':'two-frames.mp4','file_data':url}}))
    for kind, part in chat_parts:
        parts = [{'type':'text', 'text':f'video-{label}-{kind}'}, part]
        chat = get(gw+'/v1/chat/completions', {'model':model, 'messages':[{'role':'user','content':parts}]}, headers)
        assert chat['choices'][0]['message']['content'] == digest, (label, kind)
    parts = [{'type':'input_text','text':f'video-{label}-responses'},
             {'type':'input_file','filename':'two-frames.mp4','file_data':url}]
    response = get(gw+'/v1/responses', {'model':model, 'input':[{'role':'user','content':parts}]}, headers)
    assert [p['text'] for item in response['output'] for p in item.get('content', []) if p['type']=='output_text'] == [digest]
    parts = [{'type':'text','text':f'video-{label}-messages'},
             {'type':'video','source':{'type':'base64','media_type':'video/mp4','data':encoded}}]
    message = get(gw+'/v1/messages', {'model':model, 'max_tokens':128, 'messages':[{'role':'user','content':parts}]},
                  {**headers, 'anthropic-version':'2023-06-01'})
    assert [p['text'] for p in message['content'] if p['type']=='text'] == [digest]


def exercise(get, gw, web, key, home, cli):
    def call(tag, session, pin=None, stream=False, caller_key=None, model=MODEL):
        headers = {'Authorization':'Bearer '+(caller_key or key), 'X-Magpie-Session':session}
        if pin:
            headers['X-Magpie-Account'] = pin
        path = gw+'/v1/chat/completions'
        payload = {'model':model,'messages':[{'role':'user','content':tag}],'stream':stream,
                   'stream_options':{'include_usage':True}}
        data = get(path, payload, headers, raw=True)
        if not stream:
            return json.loads(data)['choices'][0]['message']['content']
        chunks = [json.loads(line[6:]) for line in data.decode().splitlines()
                  if line.startswith('data: ') and line[6:] != '[DONE]']
        assert any((c.get('usage') or {}).get('total_tokens') == 12 for c in chunks)
        return ''.join(c['choices'][0]['delta'].get('content','') for c in chunks if c.get('choices'))

    def events(name):
        log = home / (name+'.jsonl')
        return [json.loads(s) for s in log.read_text().splitlines()] if log.exists() else []

    def quotas(a, b, c):
        save(home/'quota.json', dict(zip('ABC', (a,b,c))))

    auth = {'Authorization':'Bearer '+key}
    wait(lambda: any(x['id'] == MODEL for x in get(gw+'/v1/models', headers=auth)['data']))
    accounts = get(gw+'/v1/magpie/accounts', headers=auth)['data']
    pin = next(a['pin'] for a in accounts if a['user']=='b@example.invalid')
    quotas([.75,.60], [.4,.30], [.98,.84])
    normal = [call(f'normal-{i}', 'normal', stream=(i==0)) for i in range(21)]
    assert normal == ['C']*20+['A'], normal
    pool_pin = next(a['pin'] for a in accounts if a['user']=='AGY 账号池')
    restricted = cli(['gateway-key','issue','--ttl','2m','--models',MODEL,'--accounts',pool_pin]).strip()
    assert call('restricted-pool','normal',caller_key=restricted) == 'A'
    quota_key = cli(['gateway-key','issue','--ttl','2m','--models',MODEL,'--accounts',pin]).strip()
    for headers in [dict(pin=pin), dict(caller_key=quota_key), dict(pin=pin,caller_key=restricted)]:
        try:
            call('forbidden-quota','normal',**headers)
            raise AssertionError('quota identity reached generation')
        except urllib.error.HTTPError as err:
            assert err.code in (400,403,404), err
    assert call('warm','concurrent') == 'C'
    with ThreadPoolExecutor(max_workers=6) as workers:
        jobs = [workers.submit(call, f'gate-{i}', 'concurrent') for i in range(5)]
        try:
            wait(lambda: len([r for r in events('admitted') if r['tag'].startswith('gate-')]) == 5, 6)
            jobs.append(workers.submit(call, 'gate-overflow', 'concurrent'))
            overflow = wait(lambda: next((r for r in events('admitted') if r['tag']=='gate-overflow'), None), 4)
            assert overflow['id'] == 'A', overflow
        finally:
            (home/'release').touch()
        assert [job.result() for job in jobs] == ['C']*5+['A']
    quotas([.19,.18], [.18,.17], [.20,.20])
    low = [call(f'low-{i}','low') for i in range(6)]
    assert low == ['C']*5+['A'], low
    quotas([.10,.80], [.80,.05], [.11,.06])
    assert call('only-c','isolated') == 'C'
    quotas([.10,.80], [.80,.05], [.10,.05])
    try:
        call('reserve','none')
        raise AssertionError('all-reserve request succeeded')
    except urllib.error.HTTPError as err:
        assert err.code == 429 and err.headers['Retry-After']=='15', err
    # A reserve refusal on one model must not discard an explicitly configured
    # fallback member with its own healthy quota.
    fallback = call('fallback','fallback',model='group/agy-routing-test')
    assert fallback in ('A','B','C')
    # The same login must get exactly one receipt carrying the original signature.
    time.sleep(16)  # Native model-only local-reserve backoff; other group already passed.
    headers = {**auth, 'X-Magpie-Session':'signed-history', 'X-Magpie-Account':pool_pin}
    quotas([.80,.80], [.80,.80], [.80,.80])
    tools = [{'type':'function','function':{'name':'read_meter','parameters':{'type':'object',
              'properties':{'slot':{'type':'integer'}},'required':['slot']}}}]
    messages = [{'role':'user','content':'signed-tool'}]
    def signed_turn(stream):
        return get(gw+'/v1/chat/completions', {'model':MODEL,'messages':messages,'tools':tools,
                   'stream':stream,'stream_options':{'include_usage':True}},headers,raw=stream)
    tool_message = signed_turn(False)['choices'][0]['message']
    assert len(tool_message['tool_calls']) == 1
    tool = tool_message['tool_calls'][0]
    assert json.loads(tool['function']['arguments']) == {'slot':7}
    messages.extend([tool_message,{'role':'tool','tool_call_id':tool['id'],'content':'fixture-ack'}])
    wire = signed_turn(True).decode()
    assert wire.count('data: [DONE]') == 1
    chunks = [json.loads(line[6:]) for line in wire.splitlines() if line.startswith('data: {')]
    assert ''.join(c['choices'][0]['delta'].get('content','') for c in chunks if c.get('choices')) in ('A','B','C')
    assert any(c.get('usage',{}).get('prompt_tokens_details',{}).get('cached_tokens')==4 for c in chunks if c.get('usage'))
    cards = get(web+'/api/usage/quotas/refresh?provider=agyembedded&user=b%40example.invalid', {})
    card = next(c for c in cards if c.get('user') == 'b@example.invalid')
    assert sorted((w['pool'], w['name'], w['period'], round(w['used'])) for w in card['windows']) == [
        ('Claude/GPT', '7 days', 604800, 20), ('Gemini', '5 hours', 18000, 20), ('Gemini', '7 days', 604800, 20)]
    exercise_image_input(get, gw, key)
    exercise_video_input(get, gw, key)
    receipts = events('exits')
    actual = Counter(r['id'] for r in receipts)
    assert len(receipts)==len({r['tag'] for r in receipts})
    assert all(r['tag'] not in ('reserve','forbidden-quota') for r in receipts)
    def ledger():
        return get(web+'/api/usage?period=today')
    wait(lambda: ledger().get('output') == len(receipts)*2)
    summary = ledger()
    assert summary['calls'] == len(receipts)+1 and summary['errors'] == 1, summary
    assert {r['account']:r['calls'] for r in summary['accounts']} == {'AGY 账号池':summary['calls']}, summary['accounts']
    assert summary['output'] == len(receipts)*2
    print(json.dumps({'hostSelectionPatchRequired':False,'normalTurns':normal,'lowQuotaTurns':low,
        'overflow':overflow['id'],'restrictedPoolKey':True,'quotaIdentityRejected':True,
        'reserveStatus':429,'groupFallback':fallback,'loopbackCalls':len(receipts),'actualAccounts':dict(actual),
        'nativeLedgerAccount':'AGY 账号池','nativeCalls':summary['calls'],'nativeOutput':summary['output'],
        'quotaCardWindows':3,'signedToolReceipt':True,'imageInputRoundTrip':True,
        'videoWireRoundTrip':['chat','responses','messages'],'googleRequests':0},ensure_ascii=False))


def run(binary, home, check=exercise):
    pkg = package(home)
    gw_port, web_port = port(), port()
    while web_port == gw_port:
        web_port = port()
    gw, web = [f'http://127.0.0.1:{p}' for p in (gw_port, web_port)]
    key, web_key = secrets.token_hex(20), secrets.token_hex(20)
    config = home/'config'
    (config/'magpie').mkdir(parents=True)
    save(config/'magpie/settings.json', {'noAutoUpdate':True})
    env = {'PATH':os.environ['PATH'],'HOME':str(home),'CFFIXED_USER_HOME':str(home),'USERPROFILE':str(home),
           'XDG_CONFIG_HOME':str(config),'MAGPIE_BUN':shutil.which('bun'),'MAGPIE_ADDR':f'127.0.0.1:{gw_port}',
           'MAGPIE_GATEWAY_KEY':key,'MAGPIE_WEB_KEY':web_key,'NO_PROXY':'127.0.0.1,localhost',
           'TMPDIR':str(home),'BROWSER':'/usr/bin/true','DO_NOT_TRACK':'1'}
    profile = (f'(version 1)(allow default)(deny file-read* (subpath "{REPO}"))'
               '(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
               '(deny network-outbound (remote ip "localhost:7897"))'
               f'(deny file-write*)(allow file-write* (subpath "{home}") (literal "/dev/null"))')
    prefix = ['sandbox-exec','-p',profile,str(binary)]
    def cli(args, answer=None):
        result = subprocess.run(prefix+args,input=answer,text=True,env=env,cwd=home,
                       capture_output=True,timeout=40)
        if result.returncode:
            raise RuntimeError(str(args)+': '+result.stderr+' '+result.stdout)
        return result.stdout
    cli(['plugin','add',str(pkg)])
    for account in ['A','B','C','POOL']:
        cli(['plugin','login','agyembedded','api'], account+'\n')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    def get(url, data=None, headers=None, raw=False):
        req = urllib.request.Request(url, data=json.dumps(data).encode() if data is not None else None,
                                     headers={'Content-Type':'application/json', **(headers or {})})
        with opener.open(req, timeout=25) as resp:
            return resp.read() if raw else json.load(resp)
    with (home/'host.log').open('wb') as log:
        proc = subprocess.Popen(prefix+['web','--gateway','--addr',f'127.0.0.1:{web_port}','--no-open'],
                                env=env,cwd=home,stdout=log,stderr=log,start_new_session=True)
        try:
            wait(lambda: get(web+'/?k='+web_key,raw=True))
            get(web+'/api/providers')
            # A ready web listener can precede publication of the plugin catalog.
            wait(lambda: any(m['id'] == MODEL for m in get(gw+'/v1/models', headers={'Authorization':'Bearer '+key})['data']), seconds=40)
            cli(['group','add','agy-routing-test','models='+MODEL+',agyembedded/claude-fixture','routing=order'])
            check(get,gw,web,key,home,cli)
        finally:
            if proc.poll() is None:
                os.killpg(proc.pid,signal.SIGTERM)
                try:
                    proc.wait(8)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid,signal.SIGKILL)
                    proc.wait()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('magpie', type=Path)
    args = parser.parse_args()
    temp_root = REPO.parent / '.runtime'
    temp_root.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='agy-magpie-routing-',dir=temp_root) as tmp:
        try:
            run(args.magpie.resolve(strict=True),Path(tmp).resolve())
        except Exception:
            shutil.copytree(tmp,temp_root/'patchless-debug',dirs_exist_ok=True)
            raise
