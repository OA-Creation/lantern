import json,re,sys,collections
B=json.load(open('books.json'))
T={(k,c['ch']):'\n'.join(c['chunks']) for k in B for c in B[k]}
AL={'pp':{
'MrB':['mr. bennet','mr bennet'],'MrsB':['mrs. bennet','lizzy’s mother','mrs bennet'],'Eliz':['elizabeth','lizzy','eliza','elizabeth bennet','miss elizabeth bennet','miss elizabeth','miss eliza bennet','miss eliza','miss lizzy'],
'Jane':['jane','jane bennet','miss bennet','miss jane bennet'],'Mary':['mary','mary bennet','miss mary'],'Kitty':['kitty','catherine','kitty bennet','catherine bennet'],'Lydia':['lydia','lydia bennet','miss lydia'],
'Bing':['mr. bingley','bingley','charles','charles bingley'],'MsBing':['miss bingley','caroline','caroline bingley'],'MrsHurst':['mrs. hurst','louisa'],'MrHurst':['mr. hurst'],
'Darcy':['mr. darcy','darcy','fitzwilliam darcy','mr. fitzwilliam darcy','young mr. darcy'],'Georg':['miss darcy','georgiana','georgiana darcy'],'OldD':['the late mr. darcy','late mr. darcy','old mr. darcy','mr. darcy (father)','my excellent father','the late mr. darcy (father)'],
'SirW':['sir william lucas','sir william'],'LadyL':['lady lucas'],'Char':['charlotte','charlotte lucas','miss lucas'],'Maria':['maria','maria lucas'],
'MrsPh':['mrs. philips','mrs. phillips','aunt philips'],'MrPh':['mr. philips','uncle philips','mr. phillips'],'Gard':['mr. gardiner','gardiner'],'MrsGard':['mrs. gardiner'],
'Coll':['mr. collins','collins','william collins'],'LadyC':['lady catherine de bourgh','lady catherine','right honourable lady catherine de bourgh'],'MissB':['miss de bourgh','miss anne de bourgh','anne'],'LadyA':['lady anne darcy','lady anne'],'SirL':['sir lewis de bourgh','sir lewis'],
'Wick':['mr. wickham','wickham','george wickham'],'OldW':['old wickham','old mr. wickham','the late mr. wickham'],'Denny':['mr. denny','denny'],'Forster':['colonel forster','col. forster'],'Fitz':['colonel fitzwilliam'],'Younge':['mrs. younge'],'Long':['mrs. long'],'King':['miss king'],'Carter':['captain carter']},
'xy':{'觀音':['觀音','菩薩','觀音菩薩','觀世音菩薩','觀世音','南海菩薩','南海觀音','南海觀音菩薩','南無觀世音菩薩'],'木叉':['木叉','惠岸','木叉惠岸行者','惠岸行者','木叉行者','木叉惠岸'],'天王':['托塔天王','天王','李天王','托塔李天王'],
'沙僧':['沙悟淨','悟淨','沙和尚','沙僧','捲簾大將','捲簾將軍','捲簾'],'八戒':['八戒','豬八戒','豬悟能','悟能','豬剛鬣','天蓬元帥','獃子','老豬','天蓬','天蓬水神'],'卵二姐':['卵二姐'],'敖閏':['西海龍王敖閏','敖閏','西海龍王','龍王敖閏'],'玉龍':['玉龍','那龍','龍馬','玉龍三太子'],
'光蕊':['陳光蕊','光蕊','陳萼','萼'],'張氏':['張氏','婆婆張氏','婆婆'],'溫嬌':['殷溫嬌','溫嬌','殷小姐','小姐','滿堂嬌','溫嬌小姐'],'殷開山':['殷開山','殷丞相','丞相','丞相殷開山','殷開山丞相'],'玄奘':['玄奘','三藏','唐僧','江流','唐三藏','三藏法師','江流兒','東土大唐駕下御弟','御弟','金蟬子','唐長老','陳玄奘'],
'法明':['法明','法明長老','法明和尚','長老','金山寺法明長老'],'劉洪':['劉洪'],'李彪':['李彪'],'太宗':['太宗','唐王','唐太宗'],'魏徵':['魏徵','魏徵丞相'],
'悟空':['行者','悟空','孫悟空','孫行者','老孫','大聖','齊天大聖','孫大聖','美猴王','猴王','那大聖'],'高太公':['高太公','老高','高老','太公','高老兒'],'翠蘭':['翠蘭','三姐姐','高翠蘭'],'香蘭':['香蘭'],'玉蘭':['玉蘭'],'高才':['高才'],'烏巢':['烏巢禪師','禪師'],
'紅孩兒':['紅孩兒','聖嬰大王','牛聖嬰','紅孩','妖精','善財童子','那怪','善財'],'牛魔王':['牛魔王','牛王','大力牛魔王','老大王','平天大聖','大力王','老牛'],'鐵扇':['鐵扇公主','羅剎女','羅剎','鐵扇仙','鐵扇公主羅剎女'],'玉面':['玉面公主'],'萬年狐王':['萬年狐王','狐王'],'如意':['如意真仙'],'如來':['如來','佛祖','釋迦牟尼','如來佛'],'紅百萬':['紅百萬'],'紅十萬':['紅十萬'],
'蛟魔王':['蛟魔王'],'鵬魔王':['鵬魔王'],'獅駝王':['獅駝王','獅狔王'],'獼猴王':['獼猴王'],'?狨王':['狨王','?狨王','禺狨王','𤟹狨王'],'老子':['太上老君','老君'],'靈吉':['靈吉菩薩','靈吉'],'龍女':['龍女','善財龍女'],'老龍精':['老龍精','碧波潭老龍','萬聖老龍王','萬聖龍王'],'辟水':['辟水金睛獸']}}
IDX={b:{a:k for k,v in d.items() for a in v} for b,d in AL.items()}
def canon(b,n):
    n=re.sub(r'\s+',' ',n.strip().lower().replace("'",'’')); n=re.sub(r'^the late mr\. darcy.*','the late mr. darcy',n)
    return IDX[b].get(n) or IDX[b].get(re.sub(r'[（(].*','',n).strip()) or '~'+n
