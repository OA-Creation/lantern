# python3 luna.py <folder with luna.jsonl, luna3.jsonl>  -> prints scores, usage and every wrong claim
import sys,os
from judge import *
d=sys.argv[1]; L=os.path.join(d,'luna.jsonl'); L3=os.path.join(d,'luna3.jsonl')
for b in('pp','xy'):
    print('==',b)
    for f,p,l in((L,'O','one big request'),(L,'S','split v1'),(L,'L','whole chapter v1'),(L,'M','with summary v1'),(L,'Z','split v1 + Chinese note'),(L3,'P','split v3')):
        o=load(f,p+'-'+b)[1]
        if not o: continue
        report(b,o,l,p=='P'); print('      rows',len(o),'quotes ok',sum(r['qok'] for r in o),'names ok',sum(r['nok'] for r in o),'other',sum(str(r.get('rel') or r.get('type'))=='other' for r in o))
        if p in 'OP': print('      missed',[('/'.join(x),'/'.join(y)) for x,y,t in G[b] if not any(ok(b,r) and((r['A'] in x and r['B'] in y)or(r['B'] in x and r['A'] in y)) for r in o)])
u=collections.defaultdict(lambda:[0,0,0,[]])
for f in(L,L3):
    for l in open(f):
        r=json.loads(l);k=r['id'][:4];v=u[k];v[0]+=1;v[1]+=r['usage'].get('prompt_tokens',0);v[2]+=r['usage'].get('completion_tokens',0);v[3].append(r['total_ms'])
for k,v in u.items(): print(k,v[:3],'median ms',sorted(v[3])[len(v[3])//2],'max',max(v[3]))
for l in open(L3):
    r=json.loads(l)
    if r['id'] in('P-pp-35-1','P-pp-16-0','P-xy-40-1'): print(r['id'],r['text'][:1500])
for l in open(L):
    r=json.loads(l)
    if r['id'][0]=='C':
        try:
            j=json.loads(re.search(r'\{.*\}',r['text'],re.S).group(0)); print(r['id'],r['total_ms'],len(j['relations']),[x['name'] for x in j['relations']])
        except Exception as e: print(r['id'],'bad json')
