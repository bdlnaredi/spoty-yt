#!/usr/bin/env python3
# Pretends to be yt-dlp for tests. Results come from the JSON file in FAKE_YT_DB.
import json, os, sys, subprocess, urllib.parse
db = json.load(open(os.environ['FAKE_YT_DB']))
args = sys.argv[1:]
if '--version' in args: print('2099.01.01'); sys.exit(0)
if '-U' in args: print('up to date'); sys.exit(0)
target = args[-1]
def emit(lst):
    for e in lst: print(json.dumps({'id': e['id'], 'title': e['title'], 'channel': e.get('channel', ''), 'duration': e.get('listed', e.get('real')), 'url': 'https://www.youtube.com/watch?v=' + e['id']}))
def find(q, table):
    q = q.lower()
    for k, v in db[table].items():
        if k in q: return v
    return []
if target.startswith('https://music.youtube.com/search'):
    q = urllib.parse.unquote(target.split('q=')[1].split('#')[0])
    emit(find(q, 'music')); sys.exit(0)
if target.startswith('ytsearch'):
    q = target.split(':', 1)[1]
    emit(find(q, 'search')); sys.exit(0)
vid = target.split('v=')[1]
v = db['videos'].get(vid)
if not v: print('ERROR: [youtube] %s: Video unavailable' % vid, file=sys.stderr); sys.exit(1)
if '--dump-json' in args:
    print(json.dumps({'id': vid, 'duration': v.get('listed', v['real']), 'channel': v.get('channel', '')})); sys.exit(0)
out = args[args.index('-o') + 1].replace('%(ext)s', 'm4a')
for p in (10, 55, 100): print('P %5.1f%%' % p, flush=True)
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=%s' % v['real'], '-c:a', 'aac', '-b:a', '64k', out], check=True)