GR={}
for g,w in {'PC':'parent child father mother son daughter','SP':'spouse husband wife','SB':'sibling brother sister','RE':'relative grandparent grandchild grandfather grandmother grandson granddaughter uncle aunt nephew niece cousin father-in-law mother-in-law son-in-law daughter-in-law brother-in-law sister-in-law in_law godparent godchild godfather godson','LV':'love engaged in_love lover fiance admirer loved_one','FR':'friend','TS':'teacher student master_teacher disciple fellow_disciple','MS':'master servant employer patron ruler subject','EN':'enemy captor victim killer','CO':'colleague','SM':'same_person','OT':'other acquaintance'}.items():
    for x in w.split(): GR[x]=g
G={'pp':"""MrB MrsB SP|Eliz MrB,MrsB PC|Jane MrB,MrsB PC|Lydia MrB,MrsB PC|Mary MrB,MrsB PC|Kitty MrB,MrsB PC|Eliz Jane SB|Bing MsBing SB|Bing MrsHurst SB|MsBing MrsHurst SB|MrHurst MrsHurst SP|Bing Darcy FR|SirW LadyL SP|Char SirW,LadyL PC|Char Eliz FR|MrsB MrsPh SB|MrPh MrsPh SP|MrsB Gard SB|MrsPh,MrPh Eliz,Jane,Lydia,Kitty,Mary RE|Darcy Georg SB|Coll MrB RE|Coll LadyC MS,OT|LadyC MissB PC|Coll Eliz,Jane,Lydia RE|Denny Wick FR|Wick OldD RE,FR,PC|Wick Darcy EN,OT|LadyC LadyA SB|LadyC Darcy RE|Darcy MissB RE,LV|Jane Bing LV|OldW Wick PC|OldW OldD MS,FR|OldD Darcy PC""",
'xy':"""觀音 木叉 TS|天王 木叉 PC|觀音 沙僧 TS|觀音 八戒 TS|敖閏 玉龍 PC|八戒 卵二姐 SP|光蕊 張氏 PC|光蕊 溫嬌 SP|殷開山 溫嬌 PC|殷開山 光蕊 RE|玄奘 光蕊 PC|玄奘 溫嬌 PC|玄奘 張氏 RE|玄奘 殷開山 RE|玄奘 法明 TS|劉洪 光蕊 EN,OT|劉洪 李彪 CO|劉洪 溫嬌 EN,SP,OT|玄奘 悟空 TS|高太公 翠蘭 PC|高太公 香蘭 PC|高太公 玉蘭 PC|高才 高太公 MS|八戒 翠蘭 SP|八戒 高太公 RE|玄奘 八戒 TS|悟空 八戒 SB,CO,TS|玄奘 沙僧 TS|紅孩兒 牛魔王 PC|悟空 牛魔王 SB,FR|鐵扇 牛魔王 SP|鐵扇 紅孩兒 PC|鐵扇 悟空 EN,RE|玉面 牛魔王 SP,LV,MS|玉面 萬年狐王 PC"""}
G={b:[(set(x.split()[0].split(',')),set(x.split()[1].split(',')),set(x.split()[2].split(','))) for x in s.split('|')] for b,s in G.items()}
norm=lambda s: re.sub(r'[\s\u2060“”‘’"\'「」『』⁠]','',s).lower()
NT={k:norm(v) for k,v in T.items()}
def rows(text):
    out=[];bad=0
    for l in text.split('\n'):
        l=l.strip().rstrip(',')
        if not l.startswith('{'): continue
        try: out.append(json.loads(l))
        except Exception: bad+=1
    return out,bad
