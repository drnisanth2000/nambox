#!/usr/bin/env python3
"""Redraw the left sidebar on every desktop screen of the canvas.

The sidebar (logo and name, collapse button, workspace picker, places,
Apps, Favourites, Boxes, Agents, More, profile row) is generated here once
and written into each desktop .dc.html, so all screens stay identical.
Edit the sidebar() function and the palettes below, then run:

    python3 design/tools/sidebar.py design/canvas
    python3 scripts/render_screens.py

Phone and tablet screens have no sidebar and are not touched. The script
also restores each board's height in canvas.json (ORIG_H).
"""
import re, json, sys
os_dir=sys.argv[1]
L=dict(bg='#F7FAFE',bd='#E8EEF7',head='#64748B',txt='#44596F',ico='#7488A0',strong='#16304F',muted='#8696AB',act='#E8F0FE',btn='#FFFFFF',btnbd='#E2EAF5',ob_fg='#8A5A00',ob_bg='#FDEFD0',cnt='#7488A0',lab='#2F5FB3',labbg='#EAF1FC',wsico='#5B7FB9',red='#C62828',ring='#FFFFFF',dot='#22A06B',avbg='#D8E4F5',avfg='#2C4B75')
D=dict(bg='#111823',bd='#242F3F',head='#93A3B8',txt='#AFBDD0',ico='#8596AD',strong='#DCE4EF',muted='#6F819A',act='#1B2C47',btn='#1A2432',btnbd='#2A3646',ob_fg='#E8BB74',ob_bg='#2E2514',cnt='#8596AD',lab='#9DBEF2',labbg='#172338',wsico='#8FB0E6',red='#F07B7B',ring='#111823',dot='#3CCB8C',avbg='#2A3A52',avfg='#B7CEF0')
SV={'collapse':'<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"></rect><path d="M9 4.5v15M15.5 10l-2 2 2 2"></path>','bldg':'<path d="M3 21h18M5 21V7l7-4 7 4v14M9 21v-5h6v5"></path>','updown':'<path d="m8 9 4-4 4 4M8 15l4 4 4-4"></path>','sun':'<circle cx="12" cy="12" r="4"></circle><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"></path>',
'inbox':'<path d="M4 13h4l1.5 3h5L16 13h4"></path><path d="M5 5h14l1 8v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-5z"></path>',
'out':'<path d="M21 3 10.5 13.5M21 3l-6.8 18-3.7-7.5L3 9.8z"></path>',
'map':'<path d="m9 4 6 2 5-2v14l-5 2-6-2-5 2V6z"></path><path d="M9 4v14m6-12v14"></path>',
'search':'<circle cx="11" cy="11" r="6.5"></circle><path d="m16 16 4.5 4.5"></path>',
'star':'<path d="m12 4 2.4 5 5.4.6-4 3.7 1.1 5.3L12 16l-4.9 2.6 1.1-5.3-4-3.7 5.4-.6z"></path>',
'action':'<rect x="4" y="4" width="16" height="16" rx="3"></rect><path d="m8.5 12 2.5 2.5 4.5-5"></path>',
'knowledge':'<path d="M5 4h9a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"></path><path d="M5 17a3 3 0 0 1 3-3h9"></path>',
'people':'<circle cx="9" cy="9" r="3.2"></circle><path d="M3.5 19a5.5 5.5 0 0 1 11 0"></path><path d="M16 6.5a3 3 0 0 1 0 5.6M17.5 14.5a5 5 0 0 1 3 4.5"></path>',
'memory':'<path d="M12 7v5l3 2"></path><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6"></path><path d="M3 4v4h4"></path>',
'more':'<circle cx="6" cy="12" r="1.3"></circle><circle cx="12" cy="12" r="1.3"></circle><circle cx="18" cy="12" r="1.3"></circle>',
'gear':'<circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1V21a2 2 0 1 1-4 0v-.1A1.6 1.6 0 0 0 7.5 19l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.6 1.6 0 0 0 3 13.6a2 2 0 1 1 0-4h.1A1.6 1.6 0 0 0 4.7 7l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.6 1.6 0 0 0 10 3.1V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 2.6 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0 1.1 2.7H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1.3z"></path>',
'moon':'<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"></path>',
'power':'<path d="M12 4v8"></path><path d="M6.4 7.4a8 8 0 1 0 11.2 0"></path>',
'chev':'<path d="m6 9 6 6 6-6"></path>','home':'<path d="M4 10 12 4l8 6v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"></path><path d="M9 20v-6h6v6"></path>'}
def svg(k,c,sz=17,sw='1.9'): return f'<svg width="{sz}" height="{sz}" viewBox="0 0 24 24" fill="none" stroke="{c}" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{SV[k]}</svg>'
def item(p,icon,label,active,right=''):
    bg=p['act'] if active else 'transparent'; col='{{accent}}' if active else p['txt']; ic='currentColor' if active else p['ico']; fw='font-weight: 500; ' if active else ''
    return f'''      <button type="button" style="display: flex; align-items: center; gap: 10px; width: 100%; box-sizing: border-box; background: {bg}; border: 0; border-radius: 10px; padding: 7px 10px; font-size: 13.5px; {fw}color: {col}; cursor: pointer">
        {svg(icon,ic,16)}<span style="flex: 1; text-align: left">{label}</span>{right}
      </button>
'''
def head(p,label,open_=True,extra=''):
    ch='▾' if open_ else '▸'
    return f'''      <div style="display: flex; align-items: center; gap: 6px; margin: 12px 0 3px; padding: 5px 10px; border-radius: 8px; background: {p['labbg']}; font-size: 10.5px; font-weight: 600; letter-spacing: 1px; color: {p['lab']}"><span style="font-size: 9px">{ch}</span><span style="flex: 1">{label}</span>{extra}</div>
'''
APPS=[('H','#2C4B75','Hospital mail'),('W','#1F7A55','WhatsApp'),('T','#2A7FB8','Telegram'),('N','#3D4A5C','Notion'),('S','#6B4C9A','Slack')]
def sidebar(p,active,popover=''):
    o=[f'''<div style="width: 248px; flex: 0 0 248px; box-sizing: border-box; background: {p['bg']}; border-right: 1px solid {p['bd']}; padding: 18px 12px; display: flex; flex-direction: column; gap: 2px; min-height: 800px; position: relative">
{popover}      <div style="display: flex; gap: 10px; align-items: center; padding: 0 4px 16px">
        <div style="width: 34px; height: 34px; border-radius: 10px; background: {{{{accent}}}}; display: flex; align-items: center; justify-content: center; flex: 0 0 auto">{svg('home','#FFFFFF',17,'2')}</div>
        <div style="flex: 1; min-width: 0; font-size: 14px; font-weight: 600; color: {p['strong']}; line-height: 1.25">NamBox<br><span style="font-weight: 400; color: {p['muted']}; font-size: 12px">Clinic workspace</span></div>
        <button type="button" aria-label="Collapse the sidebar" style="width: 30px; height: 30px; border-radius: 9px; background: transparent; border: 1px solid {p['btnbd']}; display: flex; align-items: center; justify-content: center; cursor: pointer; flex: 0 0 auto">{svg('collapse',p['ico'],16,'1.8')}</button>
      </div>
      <div style="font-size: 10.5px; font-weight: 600; letter-spacing: 1px; color: {p['head']}; padding: 0 8px 6px">WORKSPACE</div>
      <button type="button" style="display: flex; align-items: center; gap: 9px; width: 100%; box-sizing: border-box; background: {p['btn']}; border: 1px solid {p['btnbd']}; border-radius: 11px; padding: 9px 11px; font-size: 13.5px; color: {p['strong']}; cursor: pointer; margin-bottom: 10px">
        {svg('bldg',p['wsico'],16)}<span style="flex: 1; text-align: left">Clinic</span>{svg('updown',p['ico'],14,'2')}
      </button>
''']
    o.append(item(p,'inbox','Inbox',active=='Inbox',f'<span style="font-size: 11.5px; color: #FFFFFF; background: {{{{accent}}}}; border-radius: 9px; padding: 1px 7px">18</span>'))
    o.append(item(p,'sun','Today',active=='Today'))
    o.append(item(p,'out','Outbox',active=='Outbox',f'<span style="font-size: 11.5px; color: {p["ob_fg"]}; background: {p["ob_bg"]}; border-radius: 9px; padding: 1px 7px">4</span>'))
    o.append(item(p,'map','Life map',active=='Life map'))
    o.append(item(p,'search','Search',False,f'<span style="font-size: 11px; color: {p["muted"]}">⌘K</span>'))
    tiles=''
    for l,c,name in APPS:
        on = active==name
        ring=f'box-shadow: 0 0 0 2px {p["ring"]}, 0 0 0 4px {{{{accent}}}}; ' if on else ''
        tiles+=f'<span title="{name}" style="width: 28px; height: 28px; border-radius: 8px; background: {c}; color: #FFFFFF; font-size: 11.5px; font-weight: 600; display: flex; align-items: center; justify-content: center; {ring}cursor: pointer">{l}</span>'
    o.append(head(p,'APPS',True,f'<span style="font-size: 14px; font-weight: 400; color: {p["muted"]}">+</span>'))
    o.append(f'      <div style="display: flex; gap: 8px; padding: 4px 10px 2px">{tiles}</div>\n')
    o.append(head(p,'FAVOURITES'))
    o.append(item(p,'star','Invoices · unpaid',active=='Invoices · unpaid'))
    o.append(item(p,'star','Matters · open',active=='Matters · open'))
    o.append(head(p,'BOXES'))
    o.append(item(p,'action','Action',active=='Action',f'<span style="font-size: 11.5px; color: {p["cnt"]}">7</span>'))
    o.append(item(p,'knowledge','Knowledge',active=='Knowledge'))
    o.append(item(p,'people','People',active=='People'))
    o.append(item(p,'memory','Memory',active=='Memory'))
    o.append(head(p,'AGENTS',False,f'<span style="font-size: 11px; font-weight: 400; letter-spacing: 0; color: {p["muted"]}">2 working</span>'))
    o.append(item(p,'more','More',False,f'<span style="font-size: 11px; color: {p["muted"]}">Private, Archive…</span>'))
    gear_bg=p['act'] if active=='Settings' else 'transparent'; gear_c='{{accent}}' if active=='Settings' else p['ico']
    o.append(f'''
      <div style="margin-top: auto; padding-top: 12px; border-top: 1px solid {p['bd']}; display: flex; align-items: center; gap: 6px">
        <span style="position: relative; width: 30px; height: 30px; border-radius: 50%; background: {p['avbg']}; display: flex; align-items: center; justify-content: center; font-size: 11.5px; font-weight: 600; color: {p['avfg']}; flex: 0 0 auto">NR<span title="Connected · Gmail by IMAP · backed up 09:10" style="position: absolute; right: -1px; bottom: -1px; width: 9px; height: 9px; border-radius: 50%; background: {p['dot']}; box-shadow: 0 0 0 2px {p['bg']}"></span></span>
        <span style="flex: 1; min-width: 0; font-size: 13px; font-weight: 500; color: {p['strong']}">Nisanth R.</span>
        <button type="button" aria-label="Theme" style="width: 30px; height: 30px; border-radius: 9px; background: transparent; border: 0; display: flex; align-items: center; justify-content: center; cursor: pointer">{svg('moon',p['ico'],16)}</button>
        <button type="button" aria-label="Settings" style="width: 30px; height: 30px; border-radius: 9px; background: {gear_bg}; border: 0; display: flex; align-items: center; justify-content: center; cursor: pointer">{svg('gear',gear_c,16,'1.8')}</button>
        <button type="button" aria-label="Kill switch" style="width: 30px; height: 30px; border-radius: 9px; background: transparent; border: 0; display: flex; align-items: center; justify-content: center; cursor: pointer">{svg('power',p['red'],16)}</button>
      </div>
    </div>

''')
    return ''.join(o)
