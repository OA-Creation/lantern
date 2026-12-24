import json,sys
from score import *
# every true relation among listed people in the tested chapters, hand-made; types that may be accepted
girls='Eliz,Jane,Lydia,Kitty,Mary'
TR={'pp':[(set(a.split(',')),set(c.split(',')),set(t.split(','))) for a,c,t in [x.split() for x in ("""MrB MrsB SP|MrB,MrsB """+girls+""" PC|"""+girls+' '+girls+""" SB|Bing MsBing,MrsHurst SB|MsBing MrsHurst SB|MrHurst MrsHurst SP|MrHurst Bing,MsBing RE|Bing Darcy FR|SirW LadyL SP|SirW,LadyL Char,Maria PC|Char Maria SB|Char Eliz FR|Char,LadyL MrsB FR|MrsB MrsPh SB|MrPh MrsPh SP|MrPh MrsB RE|MrsB Gard SB|MrsPh,MrPh,Gard """+girls+""" RE|Darcy Georg SB|Coll MrB,MrsB,"""+girls+""" RE|LadyC Coll MS|LadyC MissB PC|Denny Wick FR|OldD Wick RE,FR,MS|LadyC SirL SP|SirL MissB PC|Wick Darcy EN|LadyC LadyA SB|LadyC Darcy RE|Darcy MissB RE,LV|Jane Bing LV|OldW Wick PC|OldD OldW MS|OldD Darcy,Georg PC|LadyA Darcy PC|LadyA OldD SP|MsBing Darcy LV,FR|MsBing,MrsHurst Jane FR|Coll Eliz,Jane LV""").split('|')]],
'xy':[(set(a.split(',')),set(c.split(',')),set(t.split(','))) for a,c,t in [x.split() for x in """觀音 木叉 TS,MS|天王 木叉 PC|觀音 沙僧,八戒,玉龍,悟空,紅孩兒 TS,MS|如來 觀音,靈吉 TS,MS|敖閏 玉龍 PC|八戒 卵二姐 SP|張氏 光蕊 PC|光蕊 溫嬌 SP,LV|殷開山 溫嬌 PC|殷開山 光蕊 RE|光蕊,溫嬌 玄奘 PC|張氏,殷開山 玄奘 RE|張氏 溫嬌 RE|法明 玄奘 TS|劉洪 光蕊,溫嬌 EN|劉洪 溫嬌 SP|劉洪 李彪 CO,FR|李彪 光蕊 EN|玄奘 悟空,八戒,沙僧 TS,MS|高太公 翠蘭,香蘭,玉蘭 PC|高太公 高才 MS|八戒 翠蘭 SP|高太公 八戒 RE|悟空 八戒,沙僧 SB,CO,FR|八戒 沙僧 SB,CO,FR|牛魔王,鐵扇 紅孩兒 PC|悟空 牛魔王 SB,FR,EN|鐵扇 牛魔王 SP|鐵扇 悟空 EN,RE|悟空 紅孩兒 EN,RE|紅孩兒 玄奘 EN|玉面 牛魔王 SP,LV|萬年狐王 玉面 PC|烏巢 玄奘 TS|天王 哪吒 PC|太宗 殷開山,魏徵,光蕊 MS""".split('|')]]}
ASYM={'parent','child','grandparent','grandchild','teacher','student','master','servant'}
OLD={'parent','grandparent','teacher','master'}
def ok(b,r):
    k=str(r.get('type') or r.get('rel')).lower(); g=r['g']; A,Z=r['A'],r['B']
    if k=='same_person': return A==Z
    if A==Z: return False
    if k in('grandparent','grandchild','uncle','aunt','nephew','niece','cousin'): g='RE'
    for x,y,t in TR[b]:
        if g not in t and not(g=='RE' and t&{'PC','SB','SP'}): continue   # 'relative' for a closer tie is vague, not wrong
        if A in x and Z in y and (k not in ASYM or k in OLD or A in y): return True
        if A in y and Z in x and (k not in ASYM or k not in OLD or A in x): return True
    return False
def uniq(b,rs):
    d=collections.OrderedDict()
    for r in rs:
        if r['A'][0]=='~' or r['B'][0]=='~': continue
        k=str(r.get('type') or r.get('rel')).lower(); p=(r['A'],r['B']) if k in ASYM else tuple(sorted((r['A'],r['B'])))
        d.setdefault((p,k),r)
    return list(d.values())
def report(b,rs,label,show=False):
    rs=[r for r in rs if str(r.get('type') or r.get('rel')).lower() not in('other','none','acquaintance')]
    u=uniq(b,[r for r in rs if (r.get('type') or r.get('rel'))!='same_person']); good=[r for r in u if ok(b,r)]
    prs=collections.defaultdict(list)
    for r in good: prs[tuple(sorted((r['A'],r['B'])))].append(r)
    hit=[i for i,(x,y,t) in enumerate(G[b]) if any(((p in x and q in y) or(q in x and p in y)) and any(r['g'] in t or r['g']=='RE' for r in v) for (p,q),v in prs.items())]
    print(f'{label:34s} claims {len(u):3d}  right {len(good):3d} = {len(good)/max(1,len(u)):.0%}   gold found {len(hit)}/{len(G[b])}')
    if show:
        for r in u:
            if not ok(b,r): print('   WRONG',r['ch'],r.get('type') or r.get('rel'),r['a'],'>',r['b'],'|',r.get('word',''),'|',r['quote'][:70])
def clean(rs): return [r for r in rs if r['qok'] and r['nok']]
