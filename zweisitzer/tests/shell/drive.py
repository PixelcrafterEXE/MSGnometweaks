"""Operates the icon and window with real pointer and key events. Started by run.sh."""
import os,sys,time,json
from gi.repository import Gio,GLib
bus=Gio.bus_get_sync(Gio.BusType.SESSION); N="org.gnome.Mutter.RemoteDesktop"
def c(p,i,m,a=None,n=N): return bus.call_sync(n,p,i,m,a,None,0,9000,None).unpack()
def ev(js):
    ok,r=c("/org/gnome/Shell","org.gnome.Shell","Eval",GLib.Variant("(s)",(js,)),"org.gnome.Shell"); 
    if not ok: print("eval:",r)
    return json.loads(r) if ok and r else None
def shot(f): c("/org/gnome/Shell/Screenshot","org.gnome.Shell.Screenshot","Screenshot",GLib.Variant("(bbs)",(True,False,f)),"org.gnome.Shell.Screenshot")
s=c("/org/gnome/Mutter/RemoteDesktop",N,"CreateSession")[0]; c(s,N+".Session","Start")
mv=lambda x,y:c(s,N+".Session","NotifyPointerMotionRelative",GLib.Variant("(dd)",(float(x),float(y))))
def click(x,y):
    
    for _ in range(4):
        px,py=ev("global.get_pointer().slice(0,2)")
        if abs(px-x)<2 and abs(py-y)<2: break
        mv(x-px,y-py); time.sleep(.06)
    else: print("pointer at",px,py,"instead of",x,y)
    for d in (True,False): c(s,N+".Session","NotifyPointerButton",GLib.Variant("(ib)",(272,d))); time.sleep(.04)
def key(k):
    for d in (True,False): c(s,N+".Session","NotifyKeyboardKeycode",GLib.Variant("(ub)",(k,d))); time.sleep(.04)
W="""(()=>{const w=global.get_window_actors().map(a=>a.meta_window).find(w=>w.get_gtk_application_id()==='local.zweisitzer.Window'); if(!w) return null; const r=w.get_frame_rect(); return [r.x,r.y,r.width,r.height,w.has_focus()]})()"""
bad=0
def check(n,ok,i=""):
    global bad; bad+=not ok; print("pass" if ok else "FAIL",n,i,flush=True)
def until(want,t=6):
    e=time.time()+t
    while time.time()<e:
        w=ev(W)
        if bool(w)==want: return w
        time.sleep(.05)
    return ev(W)
print("ext:",ev("(()=>{const e=Main.extensionManager.lookup('zweisitzer@local'); return e?[e.state,String(e.error||'')]:'missing'})()"))
for _ in range(40):
    if ev("Main.layoutManager._startingUp||Main.overview.animationInProgress")==False:
        if not ev("Main.overview.visible"): break
        ev("Main.overview.hide()")
    time.sleep(.2)
print("overview",ev("Main.overview.visible"),"modal",ev("Main.modalCount"))
b=ev("(()=>{const b=Main.panel.statusArea.zweisitzer,[x,y]=b.get_transformed_position(); return [x+b.width/2,y+b.height/2,b.visible]})()"); print("icon",b)
t=time.time(); click(b[0],b[1]); w=until(True); print("first open %.1f s"%(time.time()-t)); time.sleep(.7); w=ev(W); check("click opens window, focused",bool(w and w[4]),w); check("directly below the bar",bool(w and w[1]<60 and w[0]+w[2]<=1600)); shot(sys.argv[1]+"/open.png")
click(b[0],b[1]); check("second click hides",not until(False))
t=time.time(); click(b[0],b[1]); w=until(True); print("next open %.2f s"%(time.time()-t)); time.sleep(.5); w=ev(W); check("opens again",bool(w))
click(w[0]+w[2]/2,w[1]+w[3]-60); time.sleep(.5); check("click inside keeps it",bool(ev(W)))
click(60,850); check("click on background hides",not until(False))
click(b[0],b[1]); until(True); time.sleep(.5); click(400,10); check("click on top bar hides",not until(False))
click(b[0],b[1]); until(True); time.sleep(.5); key(30); time.sleep(.2); key(1); check("Escape hides",not until(False))
# another application's window
p=Gio.Subprocess.new(["env","WAYLAND_DISPLAY=zweisitzer-test","GDK_BACKEND=wayland","GTK_A11Y=none","python3",os.path.dirname(os.path.realpath(__file__))+"/other.py"],0); time.sleep(2.5)
click(b[0],b[1]); until(True); time.sleep(.6); check("opens above another app",bool((ev(W) or [0]*5)[4]))
click(150,700); check("click on another app hides",not until(False)); 
click(b[0],b[1]); until(True); time.sleep(.6); w=ev(W); click(w[0]+70,w[1]+24); time.sleep(.8); check("new desktop button adds one",len(json.load(open(sys.argv[1]+"/conf/zweisitzer/seats.json"))["seats"])==2); check("window stays open",bool(ev(W))); shot(sys.argv[1]+"/dialog.png")
p.force_exit()
for i in range(25): click(b[0],b[1]); time.sleep(.02+(i*37%23)/60)
time.sleep(1.5); pid=ev("1+1"); check("survives 25 fast clicks",pid==2)
ev("Main.extensionManager.disableExtension('zweisitzer@local')"); time.sleep(.5); print("after disable:",ev("(()=>{const e=Main.extensionManager.lookup('zweisitzer@local'); return [e.state,String(e.error||''),!Main.panel.statusArea.zweisitzer]})()")); print(bad,"failed")
sys.exit(bool(bad))
