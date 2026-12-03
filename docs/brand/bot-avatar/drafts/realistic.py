import math
BG='#173A32'
N=12
def spine(i):
    t=i/(N-1); y=372-i*25; x=256+ (t*t)*26
    return x,y,t
defs='''<defs>
<linearGradient id="gl" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#C98E2C"/><stop offset=".55" stop-color="#EDB956"/><stop offset="1" stop-color="#F7D88E"/></linearGradient>
<linearGradient id="gr" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#F3CC75"/><stop offset=".5" stop-color="#E3A845"/><stop offset="1" stop-color="#B57C24"/></linearGradient>
<linearGradient id="stem" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#C08A33"/><stop offset=".5" stop-color="#E8BE68"/><stop offset="1" stop-color="#A9742A"/></linearGradient>
<linearGradient id="leaf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#D7A44B"/><stop offset="1" stop-color="#9C6B22"/></linearGradient>
</defs>'''
grain="M0 -34 C 15 -24, 19 6, 3 30 Q 0 33 -3 30 C -19 6, -15 -24, 0 -34 Z"
awns=[]; grains=[]
for i in range(N):
    x,y,t=spine(i); side=-1 if i%2==0 else 1
    s=1-0.42*t; gx=x+side*19*s; rot=side*24+ t*6
    # awn from grain tip
    tipx=gx+math.sin(math.radians(rot))*42*s; tipy=y-math.cos(math.radians(rot))*42*s
    ang=math.radians(side*13+t*8); L=112-30*t
    awns.append(f'<path d="M{tipx:.1f} {tipy:.1f} Q {tipx+math.sin(ang)*L*.5+side*3:.1f} {tipy-math.cos(ang)*L*.5:.1f} {tipx+math.sin(ang)*L:.1f} {tipy-math.cos(ang)*L:.1f}" stroke="#F1CD80" stroke-width="{2.6-0.8*t:.1f}" fill="none" stroke-linecap="round" opacity=".95"/>')
    g='gl' if side<0 else 'gr'
    grains.append(f'<g transform="translate({gx:.1f} {y:.1f}) rotate({rot:.1f}) scale({s*1.25:.2f})"><path d="{grain}" fill="url(#{g})" stroke="#8E5F1C" stroke-width="2"/><path d="M0 -26 Q {side*-3} 0 0 24" stroke="#9E6B22" stroke-width="2.2" fill="none" opacity=".7"/></g>')
# top terminal grain + awn
x,y,t=spine(N-1); ty=y-26
grains.append(f'<g transform="translate({x+4:.1f} {ty:.1f}) rotate(8) scale(.55)"><path d="{grain}" fill="url(#gr)" stroke="#8E5F1C" stroke-width="2"/></g>')
awns.append(f'<path d="M{x+6:.1f} {ty-16:.1f} Q {x+12:.1f} {ty-60:.1f} {x+16:.1f} {ty-105:.1f}" stroke="#F1CD80" stroke-width="1.8" fill="none" stroke-linecap="round"/>')
rachis=f'<path d="M256 395 Q 262 250 {x+4:.1f} {ty:.1f}" stroke="#A8742A" stroke-width="5" fill="none"/>'
stem='<path d="M256 392 C 254 430, 246 470, 232 530" stroke="url(#stem)" stroke-width="9" fill="none" stroke-linecap="round"/>'
leaf='<path d="M247 470 C 205 450, 160 420, 128 372 C 170 400, 215 430, 250 452 Z" fill="url(#leaf)"/><path d="M248 462 C 205 440, 168 410, 132 376" stroke="#E2B865" stroke-width="1.5" fill="none" opacity=".6"/>'
body=f'<g transform="translate(256 268) rotate(-10) scale(1.12) translate(-262 -250)">{leaf}{stem}{"".join(awns)}{rachis}{"".join(grains)}</g>'
open('gleaner-avatar-A2.svg','w',encoding='utf8').write(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">{defs}<rect width="512" height="512" fill="{BG}"/>{body}</svg>')