ACTIVE={'Today':'Today','AIPanel':'Today','Inbox':'Inbox','InboxBoard':'Inbox','ProposalReview':'Inbox','SavedViewEditor':'Inbox','BulkImport':'Inbox','Outbox':'Outbox','ActionReceipts':'Outbox','LifeMap':'Life map','Record':'Matters · open','RefusedWrite':'Matters · open','Settings':'Settings','BrowserTab':'Hospital mail','WhatsAppTab':'WhatsApp'}
ORIG_H={'Today':980,'TodayDark':980,'InboxDark':980,'InboxBoard':980,'InboxBoardDark':980,'Settings':980,'SettingsDark':980,'Record':1080,'RecordDark':1080,'Outbox':1020,'OutboxDark':1020,'LifeMap':1040,'LifeMapDark':1040,'AIPanel':980,'AIPanelDark':980,'ProposalReview':1020,'ActionReceipts':1020,'RefusedWrite':1020,'SavedViewEditor':1020,'BulkImport':1020}
from html.parser import HTMLParser
void={'meta','link','br','img','input','hr'}
class Ck(HTMLParser):
  def __init__(s): super().__init__(); s.st=[]; s.err=[]
  def handle_starttag(s,t,a):
    if t not in void: s.st.append(t)
  def handle_endtag(s,t):
    if t in void: return
    if not s.st or s.st[-1]!=t: s.err.append(t)
    else: s.st.pop()