def check(b,chs,r):
    q=norm(str(r.get('quote',''))); return len(q)>=2 and any(q in NT[(b,c)] for c in chs)
def score(b,rs,label):
    pairs=collections.OrderedDict()
    for r in rs: pairs.setdefault(tuple(sorted((r['A'],r['B']))),[]).append(r)
    hit=set();hitpair=set()
    for i,(x,y,t) in enumerate(G[b]):
        for (p,q),v in pairs.items():
            if (p in x and q in y) or (q in x and p in y):
                hitpair.add(i)
                if any(r['g'] in t for r in v): hit.add(i)
    print(f'{label}: rows {len(rs)} pairs {len(pairs)} | gold {len(hit)}/{len(G[b])} typed, {len(hitpair)} pair-only | quote ok {sum(r["qok"] for r in rs)}/{len(rs)} | names in text {sum(r["nok"] for r in rs)}/{len(rs)}')
    print('   missed:',[('/'.join(G[b][i][0]),'/'.join(G[b][i][1])) for i in range(len(G[b])) if i not in hit])
    return pairs
def load(f,pref):
    out=[];bad=0;b=pref.split('-')[1]
    for l in open(f):
        r=json.loads(l)
        if not r['id'].startswith(pref): continue
        if pref[0]=='O':
            try: rr=json.loads(re.search(r'\{.*\}',r['text'],re.S).group(0))['relations']; k=0
            except Exception as e: rr=[];k=1
            chs=[c for (bb,c) in T if bb==b and (b=='pp' and c<=18 or b=='xy' and c in (8,9,18,19,22,40,42,59,60))]
        else:
            rr,k=rows(r['text']); chs=[int(r['id'].split('-')[2])]
            if b=='pp' and chs[0]>18: continue
        bad+=k
        for x in rr:
            if not isinstance(x.get('a'),str) or not isinstance(x.get('b'),str): bad+=1;continue
            x['A'],x['B']=canon(b,x['a']),canon(b,x['b']); x['g']=GR.get(str(x.get('type') or x.get('rel') or x.get('b_is')).lower(),'??'); x['qok']=check(b,chs,x)
            x['nok']=all(any(norm(n) in NT[(b,c)] for c in chs) for n in (x['a'],x['b'])); x['ch']=chs[0] if len(chs)==1 else 0; x['id']=r['id']; out.append(x)
    return b,out,bad
if __name__=='__main__':
    f=sys.argv[1]
    for p in sys.argv[2:]:
        b,o,bad=load(f,p); score(b,o,p+f' (bad lines {bad})')
