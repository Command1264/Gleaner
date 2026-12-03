import math
BG='#173A32'
defs=open('gleaner-avatar-A2.svg',encoding='utf8').read().split('<defs>')[1].split('</defs>')[0]
def bez(p0,p1,p2,p3,t):
    u=1-t
    return [u**3*p0[k]+3*u*u*t*p1[k]+3*u*t*t*p2[k]+t**3*p3[k] for k in (0,1)]
def tan(p0,p1,p2,p3,t,e=1e-3):
    a=bez(p0,p1,p2,p3,max(0,t-e)); b=bez(p0,p1,p2,p3,min(1,t+e)); return math.atan2(b[1]-a[1],b[0]-a[0])
# head: from stem top, arching over to the right and hanging down
H=[(318,150),(372,112),(420,150),(424,268)]
grain="M0 -34 C 15 -24, 19 6, 3 30 Q 0 33 -3 30 C -19 6, -15 -24, 0 -34 Z"
N=12; awns=[]; grains=[]
for i in range(N):
    t=0.06+0.86*i/(N-1); x,y=bez(*H,t); a=tan(*H,t); side=-1 if i%2==0 else 1
    s=1-0.4*(i/(N-1))
    px,py=-math.sin(a),math.cos(a)  # perpendicular
    gx,gy=x+side*px*19*s,y+side*py*19*s
    deg=math.degrees(a)+90+side*24
    r=math.radians(deg); tipx=gx+math.sin(r)*42*s; tipy=gy-math.cos(r)*42*s
    r2=math.radians(deg+side*-10); L=100-25*(i/(N-1))
    awns.append(f'<path d="M{tipx:.1f} {tipy:.1f} L {tipx+math.sin(r2)*L:.1f} {tipy-math.cos(r2)*L:.1f}" stroke="#F1CD80" stroke-width="2.3" fill="none" stroke-linecap="round"/>')
    g='gl' if side<0 else 'gr'
    grains.append(f'<g transform="translate({gx:.1f} {gy:.1f}) rotate({deg:.1f}) scale({s*1.25:.2f})"><path d="{grain}" fill="url(#{g})" stroke="#8E5F1C" stroke-width="2"/><path d="M0 -26 Q {side*-3} 0 0 24" stroke="#9E6B22" stroke-width="2.2" fill="none" opacity=".7"/></g>')
x,y=bez(*H,0.97); a=tan(*H,0.97); deg=math.degrees(a)+90
grains.append(f'<g transform="translate({x:.1f} {y:.1f}) rotate({deg:.1f}) scale(.62)"><path d="{grain}" fill="url(#gr)" stroke="#8E5F1C" stroke-width="2"/></g>')
r=math.radians(deg); awns.append(f'<path d="M{x:.1f} {y:.1f} L {x+math.sin(r)*90:.1f} {y-math.cos(r)*90:.1f}" stroke="#F1CD80" stroke-width="2" stroke-linecap="round"/>')
rachis=f'<path d="M{H[0][0]} {H[0][1]} C {H[1][0]} {H[1][1]} {H[2][0]} {H[2][1]} {H[3][0]} {H[3][1]}" stroke="#A8742A" stroke-width="5" fill="none"/>'
stem=f'<path d="M96 470 C 170 400, 260 250, {H[0][0]} {H[0][1]}" stroke="url(#stem)" stroke-width="9" fill="none" stroke-linecap="round"/>'
leaf='<path d="M176 382 C 200 330, 250 300, 300 296 C 258 318, 218 346, 184 392 Z" fill="url(#leaf)"/><path d="M150 420 C 120 380, 100 340, 96 300 C 118 336, 140 370, 160 410 Z" fill="url(#leaf)" opacity=".9"/>'
body=f'<g transform="translate(-8 34)">{leaf}{stem}{"".join(awns)}{rachis}{"".join(grains)}</g>'
svg=f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs>{defs}</defs><rect width="512" height="512" fill="{BG}"/>{body}</svg>'
open('gleaner-avatar-A3.svg','w',encoding='utf8').write(svg)
css=open('gleaner-avatar-drafts.html',encoding='utf8').read().split('<style>')[1].split('</style>')[0]
def row(s,t,n):
    prev=''.join(f'<div class="c" style="width:{k}px;height:{k}px">{s}</div>' for k in (96,48,32))
    return f'<section><h2>{t}</h2><p>{n}</p><div class="row"><div class="big">{s}</div><div><div class="pv light"><span>淺色主題</span>{prev}</div><div class="pv dark"><span>深色主題</span>{prev}</div></div></div></section>'
A2=open('gleaner-avatar-A2.svg',encoding='utf8').read()
open('gleaner-avatar-A3.html','w',encoding='utf8').write(f'<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><style>{css}</style></head><body><h1>A3：斜向、末端下垂</h1><p>莖從左下往右上，麥穗在頂端彎過來往下垂。</p>{row(svg,"A3：下垂版","成熟小麥的姿態。")}{row(A2,"A2：直立寫實版","參考用。")}</body></html>')
