"""Run the account routing acceptance test on macOS with an isolated Magpie build."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import http.cookiejar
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
    pkg = home / 'plugin'
    pkg.mkdir()
    modules = {'AccountStore': 'src/account-store', 'AccountPool': 'src/account-pool',
               'ProxyManager': 'src/proxy-manager', 'createAccountRouting': 'plugins/magpie/account-routing',
               'createMagpieProvider':'plugins/magpie/provider',
               'SchemaWorkerPool':'src/schema-contract',
               'nativeCloudCodeFetch': 'src/agy-native-transport', 'resolveNativeBinary': 'src/agy-native-transport'}
    entry = home / 'bundle.cjs'
    entry.write_text('module.exports={' + ','.join(
        f'{name}:require({json.dumps(str(REPO / module))}).{name}' for name, module in modules.items()) + '}')
    subprocess.run(['bun', 'build', str(entry), '--target=bun', '--format=cjs', '--outfile='+str(pkg/'core.cjs')],
                   check=True, stdout=subprocess.DEVNULL)
    subprocess.run(['bun','build',str(REPO/'src/schema-worker.js'),'--target=bun','--format=cjs',
                    '--outfile='+str(pkg/'schema-worker.cjs')],check=True,stdout=subprocess.DEVNULL)
    target = pkg / 'native/bin'
    target.mkdir(parents=True)
    arch = {'arm64': 'arm64', 'x86_64': 'x64'}[platform.machine()]
    manifest = REPO / 'native/bin/manifest.json'
    native = json.loads(manifest.read_text())['platforms']['darwin-'+arch]['file']
    shutil.copyfile(manifest, target/'manifest.json')
    shutil.copyfile(manifest.parent/native, target/native)
    shutil.copyfile(HERE/'routing-provider.mjs', pkg/'index.mjs')
    save(pkg/'package.json', {'name':'local-agy-routing-test','version':'0.0.0','type':'module','main':'./index.mjs'})
    return pkg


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
    assert call('pinned','normal',pin) == 'B'
    restricted = cli(['gateway-key','issue','--ttl','2m','--models',MODEL,'--accounts',pin]).strip()
    assert call('restricted','normal',caller_key=restricted) == 'B'
    forbidden = next(a['pin'] for a in accounts if a['user']=='c@example.invalid')
    try:
        call('forbidden','normal',pin=forbidden,caller_key=restricted)
        raise AssertionError('caller selected a disallowed login')
    except urllib.error.HTTPError as err:
        assert err.code == 403, err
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
    group_plans = [r for r in events('plans') if r['session'] == 'fallback']
    assert [(r['model'], r['status']) for r in group_plans] == [('gemini-fixture',429),('claude-fixture',200)], group_plans
    # The same login must get exactly one receipt carrying the original signature.
    headers = {**auth, 'X-Magpie-Session':'signed-history', 'X-Magpie-Account':pin}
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
    assert ''.join(c['choices'][0]['delta'].get('content','') for c in chunks if c.get('choices')) == 'B'
    assert any(c.get('usage',{}).get('prompt_tokens_details',{}).get('cached_tokens')==4 for c in chunks if c.get('usage'))
    cards = get(web+'/api/usage/quotas/refresh?provider=agyembedded&user=b%40example.invalid', {})
    card = next(c for c in cards if c.get('user') == 'b@example.invalid')
    assert sorted((w['name'],w['period'],round(w['used'])) for w in card['windows']) == [
        ('Claude/GPT · 7d',604800,20),('Gemini · 5h',18000,20),('Gemini · 7d',604800,20)]
    receipts = events('exits')
    actual = Counter(r['id'] for r in receipts)
    assert len(receipts)==40 and len({r['tag'] for r in receipts}) == 40
    assert all(r['tag'] not in ('reserve','forbidden') for r in receipts)
    def ledger():
        rows = get(web+'/api/usage?period=today')['accounts']
        return {r['account']:r.get('output',0) for r in rows}
    expected = {id.lower()+'@example.invalid':2*n for id,n in actual.items()}
    wait(lambda: ledger() == expected)
    print(json.dumps({'normalTurns':normal,'lowQuotaTurns':low,'overflow':overflow['id'],'pin':'B',
                      'restrictedKey':'B','groupFallback':fallback,'forbiddenPinStatus':403,'reserveStatus':429,'loopbackCalls':len(receipts),'callsByAccount':actual,
                      'nativeLedgerMatches':True,'quotaCardWindows':3,'signedToolReceipt':True}))


def run(binary, home):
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
        return subprocess.run(prefix+args,input=answer,text=True,env=env,cwd=home,
                       capture_output=True,check=True,timeout=40).stdout
    cli(['plugin','add',str(pkg)])
    for account in 'ABC':
        cli(['plugin','login','agyembedded','api'], account+'\n')
    cli(['group','add','agy-routing-test','models='+MODEL+',agyembedded/claude-fixture','routing=order'])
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
            exercise(get,gw,web,key,home,cli)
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
    with tempfile.TemporaryDirectory(prefix='agy-magpie-routing-') as tmp:
        run(args.magpie.resolve(strict=True),Path(tmp).resolve())