c=json.load(open(f'{os_dir}/canvas.json'))
names="Today TodayDark Inbox InboxDark InboxBoard InboxBoardDark Settings SettingsDark Record RecordDark Outbox OutboxDark LifeMap LifeMapDark AIPanel AIPanelDark ProposalReview ActionReceipts RefusedWrite SavedViewEditor BulkImport BrowserTab WhatsAppTab".split()
for n in names:
    f=f'{os_dir}/{n}.dc.html'; s=open(f).read()
    dark=n.endswith('Dark'); base=n[:-4] if dark else n
    a=s.index('<div style="width: 248px; flex: 0 0 248px;'); b=s.index('    <div style="flex: 999 1 560px',a)
    side=s[a:b]
    pop=''
    if base=='Settings':
        i=re.search(r'      <div style="position: absolute; left: \d+px; bottom: \d+px;',side).start()
        # find matching close of popover div
        depth=0; j=i
        for m in re.finditer(r'<(/?)div\b',side[i:]):
            depth+= -1 if m.group(1) else 1
            if depth==0: j=i+m.end(); break
        j=side.index('>',j)+1
        pop=re.sub(r'position: absolute; left: \d+px; bottom: \d+px;( left: \d+px;)?','position: absolute; left: 120px; bottom: 54px;',side[i:j],count=1)+'\n'
    new=sidebar(D if dark else L,ACTIVE[base],pop)
    s2=s[:a]+new+s[b:]
    ck=Ck(); ck.feed(s2); assert not ck.st and not ck.err,(n,ck.st[-3:],ck.err[:3])
    H=ORIG_H.get(n)
    if H:
        s2=re.sub(r'("\$preview":\{"width":\d+,"height":)\d+\}',lambda x:x.group(1)+str(H)+'}',s2)
        c['boards'][n+'.dc.html']['h']=H
    open(f,'w').write(s2); print('ok',n,ACTIVE[base],len(side),'->',len(new))
json.dump(c,open(f'{os_dir}/canvas.json','w'),ensure_ascii=False,indent=2)
