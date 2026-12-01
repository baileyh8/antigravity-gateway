"""Run native media acceptance on macOS using two isolated Magpie processes."""
import argparse
import base64
import json
import os
import secrets
import shutil
import signal
import subprocess
import tempfile
import urllib.error
from pathlib import Path

import run as host


PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQ77gDAAJ9AZRCh53sAAAAAElFTkSuQmCC')
DRAWER = 'gemini-3.1-flash-image'


def media_catalog(get, gateway, headers, prefix):
    chat = get(gateway + '/v1/models', headers=headers)['data']
    models = {item['id']: item for item in chat if item['id'].startswith(prefix)}
    candidates = [key for key in models if key.split('/')[-1] == 'gemini-fixture']
    assert len(candidates) == 1, list(models)
    model = candidates[0]
    assert 'video' in models[model]['modalities']['input'], models[model]
    drawers = get(gateway + '/v1/models?kind=image', headers=headers)['data']
    image_ids = [item['id'] for item in drawers if item['id'].startswith(prefix)]
    drawer = next((key for key in image_ids if key.split('/')[-1] == DRAWER), None)
    assert drawer and image_ids == [drawer], image_ids
    assert model not in image_ids and drawer not in models, (model, drawer, list(models))
    return model, drawer


def check_media(get, gateway, key, prefix, label):
    headers = {'Authorization': 'Bearer ' + key, 'X-Magpie-Session': 'media-' + label}
    model, drawer = media_catalog(get, gateway, headers, prefix)
    host.exercise_video_input(get, gateway, key, model=model, label=label, with_chat_file=True)
    for action in ('generations', 'edits'):
        payload = {'model':drawer, 'prompt':label + ('-draw' if action == 'generations' else '-edit'), 'response_format':'b64_json'}
        if action == 'edits':
            payload['image'] = 'data:image/png;base64,' + base64.b64encode(PNG).decode('ascii')
        result = get(gateway + '/v1/images/' + action, payload, headers)
        assert len(result['data']) == 1 and base64.b64decode(result['data'][0]['b64_json'], validate=True) == PNG, (label, action)
    return {'chatModel':model, 'drawer':drawer, 'videoChatURL':True, 'videoChatFile':True,
            'videoResponses':True, 'videoMessages':True, 'draw':True, 'edit':True}


