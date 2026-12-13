# Kotlin'e birebir taşınacak sade PaddleOCR boru hattı (OpenCV'siz)
import numpy as np, onnxruntime as ort, math
from PIL import Image
from scipy import ndimage
D='/home/claude/k/ref_ocr/'
opt=ort.SessionOptions(); opt.intra_op_num_threads=2
det=ort.InferenceSession(D+'ch_PP-OCRv3_det_infer.onnx',opt)
cls=ort.InferenceSession(D+'ch_ppocr_mobile_v2.0_cls_infer.onnx',opt)
rec=ort.InferenceSession(D+'ch_PP-OCRv3_rec_infer.onnx',opt)
CH=['']+open(D+'keys.txt',encoding='utf-8').read().splitlines()+[' ']
MEAN=np.array([0.485,0.456,0.406],np.float32); STD=np.array([0.229,0.224,0.225],np.float32)
DET_MAX=960
def to_bgr(img): return np.asarray(img.convert('RGB'),np.float32)[:,:,::-1]
def detect(img):
    W,H=img.size; s=min(1.0,DET_MAX/max(W,H))
    w=max(32,int(round(W*s/32))*32); h=max(32,int(round(H*s/32))*32)
    x=(to_bgr(img.resize((w,h),Image.BILINEAR))/255.0-MEAN)/STD
    p=det.run(None,{'x':x.transpose(2,0,1)[None].astype(np.float32)})[0][0,0]
    m=p>0.3
    m=ndimage.binary_dilation(m,structure=np.ones((2,2)))
    lab,n=ndimage.label(m)
    sx,sy=W/w,H/h
    boxes=[]
    for i,sl in enumerate(ndimage.find_objects(lab)):
        y0,y1=sl[0].start,sl[0].stop; x0,x1=sl[1].start,sl[1].stop
        bw,bh=x1-x0,y1-y0
        if min(bw,bh)<3: continue
        cm=lab[sl]==i+1
        sc=p[sl][cm].mean()
        if sc<0.5: continue
        # yön: bileşen piksellerinin kovaryansı (orijinal ölçekte)
        ys,xs=np.nonzero(cm); X=(xs+x0+0.5)*sx; Y=(ys+y0+0.5)*sy
        cx,cy=X.mean(),Y.mean(); dx,dy=X-cx,Y-cy
        cxx,cyy,cxy=(dx*dx).mean(),(dy*dy).mean(),(dx*dy).mean()
        th=0.5*math.atan2(2*cxy,cxx-cyy)
        u=dx*math.cos(th)+dy*math.sin(th); v=-dx*math.sin(th)+dy*math.cos(th)
        L=u.max()-u.min()+sx; T=v.max()-v.min()+sy
        d=L*T*1.6/(2*(L+T))
        rect=(cx,cy,L+2*d,T+2*d,th)
        X0=max(0,(x0-d/sx)*sx);X1=min(W,(x1+d/sx)*sx);Y0=max(0,(y0-d/sy)*sy);Y1=min(H,(y1+d/sy)*sy)
        if X1-X0<4 or Y1-Y0<4: continue
        boxes.append((X0,Y0,X1,Y1,rect))
    return boxes
def crop_line(img,b):
    X0,Y0,X1,Y1,(cx,cy,rw,rh,th)=b
    deg=math.degrees(th)
    if abs(deg)<1.0 or rw<rh*2 or abs(deg)>30:
        return img.crop((int(X0),int(Y0),int(X1),int(Y1)))
    R=int(math.hypot(rw,rh)/2)+4
    sub=img.crop((int(cx-R),int(cy-R),int(cx+R),int(cy+R)))
    sub=sub.rotate(deg,resample=Image.BILINEAR)   # saat yönü tersine deg kadar: satırı yataylar
    c=sub.size[0]/2
    return sub.crop((int(c-rw/2),int(c-rh/2),int(c+rw/2),int(c+rh/2)))
def prep(crop,H,Wt):
    cw,ch=crop.size; r=cw/ch; rw=min(Wt,int(math.ceil(H*r)))
    a=(to_bgr(crop.resize((max(1,rw),H),Image.BILINEAR))/255.0-0.5)/0.5
    out=np.zeros((3,H,Wt),np.float32); out[:,:,:rw]=a.transpose(2,0,1); return out
def recog(crop):
    cw,ch=crop.size
    if ch>cw*1.5: crop=crop.rotate(90,expand=True); cw,ch=crop.size
    c=cls.run(None,{'x':prep(crop,48,192)[None]})[0][0]
    if c[1]>c[0] and c[1]>0.9: crop=crop.rotate(180)
    Wt=max(320,int(math.ceil(48*cw/ch)))
    pr=rec.run(None,{'x':prep(crop,48,Wt)[None]})[0][0]
    idx=pr.argmax(1); mx=pr.max(1)
    s=[];cf=[];prev=-1
    for i,v in zip(idx,mx):
        if i!=prev and i!=0: s.append(CH[i]); cf.append(v)
        prev=i
    return ''.join(s),(float(np.mean(cf)) if cf else 0.0)
def ocr_once(img):
    out=[]
    for b in detect(img):
        x0,y0,x1,y1=b[:4]
        t,c=recog(crop_line(img,b))
        if c>=0.5 and t.strip(): out.append([[[x0,y0],[x1,y0],[x1,y1],[x0,y1]],t,c])
    return out
def ocr(img):
    boxes=detect(img)
    tall=sum(1 for b in boxes if (b[3]-b[1])>(b[2]-b[0])*1.2 and max(b[3]-b[1],b[2]-b[0])>40)
    wide=sum(1 for b in boxes if (b[2]-b[0])>(b[3]-b[1])*1.2 and max(b[3]-b[1],b[2]-b[0])>40)
    if tall>wide:
        best=None
        for ang in (270,90):   # PIL rotate: 270 = saat yönü 90
            im2=img.rotate(ang,expand=True); r=ocr_once(im2); sc=sum(len(t)*c for _,t,c in r)
            if best is None or sc>best[0]: best=(sc,ang,r)
        return best[1],best[2]
    return 0,ocr_once(img)