def verify(binary, root, client_binary):
    def both(get, gw, web, key, server_home, cli):
        host.save(server_home / 'quota.json', dict.fromkeys('ABC', [.9, .9]))
        # Standard Magpie exposure: pin chat picks independently of the drawer.
        cli(['provider','models','agyembedded','gemini-fixture','claude-fixture'])
        host.wait(lambda: not any(m['id'].endswith('/'+DRAWER) for m in
                                  get(gw+'/v1/models', headers={'Authorization':'Bearer '+key})['data']))
        local = check_media(get, gw, key, 'agyembedded/', 'plugin')
        restricted = cli(['gateway-key','issue','--ttl','2m','--models',host.MODEL]).strip()
        limited = {'Authorization':'Bearer '+restricted}
        assert not get(gw+'/v1/models?kind=image',headers=limited)['data']
        home = root / 'remote'
        home.mkdir()
        config = home / 'config'
        (config / 'magpie').mkdir(parents=True)
        host.save(config/'magpie/settings.json', {'noAutoUpdate':True})
        gateway_port, web_port = host.port(), host.port()
        while gateway_port == web_port:
            web_port = host.port()
        remote_key = secrets.token_hex(20)
        env = {'PATH':os.environ['PATH'], 'HOME':str(home), 'CFFIXED_USER_HOME':str(home),
               'USERPROFILE':str(home), 'XDG_CONFIG_HOME':str(config), 'MAGPIE_BUN':shutil.which('bun'),
               'MAGPIE_ADDR':f'127.0.0.1:{gateway_port}', 'MAGPIE_GATEWAY_KEY':remote_key,
               'MAGPIE_WEB_KEY':secrets.token_hex(20), 'NO_PROXY':'127.0.0.1,localhost', 'TMPDIR':str(home),
               'BROWSER':'/usr/bin/true', 'DO_NOT_TRACK':'1'}
        profile = ('(version 1)(allow default)(deny network-outbound)'
                   f'(allow network-outbound (remote ip "localhost:{gw.split(":")[-1]}") '
                   f'(remote ip "localhost:{gateway_port}") (remote ip "localhost:{web_port}"))'
                   f'(deny file-write*)(allow file-write* (subpath "{home}") (literal "/dev/null"))')
        prefix = ['sandbox-exec','-p',profile,str(client_binary)]
        with (home / 'host.log').open('wb') as log:
            for args in (['provider','add','remote-magpie',key,'url='+gw,'id=fixture-remote'],
                         ['provider','fetch','fixture-remote']):
                subprocess.run(prefix+args,env=env,cwd=home,stdout=log,stderr=log,check=True,timeout=35)
            proc = subprocess.Popen(prefix+['web','--gateway','--addr',f'127.0.0.1:{web_port}','--no-open'],
                                    env=env,cwd=home,stdout=log,stderr=log,start_new_session=True)
            try:
                front = f'http://127.0.0.1:{gateway_port}'
                headers = {'Authorization':'Bearer '+remote_key}
                host.wait(lambda: get(front+'/v1/models',headers=headers).get('data'))
                remote = check_media(get, front, remote_key, 'fixture-remote/', 'remote')
                primary_ledger = host.wait(lambda: complete_ledger(get, web, 12))
                remote_web = f'http://127.0.0.1:{web_port}'
                get(remote_web+'/?k='+env['MAGPIE_WEB_KEY'],raw=True)
                client_ledger = host.wait(lambda: complete_ledger(get, remote_web, 6))
            finally:
                if proc.poll() is None:
                    os.killpg(proc.pid,signal.SIGTERM)
                    try:
                        proc.wait(8)
                    except subprocess.TimeoutExpired:
                        os.killpg(proc.pid,signal.SIGKILL)
                        proc.wait()
        try:
            get(gw + '/v1/images/generations', {'model':local['drawer'],'prompt':'not-authorized'},limited)
            raise AssertionError('chat-only key reached the drawer')
        except urllib.error.HTTPError as err:
            assert err.code == 403, err.code
        video = base64.b64encode((host.HERE/'two-frames.mp4').read_bytes()).decode('ascii')
        parts = [{'type':'text','text':'video-text-only'}, {'type':'video_url','video_url':{'url':'data:video/mp4;base64,'+video}}]
        try:
            get(gw+'/v1/chat/completions', {'model':'agyembedded/claude-fixture',
                'messages':[{'role':'user','content':parts}]}, {'Authorization':'Bearer '+key})
            raise AssertionError('text-only model silently accepted a video')
        except urllib.error.HTTPError as err:
            assert err.code == 400, err.code
        events = [json.loads(row) for row in (server_home / 'exits.jsonl').read_text().splitlines()]
        assert len(events) == 12 and len({row['tag'] for row in events}) == 12, events
        assert {row['id'] for row in events if row['tag'].endswith(('-edit','-draw'))} == {'B'}
        print(json.dumps({'local':local, 'remote':remote, 'boundLoopbackCalls':len(events),
                          'serverLedger':primary_ledger,'clientLedger':client_ledger,
                          'chatOnlyKeyCannotDraw':True, 'textOnlyModelRejectsVideo':True,
                          'googleRequests':0},ensure_ascii=False))
    host.run(binary, root, check=both)


def complete_ledger(get, web, calls):
    ledger = get(web + '/api/usage?period=today')
    if ledger.get('calls',0) < calls:
        return None
    assert ledger['calls'] == calls and ledger.get('errors',0) == 0, ledger['calls']
    # Per six calls: four video messages (6 uncached input, 4 cached, 2 output)
    # and two images (10 uncached input, 2 output) on both sides of the share.
    assert ledger.get('input') == calls//6*44 and ledger.get('output') == calls*2, ledger
    return {'calls':ledger['calls'], 'input':ledger.get('input'), 'output':ledger.get('output')}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('magpie',type=Path)
    parser.add_argument('--client-magpie',type=Path,help='Binary for the connecting Magpie; defaults to the serving binary')
    args = parser.parse_args()
    binary = args.magpie.resolve(strict=True)
    client = args.client_magpie.resolve(strict=True) if args.client_magpie else binary
    temp = host.REPO.parent / '.runtime'
    temp.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='agy-native-media-',dir=temp) as path:
        verify(binary, Path(path), client)
